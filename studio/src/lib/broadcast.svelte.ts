// Program canvas + audio bus → MediaRecorder → Rust → ffmpeg → RTMP.
//
// The webview encodes to VP8/Opus and ffmpeg transcodes to H.264/AAC. That is
// one encode more than strictly necessary. For a single Missionnaire preview
// on Intel macOS, WebKit can produce fragmented H.264/AAC MP4 directly.

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { t } from './i18n.svelte';
import { audioExport, resetAudioExport, startAudioPair, type AudioPair } from './audio-pair.svelte';
import { frameCount, setPreviewThrottled } from './compositor';
import {
	clearRecording,
	cloudRecordingSession,
	pendingCloudRecordingStart,
	recording,
	recordsLocal,
	startCloudRecording,
	stopCloudRecording
} from './recording.svelte';
import {
	beginPublicRun,
	currentStudioSessionTitle,
	endSelectedSession,
	getPublicSessionStatus,
	liveSession,
	markPublicEnding,
	refreshPublicDestinations,
	startPublicDestinations,
	studioDeviceInfo
} from './live-session.svelte';
import { destinationPlatform, destinationUrl, studio } from './state.svelte';
import { sampleOutputClock, startStreamClock, stopStreamClock } from './stream-clock';
import {
	captureHasStalled,
	PerformanceMonitor,
	retryRecovery,
	type CaptureState,
	type PerformanceReading
} from './stream-health';

const MIME_PREFERENCE = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm'];

export interface Stats {
	frames: number;
	fps: number;
	bitrate_kbps: number;
	out_time_ms: number;
	dropped_frames: number;
	duplicated_frames: number;
	speed: number;
	total_bytes: number;
	backpressure_events: number;
}

export type TargetState = 'connecting' | 'reconnecting' | 'live' | 'failed' | 'stalled' | 'waiting';

export type StreamGroup = 'main' | 'held';

export interface TargetStatus {
	name: string;
	/** The held group starts when the operator goes live. */
	group: StreamGroup;
	missionnaire: boolean;
	managed?: boolean;
	/** Host only — shown instead of the URL so a key never lands on screen. */
	host: string;
	state: TargetState;
	reason: string | null;
	attempt: number;
	retryAt: number | null;
	resumedAt: number | null;
	reconnectMs: number | null;
	congested: boolean;
	skippedFrames: number;
	/** Recognised as a YouTube ingest, which needs its own Go Live in Studio. */
	youtube: boolean;
}

/** Encoder state only. `live` means the preview signal is reaching ingest;
 * the selected public session remains closed until Go Live is pressed. */
export type Phase = 'idle' | 'connecting' | 'live';

export const broadcast = $state({
	phase: 'idle' as Phase,
	captureState: 'healthy' as CaptureState,
	recoveries: 0,
	captureRecoveries: 0,
	activeFps: null as number | null,
	performance: { issue: null, speed: null } as PerformanceReading,
	get canPublish(): boolean {
		return (
			this.phase === 'live' &&
			this.captureState === 'healthy' &&
			!this.stopping &&
			(this.targets.some((target) => target.state === 'live') ||
				(!this.targets.length && Boolean(runtime?.main.feed_held)))
		);
	},
	/** True once the held publishers are running or trying to connect. */
	heldLive: false,
	starting: false,
	stopping: false,
	publishing: false,
	publicAutoRetry: false,
	error: null as string | null,
	stats: null as Stats | null,
	targets: [] as TargetStatus[],
	log: [] as string[],
	/** ffmpeg command line, stream keys already redacted by the Rust side. */
	command: [] as string[],
	startedAt: null as number | null,
	localRecordingPath: null as string | null
});

function noteBroadcast(line: string) {
	broadcast.log = [...broadcast.log.slice(-199), line];
	void invoke('report', { line: `broadcast: ${line}` }).catch(() => {});
}

/** Anything past `idle` is holding connections open and must be stopped. */
export const isStreaming = () => broadcast.phase !== 'idle';

let recorder: MediaRecorder | null = null;
let captureVideoTrack: MediaStreamTrack | null = null;
let unlisteners: UnlistenFn[] = [];
// Chunks must reach ffmpeg in the order MediaRecorder produced them: a WebM
// cluster delivered out of order corrupts the stream. Tauri dispatches commands
// on a pool, so serialise here rather than hope.
let chain: Promise<unknown> = Promise.resolve();
let chunks = 0;
let runtime: Runtime | null = null;
let watchdog: ReturnType<typeof setInterval> | null = null;
let lastChunkAt = 0;
let recorderHasChunks = false;
let lastOutputAt = 0;
let startupTask: Promise<void> | null = null;
let recoveryTask: Promise<void> | null = null;
let cancelRecoveryWait: (() => void) | null = null;
const monitor = new PerformanceMonitor();
let heldTask: Promise<void> | null = null;
let publicStartTask: Promise<void> | null = null;
let lifecycle = 0;
let nextPublicRetryAt = 0;
let publicRetryDelay = 5_000;
let recoveryTimes: number[] = [];

const CAPTURE_STALL_MS = 4_000;
// WebKit can wait for a complete initial cluster before delivering any bytes.
const CAPTURE_STARTUP_STALL_MS = 15_000;
const OUTPUT_STALL_MS = 15_000;
const MAX_PENDING_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_CAPTURE_CHUNKS = 12;
const RECOVERY_WINDOW_MS = 60_000;
const MAX_RECOVERIES_PER_WINDOW = 3;

/** Diagnostics only: how many media chunks have been handed to ffmpeg. */
export const chunkCount = () => chunks;

export function pickMimeType(): string | null {
	if (typeof MediaRecorder === 'undefined') return null;
	return MIME_PREFERENCE.find((m) => MediaRecorder.isTypeSupported(m)) ?? null;
}

function containerOf(mime: string): 'webm' | 'mp4' {
	return mime.startsWith('video/mp4') ? 'mp4' : 'webm';
}

export interface Ingest {
	name: string;
	url: string;
	missionnaire?: boolean;
	managed?: boolean;
	youtube?: boolean;
	/** The managed Missionnaire radio ingest only consumes audio. */
	audio_only?: boolean;
}

interface StreamConfig {
	container: 'webm' | 'mp4';
	targets: Ingest[];
	fps: number;
	video_bitrate_kbps: number;
	audio_bitrate_kbps: number;
	encoder: string;
	video_size?: [number, number];
	has_audio: boolean;
	record_local: boolean;
	feed_held: boolean;
	recording_format?: 'audio' | 'video' | 'both';
	recording_title?: string;
	recording_video_bitrate_kbps?: number;
	recording_audio_bitrate_kbps?: number;
}

interface StartedStream {
	command: string[];
	localRecordingPath: string | null;
	runId: number;
}

interface Runtime {
	canvas: HTMLCanvasElement;
	pair?: AudioPair;
	audioTrack?: MediaStreamTrack;
	mime: string;
	main: StreamConfig;
	held?: StreamConfig;
	heldStopped?: boolean;
	runIds: Partial<Record<StreamGroup, number>>;
}

function statuses(config: StreamConfig, group: StreamGroup): TargetStatus[] {
	return config.targets.map((target) => ({
		name: target.name,
		host: hostOf(target.url),
		state: 'connecting',
		reason: null,
		attempt: 0,
		retryAt: null,
		resumedAt: null,
		reconnectMs: null,
		congested: false,
		skippedFrames: 0,
		group,
		missionnaire: Boolean(target.missionnaire),
		managed: target.managed,
		youtube: target.youtube ?? /\byoutube\b/i.test(hostOf(target.url))
	}));
}

async function startEncoder(group: StreamGroup, config: StreamConfig): Promise<StartedStream> {
	return invoke<StartedStream>('start_stream', { group, config });
}

function stopWatchdog() {
	if (watchdog) clearInterval(watchdog);
	watchdog = null;
}

function startWatchdog() {
	stopWatchdog();
	watchdog = setInterval(() => {
		if (!runtime || recoveryTask || broadcast.stopping || broadcast.phase === 'idle') return;
		const state = recorder?.state ?? 'missing';
		if (
			captureHasStalled(
				state,
				lastChunkAt,
				Date.now(),
				recorderHasChunks ? CAPTURE_STALL_MS : CAPTURE_STARTUP_STALL_MS
			)
		) {
			void recoverCapture();
		} else if (recorderHasChunks && Date.now() - lastOutputAt >= OUTPUT_STALL_MS) {
			void recoverCapture('Studio capture encoder stopped advancing.');
		}
	}, 1_000);
}

function startRecorder(active: Runtime) {
	const { main } = active;
	const audioOnly = !main.targets.length && !main.feed_held && main.recording_format === 'audio';
	broadcast.activeFps = audioOnly ? null : main.fps;
	const stream = active.canvas.captureStream(active.main.fps);
	captureVideoTrack = stream.getVideoTracks()[0] ?? null;
	if (active.audioTrack) stream.addTrack(active.audioTrack);

	const current = new MediaRecorder(stream, {
		mimeType: active.mime,
		videoBitsPerSecond:
			Math.max(
				active.main.video_bitrate_kbps,
				active.main.record_local && active.main.recording_format !== 'audio'
					? (active.main.recording_video_bitrate_kbps ?? 0)
					: 0
			) * 1000,
		audioBitsPerSecond:
			Math.max(
				active.main.audio_bitrate_kbps,
				active.main.record_local ? (active.main.recording_audio_bitrate_kbps ?? 0) : 0
			) * 1000
	});
	recorder = current;
	recorderHasChunks = false;
	lastChunkAt = Date.now();
	lastOutputAt = lastChunkAt;
	const runId = active.runIds.main;
	const currentRun = () => runtime === active && active.runIds.main === runId;
	let pendingChunks = 0;
	let pendingBytes = 0;
	current.ondataavailable = ({ data }) => {
		if (data.size === 0 || recorder !== current || !currentRun()) return;
		if (
			pendingChunks >= MAX_PENDING_CAPTURE_CHUNKS ||
			pendingBytes + data.size > MAX_PENDING_CAPTURE_BYTES
		) {
			const reason = 'Studio capture exceeded its media queue limit.';
			if (broadcast.stopping) broadcast.error = reason;
			else void recoverCapture(reason);
			return;
		}
		if (!recorderHasChunks) {
			lastOutputAt = Date.now();
			noteBroadcast(`Studio capture produced its first ${active.mime} chunk.`);
		}
		recorderHasChunks = true;
		lastChunkAt = Date.now();
		chunks++;
		pendingChunks++;
		pendingBytes += data.size;
		chain = chain
			.then(async () => {
				if (!currentRun()) return;
				const buffer = await data.arrayBuffer();
				if (!currentRun()) return;
				await invoke('push_chunk', new Uint8Array(buffer), {
					headers: { 'x-studio-run-id': String(runId) }
				});
			})
			.catch((error) => {
				if (!currentRun()) return;
				if (broadcast.stopping) broadcast.error = String(error);
				else void recoverCapture(`Studio capture queue failed: ${String(error)}`);
			})
			.finally(() => {
				pendingChunks--;
				pendingBytes -= data.size;
			});
	};
	current.onerror = () => {
		if (recorder === current) void recoverCapture();
	};
	startStreamClock();
	// WebKit's MP4 recorder emits a fragment about once per second.
	current.start(active.main.container === 'mp4' ? 1_000 : 250);
	startWatchdog();
}

function stopMediaRecorder(current: MediaRecorder): Promise<boolean> {
	if (current.state === 'inactive') return Promise.resolve(true);
	return new Promise((resolve) => {
		const stopped = () => finish(true);
		const finish = (complete: boolean) => {
			clearTimeout(timeout);
			current.removeEventListener('stop', stopped);
			resolve(complete);
		};
		const timeout = setTimeout(() => finish(false), 1_000);
		current.addEventListener('stop', stopped, { once: true });
		try {
			current.stop();
		} catch {
			finish(false);
		}
	});
}

async function stopRecorder() {
	stopWatchdog();
	monitor.reset();
	broadcast.activeFps = null;
	broadcast.performance = { issue: null, speed: null };
	setPreviewThrottled(false);
	const current = recorder;
	if (current && !(await stopMediaRecorder(current)) && broadcast.stopping) {
		broadcast.error = 'Studio did not receive the final capture chunk.';
	}
	if (recorder === current) recorder = null;
	captureVideoTrack?.stop();
	captureVideoTrack = null;
	stopStreamClock();
}

async function failCapture() {
	broadcast.publicAutoRetry = false;
	stopWatchdog();
	await heldTask;
	await stopRecorder();
	const hadPair = Boolean(runtime?.pair);
	await runtime?.pair?.stop();
	if (runtime) runtime.runIds = {};
	await invoke('abort_stream', { group: null }).catch(() => {});
	chain = Promise.resolve();
	broadcast.phase = 'idle';
	broadcast.heldLive = false;
	broadcast.captureState = 'failed';
	broadcast.stats = null;
	broadcast.startedAt = null;
	broadcast.targets = broadcast.targets.map((target) => ({ ...target, state: 'failed' }));
	broadcast.localRecordingPath = null;
	recording.localPath = null;
	if (!recording.cloud) recording.startedAt = null;
	broadcast.error = hadPair ? t('error.capturePairStopped') : t('error.captureFailed');
	runtime = null;
	await detachListeners();
}

function waitToRestart(ms: number) {
	return new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			cancelRecoveryWait = null;
			resolve();
		};
		const timer = setTimeout(finish, ms);
		cancelRecoveryWait = finish;
	});
}

function recoverCapture(reason = 'Studio capture stalled. Restarting encoder.') {
	if (!runtime || recoveryTask || broadcast.stopping || !isStreaming()) return;
	recoveryTask = restartCapture(runtime, lifecycle, reason).finally(() => {
		recoveryTask = null;
	});
}

async function restartCapture(active: Runtime, generation: number, reason: string) {
	const stillCurrent = () => generation === lifecycle && !broadcast.stopping && runtime === active;
	// Invalidate old events and queued chunks before yielding to any IPC. The
	// replacement recorder must be able to forward its very first WebM header.
	active.runIds = {};
	broadcast.captureState = 'recovering';
	broadcast.phase = 'connecting';
	broadcast.stats = null;
	broadcast.targets = broadcast.targets.map((target) => ({
		...target,
		state: 'waiting',
		reason: null,
		retryAt: null,
		congested: false,
		resumedAt: null
	}));
	noteBroadcast(reason);
	await heldTask;
	if (!stillCurrent()) return;
	active.runIds = {};

	const now = Date.now();
	recoveryTimes = recoveryTimes.filter((at) => now - at < RECOVERY_WINDOW_MS);
	if (recoveryTimes.length >= MAX_RECOVERIES_PER_WINDOW) {
		await failCapture();
		return;
	}
	recoveryTimes.push(now);

	try {
		await stopRecorder();
		chain = Promise.resolve();
		const main = await retryRecovery(
			async () => {
				await invoke('abort_stream', { group: null });
				if (!stillCurrent()) return null;
				try {
					return await startEncoder('main', active.main);
				} catch (error) {
					if (stillCurrent()) noteBroadcast(`Capture encoder recovery failed: ${String(error)}`);
					throw error;
				}
			},
			stillCurrent,
			waitToRestart
		);
		// Stop waits for this task and owns shutdown if a start was in flight.
		if (!main || !stillCurrent()) return;
		active.runIds.main = main.runId;
		broadcast.command = main.command;
		broadcast.localRecordingPath = recording.localPath =
			active.pair?.path ?? main.localRecordingPath;
		broadcast.targets = [
			...statuses(active.main, 'main'),
			...(active.held ? statuses(active.held, 'held') : [])
		];
		startRecorder(active);
		if (active.held) void startHeld(active, active.held);
	} catch (error) {
		if (!stillCurrent()) return;
		noteBroadcast(`Capture recovery failed: ${String(error)}`);
		await failCapture();
	}
}

/** `targets` overrides the enabled destinations — only the launch self-test
 *  passes it; normal use takes what the operator ticked. */
export function startBroadcast(
	canvas: HTMLCanvasElement,
	audioTrack?: MediaStreamTrack,
	targets?: Ingest[],
	master?: AudioNode
) {
	if (isStreaming() || startupTask || recoveryTask || broadcast.stopping) return Promise.resolve();
	startupTask = openBroadcast(canvas, audioTrack, targets, master).finally(() => {
		startupTask = null;
		broadcast.starting = false;
	});
	return startupTask;
}

async function openBroadcast(
	canvas: HTMLCanvasElement,
	audioTrack?: MediaStreamTrack,
	targets?: Ingest[],
	master?: AudioNode
) {
	const generation = ++lifecycle;
	broadcast.publicAutoRetry = false;
	broadcast.error = null;
	broadcast.starting = true;
	broadcast.captureState = 'healthy';
	broadcast.recoveries = 0;
	broadcast.captureRecoveries = 0;
	broadcast.targets = [];
	recoveryTimes = [];
	chain = Promise.resolve();
	let pair: AudioPair | undefined;
	try {
		const isTest = liveSession.sessions.some(
			(session) => session._id === liveSession.selectedId && session.is_test
		);
		const destinations = studio.destinations.filter(
			(d) =>
				d.enabled &&
				!d.hold &&
				d.url.trim() &&
				(!isTest || destinationPlatform(d) === 'missionnaire')
		);
		const enabled =
			targets ??
			destinations.map((destination) => ({
				name: destination.name,
				url: destinationUrl(destination),
				managed: destination.managed,
				missionnaire: destinationPlatform(destination) === 'missionnaire',
				youtube: destinationPlatform(destination) === 'youtube',
				audio_only: Boolean(
					destination.managed && destinationPlatform(destination) === 'missionnaire' && audioTrack
				)
			}));
		const { settings } = studio;
		const recordLocal = recordsLocal();
		if (enabled.length === 0 && !recordLocal) throw new Error(t('error.noImmediateDestination'));
		const checkMissionnaireAudio = enabled.some((target) => target.missionnaire);
		let mime = pickMimeType();
		if (
			checkMissionnaireAudio &&
			enabled.length === 1 &&
			!recordLocal &&
			settings.encoder === 'hardware' &&
			heldDestinations().length === 0 &&
			typeof MediaRecorder !== 'undefined' &&
			MediaRecorder.isTypeSupported('video/mp4')
		) {
			const device = await studioDeviceInfo().catch(() => null);
			if (device?.os === 'macOS' && device.architecture === 'x86_64') mime = 'video/mp4';
		}
		if (generation !== lifecycle || broadcast.stopping) return;
		if (!mime) throw new Error(t('error.noRecorder'));

		const format = settings.recordingFormat;
		const title = currentStudioSessionTitle();
		const config: StreamConfig = {
			container: containerOf(mime),
			video_size: [canvas.width, canvas.height],
			targets: enabled,
			fps: settings.fps,
			video_bitrate_kbps: settings.videoBitrateKbps,
			audio_bitrate_kbps: settings.audioBitrateKbps,
			encoder: settings.encoder,
			has_audio: Boolean(audioTrack),
			record_local: recordLocal && format !== 'dual',
			feed_held: heldDestinations().length > 0,
			recording_format: format === 'dual' ? undefined : format,
			recording_title: title,
			recording_video_bitrate_kbps: settings.recordingVideoBitrateKbps,
			recording_audio_bitrate_kbps: settings.recordingAudioBitrateKbps
		};
		if (recordLocal && format === 'dual') {
			pair = await startAudioPair(master, title, () => {
				if (!pair || runtime?.pair !== pair) return;
				runtime.pair = pair = undefined;
				broadcast.localRecordingPath = recording.localPath = null;
				if (!recording.cloud) recording.startedAt = null;
				if (!enabled.length && !config.feed_held) void stopBroadcast();
			});
			if (generation !== lifecycle || broadcast.stopping) return await pair.stop();
		} else if (recordLocal) {
			resetAudioExport();
		}
		runtime = {
			canvas,
			pair,
			audioTrack,
			mime,
			main: config,
			runIds: {}
		};
		if (pair && enabled.length === 0 && !config.feed_held) {
			broadcast.localRecordingPath = recording.localPath = pair.path;
			broadcast.phase = 'live';
			broadcast.startedAt = Date.now();
			return;
		}
		await attachListeners();
		if (generation !== lifecycle || broadcast.stopping) return await pair?.stop();
		const result = await startEncoder('main', config);
		if (generation !== lifecycle || broadcast.stopping) {
			await pair?.stop();
			await invoke('abort_stream', { group: null }).catch(() => {});
			return;
		}
		runtime.runIds.main = result.runId;
		broadcast.command = result.command;
		broadcast.localRecordingPath = recording.localPath = pair?.path ?? result.localRecordingPath;
		broadcast.targets = statuses(config, 'main');
		chunks = 0;
		// Wait for the publisher to report delivery before enabling the next step.
		broadcast.phase = 'connecting';
		broadcast.startedAt = null;
		startRecorder(runtime);
	} catch (err) {
		broadcast.error = err instanceof Error ? err.message : String(err);
		await stopRecorder();
		await pair?.stop();
		broadcast.localRecordingPath = recording.localPath = null;
		await invoke('abort_stream', { group: null }).catch(() => {});
		broadcast.phase = 'idle';
		runtime = null;
		await detachListeners();
	}
}

function updateDelivery() {
	if (!runtime || broadcast.captureState !== 'healthy') return;
	const ready =
		runtime.main.targets.length === 0
			? Boolean(broadcast.stats?.out_time_ms)
			: broadcast.targets.some((output) => output.group === 'main' && output.state === 'live');
	if (ready) broadcast.startedAt ??= Date.now();
	broadcast.phase = ready ? 'live' : 'connecting';
}

async function attachListeners() {
	await detachListeners();
	unlisteners = [
		await listen<{ group: StreamGroup; runId: number; stats: Stats }>('stream://stats', (event) => {
			const { group, runId, stats } = event.payload;
			if (group !== 'main' || runtime?.runIds.main !== runId || broadcast.stopping) return;
			if (stats.out_time_ms > (broadcast.stats?.out_time_ms ?? 0)) {
				lastOutputAt = Date.now();
				if (broadcast.captureState === 'recovering') {
					broadcast.captureState = 'healthy';
					broadcast.captureRecoveries++;
					noteBroadcast('Capture encoder is advancing again.');
				}
			}
			broadcast.stats = stats;
			sampleOutputClock(stats.out_time_ms);
			const reading = monitor.sample(
				performance.now(),
				stats,
				frameCount(),
				broadcast.activeFps ?? 0
			);
			if (reading.issue !== broadcast.performance.issue) {
				setPreviewThrottled(Boolean(reading.issue));
				const summary = reading.issue
					? `Sustained ${reading.issue} lag.`
					: 'Performance recovered.';
				const change = reading.issue
					? ' Limiting editing preview to 5 fps.'
					: ' Restored editing preview.';
				noteBroadcast(studio.settings.studioMode ? summary + change : summary);
			}
			broadcast.performance = reading;
			updateDelivery();
		}),
		await listen<{
			group: StreamGroup;
			runId: number;
			index: number;
			state: TargetState;
			reason: string;
			attempt: number;
			retryInMs: number;
			reconnectMs: number | null;
			congested: boolean;
			skippedFrames: number;
		}>('stream://target', (event) => {
			if (runtime?.runIds[event.payload.group] !== event.payload.runId || broadcast.stopping)
				return;
			// Target indices are local to their output group.
			const target = broadcast.targets.filter((t) => t.group === event.payload.group)[
				event.payload.index
			];
			if (!target) return;
			const { state, reason, attempt, retryInMs, reconnectMs, congested, skippedFrames } =
				event.payload;
			if (state === 'live' && target.state !== 'live' && liveSession.publicRun) {
				const provider = target.missionnaire ? 'missionnaire' : target.youtube ? 'youtube' : null;
				if (
					provider &&
					(target.managed || !broadcast.targets.some((t) => t[provider] && t.managed))
				) {
					void refreshPublicDestinations(provider);
				}
			}
			if (state === 'live' && target.state !== 'live' && reconnectMs != null) {
				broadcast.recoveries++;
				target.resumedAt = Date.now();
				target.reconnectMs = reconnectMs;
			} else if (state !== 'live') {
				target.resumedAt = target.reconnectMs = null;
			}
			target.state = state;
			target.reason = reason || null;
			target.retryAt = retryInMs ? Date.now() + retryInMs : null;
			target.attempt = attempt ?? 0;
			target.congested = Boolean(congested);
			target.skippedFrames = skippedFrames ?? 0;
			updateDelivery();
		}),
		await listen<string>('stream://log', (event) => {
			broadcast.log = [...broadcast.log.slice(-199), event.payload];
		}),
		await listen<{ group: StreamGroup; runId: number; code: number; log: string[] }>(
			'stream://exited',
			(event) => {
				if (
					!isStreaming() ||
					event.payload.group !== 'main' ||
					broadcast.stopping ||
					runtime?.runIds[event.payload.group] !== event.payload.runId
				)
					return;
				void recoverCapture('Studio capture encoder exited.');
			}
		)
	];
}

async function detachListeners() {
	for (const un of unlisteners) un();
	unlisteners = [];
}

export async function stopBroadcast() {
	if (
		broadcast.stopping ||
		(!isStreaming() &&
			!broadcast.starting &&
			!publicStartTask &&
			!liveSession.publicRun &&
			!manualRecording.active &&
			!manualTask)
	)
		return;
	const { activeId, activeStartedAt } = liveSession;
	++lifecycle;
	broadcast.publicAutoRetry = false;
	markPublicEnding();
	broadcast.stopping = true;
	stopWatchdog();
	cancelRecoveryWait?.();
	try {
		// No new session can start until all previous start/abort IPC has settled.
		await Promise.all([startupTask, recoveryTask]);
		const savingLocal = Promise.all([stopManualLocalRecording(), runtime?.pair?.stop()]);
		// Close remote sessions even if a Go Live request is still in flight.
		const recordingSession = Promise.all([publicStartTask, pendingCloudRecordingStart()]).then(
			() => {
				const sessionId = activeId ?? liveSession.activeId;
				const sessionStartedAt = activeStartedAt ?? liveSession.activeStartedAt;
				if (sessionId && sessionStartedAt !== null) {
					return { sessionId, sessionStartedAt };
				}
				return cloudRecordingSession();
			}
		);
		await stopRecorder();
		let drainTimeout: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			chain,
			new Promise<void>((resolve) => {
				drainTimeout = setTimeout(() => {
					broadcast.error = 'Studio timed out while queuing the final capture chunk.';
					resolve();
				}, 2_000);
			})
		]);
		clearTimeout(drainTimeout);
		await heldTask;
		const session = await recordingSession;
		// Request the drain while Studio is still sending.
		const drainingRecording = session ? stopCloudRecording(session) : undefined;
		await invoke('stop_stream', { group: null }).catch((err) => {
			broadcast.error ??= String(err);
		});
		broadcast.phase = 'idle';
		broadcast.heldLive = false;
		broadcast.captureState = 'healthy';
		broadcast.recoveries = 0;
		broadcast.captureRecoveries = 0;
		broadcast.startedAt = null;
		broadcast.stats = null;
		broadcast.targets = [];
		broadcast.localRecordingPath = null;
		runtime = null;
		recoveryTimes = [];
		clearRecording();
		await detachListeners();
		await Promise.all([
			endSelectedSession(),
			drainingRecording ?? stopCloudRecording(),
			savingLocal
		]);
		if (recording.error) broadcast.error ??= recording.error;
	} finally {
		broadcast.stopping = false;
	}
}

let checkingPublicEnd = false;

export async function checkPublicBroadcastEnd() {
	const run = liveSession.publicRun;
	if (!run || run.ending || checkingPublicEnd || broadcast.stopping) return;
	checkingPublicEnd = true;
	try {
		const session = await getPublicSessionStatus(run.id).catch(() => null);
		if (session && !session.active && session.status === 'ended' && liveSession.publicRun === run) {
			await stopBroadcast().catch((error) => {
				broadcast.error ??= String(error);
			});
		}
	} finally {
		checkingPublicEnd = false;
	}
}

/** Host of an ingest URL, for showing which server a destination is on
 *  without ever putting the stream key on screen. */
export function hostOf(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return '';
	}
}

/** Format the encoder's byte counter. */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
	return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Held destinations that are enabled and configured. */
export function heldDestinations() {
	return studio.destinations.filter((d) => d.enabled && d.hold && d.url.trim());
}

/** Held publishers subscribe to the running encoder at the next keyframe. */
function startHeld(active: Runtime, config: StreamConfig): Promise<void> {
	if (heldTask) return heldTask;
	active.held = config;
	broadcast.targets = [
		...broadcast.targets.filter((target) => target.group !== 'held'),
		...statuses(config, 'held')
	];
	heldTask = (async () => {
		try {
			const result = await startEncoder('held', config);
			if (runtime !== active || active.held !== config || broadcast.stopping) return;
			active.runIds.held = result.runId;
			broadcast.heldLive = true;
		} catch (error) {
			if (runtime !== active || active.held !== config || broadcast.stopping) return;
			delete active.held;
			broadcast.heldLive = false;
			for (const target of broadcast.targets) {
				if (target.group === 'held') target.state = 'failed';
			}
			noteBroadcast(`Held output startup failed: ${String(error)}`);
		}
	})().finally(() => {
		heldTask = null;
	});
	return heldTask;
}

export async function goLiveHeld(): Promise<void> {
	const active = runtime;
	if (!active || !isStreaming() || broadcast.heldLive || broadcast.stopping || active.heldStopped)
		return;
	const held = heldDestinations();
	if (held.length === 0) return;
	const config: StreamConfig = {
		...active.main,
		targets: held.map((destination) => ({
			name: destination.name,
			url: destinationUrl(destination),
			managed: destination.managed,
			missionnaire: destinationPlatform(destination) === 'missionnaire',
			youtube: destinationPlatform(destination) === 'youtube',
			audio_only: Boolean(
				destination.managed &&
				destinationPlatform(destination) === 'missionnaire' &&
				active.main.has_audio
			)
		})),
		record_local: false
	};
	if (recoveryTask) {
		active.held = config;
		return;
	}
	await startHeld(active, config);
}

/** Check on the existing five-second public-status clock. Only an explicit Go
 * Live in this capture lifecycle authorizes changes; a restored session or
 * preview alone never starts a public broadcast. */
export async function retryPublicBroadcast(now = Date.now()) {
	if (
		!broadcast.publicAutoRetry ||
		!liveSession.publicRun ||
		liveSession.publicRun.ending ||
		!runtime ||
		broadcast.stopping
	)
		return;
	const { missionnaire, youtube } = liveSession.publicDestinations;
	if (
		missionnaire.status === 'live' &&
		(!liveSession.publicRun.youtube || youtube.status === 'live') &&
		(liveSession.publicRun.isTest ||
			!runtime.main.feed_held ||
			runtime.heldStopped ||
			broadcast.heldLive)
	) {
		publicRetryDelay = 5_000;
		nextPublicRetryAt = 0;
		return;
	}
	if (
		!broadcast.canPublish ||
		now < nextPublicRetryAt ||
		broadcast.publishing ||
		liveSession.publicBusy ||
		recoveryTask ||
		checkingPublicEnd
	)
		return;
	await publishPublicRun();
}

export async function goLivePublic(): Promise<void> {
	const session = liveSession.sessions.find((item) => item._id === liveSession.selectedId);
	if (
		!session ||
		!broadcast.canPublish ||
		broadcast.publishing ||
		liveSession.publicBusy ||
		liveSession.publicRun?.ending ||
		recoveryTask ||
		broadcast.stopping
	)
		return;
	beginPublicRun(session);
	if (runtime) runtime.heldStopped = false;
	broadcast.publicAutoRetry = true;
	publicRetryDelay = 5_000;
	await publishPublicRun();
}

async function publishPublicRun(): Promise<void> {
	const run = liveSession.publicRun;
	if (!run || !runtime || run.ending) return;
	broadcast.publishing = true;
	const generation = lifecycle;
	const previewRun = runtime.runIds.main;
	const canContinue = () =>
		generation === lifecycle &&
		previewRun === runtime?.runIds.main &&
		broadcast.publicAutoRetry &&
		broadcast.canPublish &&
		!broadcast.stopping;
	try {
		publicStartTask = startPublicDestinations(canContinue);
		await publicStartTask;
		if (
			!run.isTest &&
			canContinue() &&
			Object.values(liveSession.publicDestinations).some(({ status }) => status === 'live')
		) {
			await goLiveHeld();
		}
	} finally {
		publicStartTask = null;
		broadcast.publishing = false;
		nextPublicRetryAt = Date.now() + publicRetryDelay;
		publicRetryDelay = Math.min(publicRetryDelay * 2, 30_000);
	}
}

/** Disconnect the held destinations, leaving the main stream running. */
export async function stopHeld(): Promise<void> {
	if (runtime) {
		runtime.heldStopped = true;
		delete runtime.held;
		delete runtime.runIds.held;
	}
	await heldTask;
	await invoke('stop_stream', { group: 'held' }).catch(() => {});
	broadcast.heldLive = false;
	broadcast.targets = broadcast.targets.filter((target) => target.group !== 'held');
}

export function uptimeLabel(nowMs: number): string {
	if (!broadcast.startedAt) return '00:00:00';
	const total = Math.max(0, Math.floor((nowMs - broadcast.startedAt) / 1000));
	const h = String(Math.floor(total / 3600)).padStart(2, '0');
	const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
	const s = String(total % 60).padStart(2, '0');
	return `${h}:${m}:${s}`;
}

let manualCloud = $state(false);

export const manualRecording = $state({
	localStartedAt: null as number | null,
	get active() {
		return this.localStartedAt !== null || (manualCloud && recording.cloud);
	},
	pending: null as 'starting' | 'stopping' | null,
	path: null as string | null
});

export function mediaBusy() {
	return (
		isStreaming() ||
		broadcast.starting ||
		broadcast.stopping ||
		manualRecording.active ||
		Boolean(manualRecording.pending) ||
		recording.startedAt !== null ||
		audioExport.pending > 0
	);
}

let finishLocalCapture: (() => Promise<void>) | null = null;
let manualTask: Promise<void> | null = null;
let closingLocal: Promise<void> | null = null;

// A recorder error can be followed by a final chunk and a stop event while
// the operator is also stopping. All three must share one native close.
function finishManualLocalCapture() {
	if (closingLocal) return closingLocal;
	const finish = finishLocalCapture;
	if (!finish) return;
	finishLocalCapture = null;
	manualRecording.pending = 'stopping';
	closingLocal = Promise.resolve()
		.then(finish)
		.catch((error) => {
			manualRecording.path = null;
			throw error;
		})
		.finally(() => {
			manualRecording.localStartedAt = null;
			closingLocal = null;
			if (!manualTask) manualRecording.pending = null;
		});
	return closingLocal;
}

async function stopManualLocalRecording() {
	await manualTask;
	// Broadcast shutdown drains the cloud recorder for this session.
	// A future broadcast's cloud recording belongs to that new session.
	manualCloud = false;
	try {
		await finishManualLocalCapture();
	} catch (error) {
		broadcast.error ??= String(error);
	}
}

export function toggleManualRecording(
	canvas: HTMLCanvasElement,
	audio?: MediaStreamTrack,
	master?: AudioNode
) {
	if (manualTask || closingLocal || broadcast.stopping) return;
	manualTask = changeManualRecording(canvas, audio, master).finally(() => {
		manualTask = null;
		if (!closingLocal) manualRecording.pending = null;
	});
	return manualTask;
}

function createManualCapture(
	canvas: HTMLCanvasElement,
	audio: MediaStreamTrack | undefined,
	audioOnly: boolean
) {
	const settings = studio.settings;
	// For a standalone MP3, avoid encoding the Program canvas just to have
	// FFmpeg discard it. The audio track belongs to the shared mixer.
	if (
		audioOnly &&
		audio &&
		typeof MediaStream !== 'undefined' &&
		typeof MediaRecorder !== 'undefined'
	) {
		for (const [mimeType, container] of [
			['audio/webm;codecs=opus', 'webm'],
			['audio/webm', 'webm'],
			['audio/mp4', 'mp4']
		] as const) {
			if (!MediaRecorder.isTypeSupported(mimeType)) continue;
			try {
				const capture = new MediaRecorder(new MediaStream([audio]), {
					mimeType,
					audioBitsPerSecond: settings.recordingAudioBitrateKbps * 1000
				});
				return { capture, container, video: undefined };
			} catch {
				// Some webviews advertise a MIME type but reject audio-only tracks.
			}
		}
	}

	const mimeType = pickMimeType();
	if (!mimeType) throw new Error(t('error.noRecorder'));
	const stream = canvas.captureStream(settings.fps);
	const video = stream.getVideoTracks()[0];
	try {
		if (audio) stream.addTrack(audio);
		const capture = new MediaRecorder(stream, { mimeType });
		return { capture, container: containerOf(mimeType), video };
	} catch (error) {
		video?.stop();
		throw error;
	}
}

async function changeManualRecording(
	canvas: HTMLCanvasElement,
	audio?: MediaStreamTrack,
	master?: AudioNode
) {
	manualRecording.pending = manualRecording.active ? 'stopping' : 'starting';
	recording.error = null;
	let localFailure: string | null = null;
	try {
		if (manualRecording.active) {
			const results = await Promise.allSettled([
				finishManualLocalCapture(),
				manualCloud ? stopCloudRecording() : undefined
			]);
			manualCloud = manualCloud && recording.cloud;
			for (const result of results) {
				if (result.status === 'rejected') throw result.reason;
			}
			return;
		}
		const settings = studio.settings;
		const local = settings.recordingMode === 'local' || settings.recordingMode === 'both';
		const cloud = settings.recordingMode === 'cloud' || settings.recordingMode === 'both';
		if (!local && !cloud) return;
		const canRecordCloud = Boolean(liveSession.activeId && !liveSession.publicRun?.isTest);
		if (cloud && !canRecordCloud && !local) {
			throw new Error('Start a live service before recording to the cloud.');
		}
		const format = settings.recordingFormat;
		if (local && format === 'dual') {
			const pair = await startAudioPair(master, currentStudioSessionTitle(), () => {
				if (finishLocalCapture !== pair.stop) return;
				manualRecording.path = manualRecording.localStartedAt = null;
				finishLocalCapture = null;
			});
			manualRecording.path = pair.path;
			finishLocalCapture = pair.stop;
			manualRecording.localStartedAt = Date.now();
		} else if (local && format !== 'dual') {
			resetAudioExport();
			manualRecording.path = null;
			if (format !== 'video' && !audio)
				throw new Error('Add an audio source before recording audio.');
			const { capture, container, video } = createManualCapture(canvas, audio, format === 'audio');
			let queued = Promise.resolve();
			let pendingBytes = 0;
			let writeFailed = false;
			let result: StartedStream;
			try {
				result = await invoke<StartedStream>('start_stream', {
					group: 'recording',
					config: {
						container,
						video_size: [canvas.width, canvas.height],
						targets: [],
						fps: settings.fps,
						video_bitrate_kbps: settings.videoBitrateKbps,
						audio_bitrate_kbps: settings.audioBitrateKbps,
						encoder: settings.encoder,
						has_audio: Boolean(audio),
						record_local: true,
						feed_held: false,
						recording_format: format,
						recording_title: currentStudioSessionTitle(),
						recording_video_bitrate_kbps: settings.recordingVideoBitrateKbps,
						recording_audio_bitrate_kbps: settings.recordingAudioBitrateKbps
					} satisfies StreamConfig
				});
			} catch (cause) {
				video?.stop();
				throw cause;
			}
			manualRecording.path = result.localRecordingPath ?? null;
			function failLocal(cause: unknown) {
				if (localFailure !== null) return;
				localFailure = cause instanceof Error ? cause.message : String(cause);
				recording.error = localFailure;
				manualRecording.path = manualRecording.localStartedAt = null;
				void finishManualLocalCapture()?.catch(() => {
					// Keep the original recording error visible.
				});
			}
			function failWrite(cause: unknown) {
				writeFailed = true;
				failLocal(cause);
			}
			const unexpectedStop = () => failLocal('The local recorder stopped unexpectedly.');
			capture.addEventListener('stop', unexpectedStop);
			capture.onerror = (event) =>
				failLocal('error' in event && event.error ? event.error : 'The local recorder failed.');
			capture.ondataavailable = ({ data }) => {
				if (!data.size || writeFailed) return;
				if (pendingBytes + data.size > MAX_PENDING_CAPTURE_BYTES)
					return failWrite('The local recorder could not keep up.');
				pendingBytes += data.size;
				queued = queued
					.then(async () => {
						if (writeFailed) return;
						const buffer = await data.arrayBuffer();
						if (writeFailed) return;
						await invoke('push_chunk', new Uint8Array(buffer), {
							headers: { 'x-studio-run-id': String(result.runId), 'x-studio-recording': '1' }
						});
					})
					.catch(failWrite)
					.finally(() => {
						pendingBytes -= data.size;
					});
			};
			finishLocalCapture = async () => {
				capture.removeEventListener('stop', unexpectedStop);
				const complete = await stopMediaRecorder(capture);
				capture.ondataavailable = capture.onerror = null;
				video?.stop();
				// Preserve the final chunk after a recorder error. An unresponsive
				// writer must not keep the native recording slot open indefinitely.
				if (!writeFailed && pendingBytes) {
					let timeout: ReturnType<typeof setTimeout> | undefined;
					await Promise.race([
						queued,
						new Promise<void>((resolve) => {
							timeout = setTimeout(() => {
								failWrite('Studio timed out saving the final local recording chunk.');
								resolve();
							}, 2_000);
						})
					]);
					clearTimeout(timeout);
				}
				await invoke('stop_stream', { group: 'recording' });
				if (localFailure !== null) throw new Error(localFailure);
				if (!complete) throw new Error('Studio did not receive the final local recording chunk.');
			};
			try {
				capture.start(500);
				if (localFailure === null) manualRecording.localStartedAt = Date.now();
			} catch (cause) {
				failLocal(cause);
				await closingLocal;
			}
		}
		if (cloud && canRecordCloud) {
			// A cloud recorder already owned by the broadcast is independent.
			const startCloud = !recording.cloud && !recording.cloudPending;
			if (startCloud) await startCloudRecording(true);
			manualCloud = startCloud && recording.cloud;
			recording.error ??= localFailure;
		} else if (cloud) {
			recording.error = 'Local recording started. Start a live service to use cloud recording.';
		}
	} catch (cause) {
		recording.error = String(cause);
	} finally {
		if (!manualRecording.active) finishLocalCapture = null;
	}
}
