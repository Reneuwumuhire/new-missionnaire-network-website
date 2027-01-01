import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { broadcast, startBroadcast, stopBroadcast, type TargetState } from './broadcast.svelte';
import { frameCount, setPreviewThrottled } from './compositor';
import { liveSession } from './live-session.svelte';
import { markProgrammeRecordingStarted, recording } from './recording.svelte';
import { studio } from './state.svelte';
import { streamStatus } from './stream-status';

const { listeners, invoke } = vi.hoisted(() => ({
	listeners: new Map<string, (event: { payload: unknown }) => void>(),
	invoke: vi.fn()
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({
	listen: async (event: string, callback: (event: { payload: unknown }) => void) => {
		listeners.set(event, callback);
		return () => listeners.delete(event);
	}
}));
vi.mock('./compositor', () => ({ frameCount: vi.fn(), setPreviewThrottled: vi.fn() }));

const captures: Capture[] = [];
class Capture extends EventTarget {
	static isTypeSupported = () => true;
	state = 'inactive';
	ondataavailable?: (event: { data: Blob }) => void;
	start() {
		this.state = 'recording';
		captures.push(this);
		// Emit immediately, while the replacement may still be inside recovery.
		this.send('header-' + captures.length);
	}
	send(chunk: string) {
		this.ondataavailable?.({ data: new Blob([chunk]) });
	}
	stop() {
		this.state = 'inactive';
		this.dispatchEvent(new Event('stop'));
	}
}

const canvas = {
	width: 1280,
	height: 720,
	captureStream: () => ({ getVideoTracks: () => [{ stop: vi.fn() }], addTrack: vi.fn() })
} as unknown as HTMLCanvasElement;
const outputs = [
	{ name: 'Radio', url: 'rtmp://localhost/radio', missionnaire: true },
	{ name: 'Video', url: 'rtmp://localhost/video', youtube: true }
];
const start = () => startBroadcast(canvas, {} as MediaStreamTrack, outputs);
const flush = () => vi.advanceTimersByTimeAsync(0);
const commands = (name: string) => invoke.mock.calls.filter(([command]) => command === name);
const chunks = () =>
	commands('push_chunk').map(([, data, options]) => [
		options.headers['x-studio-run-id'],
		new TextDecoder().decode(data)
	]);

function emit(event: string, runId: number, detail = {}) {
	listeners.get('stream://' + event)!({ payload: { group: 'main', runId, ...detail } });
}

function target(runId: number, index: number, state: TargetState, detail = {}) {
	emit('target', runId, { index, state, ...detail });
}

function progress(runId: number, out_time_ms: number) {
	emit('stats', runId, {
		stats: { out_time_ms, dropped_frames: 0, duplicated_frames: 0, backpressure_events: 0 }
	});
}

let runId: number;
const started = () => ({
	runId: ++runId,
	command: [],
	localRecordingPath: 'service-' + runId + '.mp4'
});
const startEncoder = vi.fn();
const abortEncoder = vi.fn();

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('MediaRecorder', Capture);
	vi.mocked(frameCount).mockReturnValue(0);
	runId = 0;
	captures.length = 0;
	startEncoder.mockImplementation(started);
	invoke.mockImplementation(async (command) => {
		if (command === 'start_stream') return startEncoder();
		if (command === 'abort_stream') return abortEncoder();
	});
	const { fps, recordingMode } = studio.settings;
	const previousType = studio.service.type;
	studio.service.type = 'live';
	studio.settings.fps = 30;
	studio.settings.recordingMode = 'local';
	return () => {
		studio.service.type = previousType;
		Object.assign(studio.settings, { fps, recordingMode });
	};
});

afterEach(async () => {
	await stopBroadcast();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});

it('recovers a silent capture only after fresh encoder output and ignores the old run', async () => {
	await start();
	target(1, 0, 'live');
	progress(1, 9000);
	// The old queue is still inside Blob.arrayBuffer when the watchdog trips.
	const pending = new Blob(['still reading']);
	let release!: (buffer: ArrayBuffer) => void;
	const read = vi
		.spyOn(pending, 'arrayBuffer')
		.mockReturnValue(new Promise<ArrayBuffer>((resolve) => (release = resolve)));
	captures[0].ondataavailable?.({ data: pending });
	await vi.advanceTimersByTimeAsync(4000);
	expect(read).toHaveBeenCalledOnce();
	expect(chunks().at(-1)).toEqual(['2', 'header-2']);
	release(new ArrayBuffer(1));
	expect(broadcast.captureState).toBe('recovering');
	expect(broadcast.canPublish).toBe(false);
	expect(captures[0].state).toBe('inactive');
	captures[0].send('stale');
	emit('exited', 1);
	progress(1, 10000);
	target(1, 0, 'live');
	await flush();
	expect(broadcast.stats).toBeNull();
	expect(broadcast.targets[0].state).toBe('connecting');
	expect(chunks()).toEqual([
		['1', 'header-1'],
		['2', 'header-2']
	]);
	target(2, 0, 'live');
	progress(2, 0);
	expect(broadcast.captureState).toBe('recovering');
	expect(broadcast.captureRecoveries).toBe(0);
	progress(2, 250);
	progress(2, 500);
	expect(broadcast.captureState).toBe('healthy');
	expect(broadcast.captureRecoveries).toBe(1);
	expect(broadcast.recoveries).toBe(0);
	expect(broadcast.canPublish).toBe(true);
});

it('reports capture failure after the bounded attempts and stops retrying', async () => {
	await start();
	startEncoder.mockRejectedValue(new Error('encoder unavailable'));
	emit('exited', 1);
	await vi.advanceTimersByTimeAsync(3999);
	expect(broadcast.captureState).toBe('recovering');
	expect(startEncoder).toHaveBeenCalledTimes(3);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(startEncoder).toHaveBeenCalledTimes(4);
	expect(streamStatus(broadcast, liveSession).label).toBe('status.captureFailed');
	expect(broadcast.phase).toBe('idle');
	expect(broadcast.canPublish).toBe(false);
	expect(recording.localPath).toBeNull();
	expect(listeners.size).toBe(0);
});

it.each(['backoff', 'abort', 'start'])(
	'stops during recovery %s before allowing a fresh run',
	async (stage) => {
		await start();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		if (stage === 'backoff') startEncoder.mockRejectedValueOnce(new Error('busy'));
		if (stage === 'abort') abortEncoder.mockReturnValueOnce(gate);
		if (stage === 'start') startEncoder.mockImplementationOnce(() => gate.then(started));
		emit('exited', 1);
		await flush();
		expect(broadcast.captureState).toBe('recovering');
		expect(abortEncoder).toHaveBeenCalledOnce();
		expect(startEncoder).toHaveBeenCalledTimes(stage === 'abort' ? 1 : 2);
		const stopping = stopBroadcast();
		await flush();
		try {
			if (stage === 'backoff') {
				// Stop cancels the delay without advancing the fake clock.
				expect(broadcast.phase).toBe('idle');
			} else {
				expect(broadcast.stopping).toBe(true);
				expect(commands('stop_stream')).toHaveLength(0);
				await start();
				expect(captures).toHaveLength(1);
			}
		} finally {
			release();
		}
		await stopping;
		expect(commands('stop_stream')).toHaveLength(1);
		await start();
		target(runId, 0, 'live');
		await vi.advanceTimersByTimeAsync(3500);
		expect(chunks().at(-1)).toEqual([String(runId), 'header-2']);
		expect(abortEncoder).toHaveBeenCalledOnce();
		expect(captures).toHaveLength(2);
		expect(broadcast.canPublish).toBe(true);
	}
);

it('counts restored outputs once and keeps the recorder running during partial and total outages', async () => {
	await start();
	expect(commands('start_stream')[0][1]).toMatchObject({ config: { record_local: true } });
	markProgrammeRecordingStarted();
	const status = () => streamStatus(broadcast, liveSession);
	target(1, 0, 'live');
	target(1, 1, 'live');
	const startedAt = broadcast.startedAt;
	target(1, 0, 'reconnecting', { attempt: 2, retryInMs: 3000 });
	expect(broadcast.targets[0]).toMatchObject({ attempt: 2, retryAt: Date.now() + 3000 });
	expect(status().warning).toBe('status.partial');
	expect(broadcast.canPublish).toBe(true);
	target(1, 1, 'stalled');
	expect(status().label).toBe('target.reconnecting');
	expect(broadcast.canPublish).toBe(false);
	expect(broadcast.recoveries).toBe(0);
	await vi.advanceTimersByTimeAsync(1000);
	captures[0].send('during outage');
	await flush();
	expect(chunks().at(-1)).toEqual(['1', 'during outage']);
	target(1, 1, 'live', { reconnectMs: 1000 });
	target(1, 1, 'live', { reconnectMs: 1000 });
	expect(broadcast.recoveries).toBe(1);
	expect(broadcast.startedAt).toBe(startedAt);
	target(1, 0, 'live', { reconnectMs: 1700 });
	expect(broadcast.targets[0]).toMatchObject({ retryAt: null, reconnectMs: 1700 });
	expect(broadcast.recoveries).toBe(2);
	expect(broadcast.captureRecoveries).toBe(0);
	expect(status().warning).toBeNull();
	expect(recording.localPath).toBe('service-1.mp4');
	expect(recording.startedAt).not.toBeNull();
	expect(captures[0].state).toBe('recording');
	expect(startEncoder).toHaveBeenCalledOnce();
	expect(abortEncoder).not.toHaveBeenCalled();
	const stopping = stopBroadcast();
	expect(status().label).toBe('controls.stopping');
	emit('exited', 1);
	await stopping;
	expect(status().label).toBe('status.offline');
	expect(recording.localPath).toBeNull();
	expect(broadcast.recoveries).toBe(0);
	expect(listeners.size).toBe(0);
});

it('throttles and restores the editor for sustained Program lag without restarting delivery', async () => {
	await start();
	target(1, 0, 'live');
	progress(1, 0);
	let frames = 0;
	for (const [index, count] of [60, 30, 30, 60, 60].entries()) {
		await vi.advanceTimersByTimeAsync(2000);
		captures[0].send('data');
		frames += count;
		vi.mocked(frameCount).mockReturnValue(frames);
		progress(1, (index + 1) * 2000);
		expect(broadcast.performance.issue).toBe(index === 2 || index === 3 ? 'render' : null);
	}
	expect(vi.mocked(setPreviewThrottled).mock.calls).toEqual([[true], [false]]);
	expect(broadcast.canPublish).toBe(true);
	expect(startEncoder).toHaveBeenCalledOnce();
});
