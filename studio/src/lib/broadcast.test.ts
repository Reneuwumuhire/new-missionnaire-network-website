import { afterEach, expect, it, vi } from 'vitest';

const { invoke, controlCloudRecording, getPublicSessionStatus, liveSession } = vi.hoisted(() => ({
	invoke: vi.fn(),
	controlCloudRecording: vi.fn(),
	getPublicSessionStatus: vi.fn(),
	liveSession: {
		activeId: null as string | null,
		activeStartedAt: null as number | null,
		publicRun: null as { id: string; ending: boolean } | null
	}
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./live-session.svelte', () => ({
	liveSession,
	controlCloudRecording,
	currentStudioSessionTitle: () => 'Sunday service',
	getPublicSessionStatus,
	markPublicEnding: () => {},
	endSelectedSession: () => {}
}));
vi.mock('./state.svelte', () => ({
	studio: {
		settings: {
			recordingMode: 'local',
			recordingFormat: 'audio',
			recordingAudioBitrateKbps: 192,
			fps: 30
		}
	}
}));

import {
	broadcast,
	checkPublicBroadcastEnd,
	manualRecording,
	stopBroadcast,
	toggleManualRecording
} from './broadcast.svelte';
import { recording } from './recording.svelte';
import { studio } from './state.svelte';

class Capture extends EventTarget {
	static isTypeSupported = (_type: string) => true;
	state = 'inactive';
	ondataavailable?: (event: { data: Blob }) => void;
	onerror?: (event: Event) => void;
	start() {
		this.state = 'recording';
	}
	stop() {
		this.state = 'inactive';
		this.ondataavailable?.({ data: new Blob(['last audio chunk']) });
		this.dispatchEvent(new Event('stop'));
	}
}

class AudioStream {
	constructor(readonly tracks: MediaStreamTrack[]) {}
}

afterEach(() => {
	liveSession.publicRun = null;
	liveSession.activeId = null;
	liveSession.activeStartedAt = null;
	studio.settings.recordingMode = 'local';
	broadcast.phase = 'idle';
	recording.error = null;
	recording.cloud = false;
	recording.startedAt = null;
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	invoke.mockReset();
	controlCloudRecording.mockReset();
	getPublicSessionStatus.mockReset();
});

it.each([
	['audio/webm;codecs=opus', 'webm'],
	['audio/mp4', 'mp4']
])('records single MP3 from %s without capturing Program video', async (mimeType, container) => {
	const created = vi.fn();
	vi.stubGlobal('MediaStream', AudioStream);
	vi.stubGlobal(
		'MediaRecorder',
		class extends Capture {
			static isTypeSupported = (type: string) => type === mimeType;
			constructor(stream: AudioStream, options: MediaRecorderOptions) {
				super();
				created(stream.tracks, options);
			}
		}
	);
	const audio = { stop: vi.fn() };
	const canvas = { captureStream: vi.fn() };
	invoke.mockResolvedValue({ runId: 13, localRecordingPath: 'Sunday.mp3' });
	await toggleManualRecording(canvas as never, audio as never);
	expect(manualRecording.active).toBe(true);
	await toggleManualRecording(canvas as never);
	expect(canvas.captureStream).not.toHaveBeenCalled();
	expect(created).toHaveBeenCalledWith([audio], { mimeType, audioBitsPerSecond: 192000 });
	expect(invoke.mock.calls[0][1].config).toMatchObject({
		container,
		has_audio: true,
		recording_format: 'audio'
	});
	expect(invoke.mock.calls.map(([command]) => command)).toEqual([
		'start_stream',
		'push_chunk',
		'stop_stream'
	]);
	expect(audio.stop).not.toHaveBeenCalled();
});

it('falls back to canvas capture when the webview rejects audio-only streams', async () => {
	vi.stubGlobal('MediaStream', AudioStream);
	vi.stubGlobal(
		'MediaRecorder',
		class extends Capture {
			constructor(stream: unknown) {
				super();
				if (stream instanceof AudioStream) throw new Error('unsupported');
			}
		}
	);
	const audio = { stop: vi.fn() };
	const video = { stop: vi.fn() };
	const addTrack = vi.fn();
	const canvas = { captureStream: () => ({ getVideoTracks: () => [video], addTrack }) };
	invoke.mockResolvedValue({ runId: 14, localRecordingPath: 'Sunday.mp3' });
	await toggleManualRecording(canvas as never, audio as never);
	expect(manualRecording.active).toBe(true);
	await toggleManualRecording(canvas as never);
	expect(addTrack).toHaveBeenCalledWith(audio);
	expect(video.stop).toHaveBeenCalledOnce();
	expect(audio.stop).not.toHaveBeenCalled();
});

it('cleans up a failed fallback without closing the shared audio track', async () => {
	vi.stubGlobal('MediaStream', AudioStream);
	vi.stubGlobal(
		'MediaRecorder',
		class extends Capture {
			static isTypeSupported = (mime: string) => mime.startsWith('video/');
			constructor() {
				super();
				throw new Error('unavailable');
			}
		}
	);
	const audio = { stop: vi.fn() };
	const video = { stop: vi.fn() };
	const canvas = { captureStream: () => ({ getVideoTracks: () => [video], addTrack: vi.fn() }) };
	manualRecording.path = 'Prior service.mp3';
	await toggleManualRecording(canvas as never, audio as never);
	expect(manualRecording.active).toBe(false);
	expect(manualRecording.path).toBeNull();
	expect(video.stop).toHaveBeenCalledOnce();
	expect(audio.stop).not.toHaveBeenCalled();
	expect(invoke).not.toHaveBeenCalled();
});

function manualCapture() {
	const audio = { stop: vi.fn() };
	const video = { stop: vi.fn() };
	const canvas = { captureStream: () => ({ getVideoTracks: () => [video], addTrack: vi.fn() }) };
	let capture!: Capture;
	vi.stubGlobal('MediaStream', undefined);
	vi.stubGlobal(
		'MediaRecorder',
		class extends Capture {
			constructor() {
				super();
				capture = this;
			}
		}
	);
	invoke.mockResolvedValue({ runId: 15, localRecordingPath: 'Sunday.mp3' });
	const toggle = () => toggleManualRecording(canvas as never, audio as never);
	return {
		audio,
		video,
		toggle,
		get capture() {
			return capture;
		}
	};
}

it.each([
	['write rejection', 'Disk full'],
	['queue overflow', 'could not keep up'],
	['recorder error', 'local recorder failed'],
	['unexpected stop', 'stopped unexpectedly']
])('finalizes only the manual recorder on %s', async (failure, message) => {
	const take = manualCapture();
	broadcast.phase = 'live';
	await take.toggle();
	expect(manualRecording.active).toBe(true);
	const { capture } = take;
	if (failure === 'write rejection') {
		invoke.mockRejectedValueOnce(new Error('Disk full'));
		capture.ondataavailable?.({ data: new Blob(['chunk']) });
	} else if (failure === 'queue overflow') {
		capture.ondataavailable?.({ data: { size: 8 * 1024 * 1024 + 1 } as Blob });
	} else if (failure === 'recorder error') {
		capture.onerror?.(new Event('error'));
		capture.stop(); // Webviews follow an error with a final chunk and a stop event.
	} else {
		capture.stop();
	}
	await vi.waitFor(() => expect(take.video.stop).toHaveBeenCalledOnce());
	await vi.waitFor(() => expect(manualRecording.pending).toBeNull());
	expect(manualRecording.active).toBe(false);
	expect(manualRecording.localStartedAt).toBeNull();
	expect(manualRecording.path).toBeNull();
	expect(recording.error).toContain(message);
	expect(take.audio.stop).not.toHaveBeenCalled();
	expect(broadcast.phase).toBe('live');
	expect(controlCloudRecording).not.toHaveBeenCalled();
	expect(invoke.mock.calls.filter(([name]) => name === 'stop_stream')).toEqual([
		['stop_stream', { group: 'recording' }]
	]);
	await take.toggle();
	expect(manualRecording.active).toBe(true);
	capture.dispatchEvent(new Event('stop'));
	expect(recording.error).toBeNull();
	await take.toggle();
	expect(manualRecording.path).toBe('Sunday.mp3');
});

it('releases a stuck writer and ignores its late failure after the next take starts', async () => {
	vi.useFakeTimers();
	const take = manualCapture();
	await take.toggle();
	let rejectPush!: (error: Error) => void;
	invoke.mockReturnValueOnce(new Promise((_, reject) => (rejectPush = reject)));
	take.capture.ondataavailable?.({ data: new Blob(['chunk']) });
	await vi.advanceTimersByTimeAsync(0);
	expect(invoke.mock.calls.at(-1)?.[0]).toBe('push_chunk');
	take.capture.onerror?.(new Event('error'));
	expect(manualRecording.active).toBe(false);
	expect(manualRecording.pending).toBe('stopping');
	expect(take.toggle()).toBeUndefined();
	await vi.advanceTimersByTimeAsync(2_001);
	expect(invoke).toHaveBeenLastCalledWith('stop_stream', { group: 'recording' });
	expect(manualRecording.pending).toBeNull();
	await take.toggle();
	rejectPush(new Error('Old write failed'));
	await vi.advanceTimersByTimeAsync(0);
	expect(manualRecording.active).toBe(true);
	expect(recording.error).toBeNull();
	await take.toggle();
});

it('keeps an existing broadcast cloud recorder separate from manual capture', async () => {
	const take = manualCapture();
	studio.settings.recordingMode = 'both';
	liveSession.activeId = 'live-id';
	liveSession.activeStartedAt = 1234;
	controlCloudRecording.mockResolvedValue({ id: 'cloud-copy', tailComplete: true });
	await take.toggle();
	await stopBroadcast();
	expect(recording.cloud).toBe(false);
	controlCloudRecording.mockClear();
	// The next service already has its automatic cloud recording.
	liveSession.activeId = 'next-live-id';
	recording.cloud = true;
	expect(manualRecording.active).toBe(false);
	await take.toggle();
	take.capture.onerror?.(new Event('error'));
	await vi.waitFor(() => expect(manualRecording.pending).toBeNull());
	expect(manualRecording.active).toBe(false);
	expect(recording.cloud).toBe(true);
	expect(controlCloudRecording).not.toHaveBeenCalled();
});

it('leaves a concurrent manual cloud recording running when local capture fails', async () => {
	const take = manualCapture();
	studio.settings.recordingMode = 'both';
	liveSession.activeId = 'live-id';
	liveSession.activeStartedAt = 1234;
	let started!: () => void;
	controlCloudRecording.mockReturnValueOnce(new Promise<void>((resolve) => (started = resolve)));
	const starting = take.toggle();
	await vi.waitFor(() => expect(controlCloudRecording).toHaveBeenCalledOnce());
	take.capture.onerror?.(new Event('error'));
	started();
	await starting;
	await vi.waitFor(() => expect(manualRecording.pending).toBeNull());
	expect(recording.error).toContain('local recorder failed');
	expect(manualRecording.localStartedAt).toBeNull();
	expect(manualRecording.path).toBeNull();
	expect(manualRecording.active).toBe(true);
	expect(recording.cloud).toBe(true);
	expect(controlCloudRecording).toHaveBeenCalledOnce();
	expect(take.audio.stop).not.toHaveBeenCalled();
	controlCloudRecording.mockResolvedValue({ id: 'cloud-copy' });
	await take.toggle();
	expect(recording.cloud).toBe(false);
	expect(manualRecording.active).toBe(false);
	expect(controlCloudRecording).toHaveBeenLastCalledWith('stop', undefined);
});

it.each(['Studio', 'Admin'])('finishes a local recording when %s ends the live', async (origin) => {
	vi.stubGlobal('MediaRecorder', Capture);
	const track = { stop: vi.fn() };
	const canvas = { captureStream: () => ({ getVideoTracks: () => [track], addTrack: vi.fn() }) };
	let encoderStarted!: (result: { localRecordingPath: string; runId: number }) => void;
	invoke
		.mockResolvedValue(undefined)
		.mockReturnValueOnce(new Promise((resolve) => (encoderStarted = resolve)));
	const path = '/Movies/Missionnaire Studio/Sunday service.mp3';
	const starting = toggleManualRecording(canvas as never, {} as MediaStreamTrack);
	liveSession.publicRun = { id: 'live-id', ending: false };
	getPublicSessionStatus.mockResolvedValue({ active: false, status: 'ended' });
	const stopping = origin === 'Studio' ? stopBroadcast() : checkPublicBroadcastEnd();
	encoderStarted({ localRecordingPath: path, runId: 12 });
	await Promise.all([starting, stopping]);

	const localStop = invoke.mock.calls.findIndex(
		([command, args]) => command === 'stop_stream' && args.group === 'recording'
	);
	const finalChunk = invoke.mock.calls.findIndex(([command]) => command === 'push_chunk');
	expect(finalChunk).toBeGreaterThan(0);
	expect(localStop).toBeGreaterThan(finalChunk);
	expect(
		invoke.mock.calls.filter(
			([command, args]) => command === 'stop_stream' && args.group === 'recording'
		)
	).toHaveLength(1);
	expect(track.stop).toHaveBeenCalledOnce();
	expect(manualRecording.active).toBe(false);
	expect(manualRecording.path).toBe(path);
});
