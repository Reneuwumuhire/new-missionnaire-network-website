import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { audioExport, resetAudioExport, startAudioPair } from './audio-pair.svelte';
import {
	broadcast,
	manualRecording,
	startBroadcast,
	stopBroadcast,
	toggleManualRecording
} from './broadcast.svelte';
import { recording } from './recording.svelte';
import { studio } from './state.svelte';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('./live-session.svelte', () => ({
	liveSession: { sessions: [], publicRun: null },
	currentStudioSessionTitle: () => 'Sunday',
	markPublicEnding: () => {},
	endSelectedSession: () => {}
}));
vi.mock('./state.svelte', () => ({
	studio: {
		settings: {
			recordingMode: 'local',
			recordingFormat: 'dual',
			fps: 30,
			recordingHqBitrateKbps: 192,
			recordingLqBitrateKbps: 48
		},
		destinations: [],
		service: { type: 'live' }
	}
}));

class Tap {
	connect = vi.fn();
	disconnect = vi.fn();
	port = {
		onmessage: (_message: { data: Float32Array | null }) => {},
		postMessage: vi.fn(() => {
			this.port.onmessage({ data: new Float32Array([0.5, -0.5]) });
			this.port.onmessage({ data: null });
		}),
		close: vi.fn()
	};
}

const canvas = { captureStream: vi.fn() };
let tap: Tap;
const master = {
	context: { sampleRate: 48_000, audioWorklet: { addModule: vi.fn() } },
	connect: vi.fn((node: Tap) => {
		tap = node;
	}),
	disconnect: vi.fn()
};
const bus = master as unknown as AudioNode;
const path = 'HQ-Sunday.mp3';
const copy = { path: 'LQ-Sunday.mp3', lqKbps: 48 };
const saved = { ...copy, hqKbps: 192, requestedLqKbps: 48 };

beforeEach(() => {
	studio.settings.recordingHqBitrateKbps = 192;
	studio.settings.recordingLqBitrateKbps = 48;
	vi.stubGlobal('AudioWorkletNode', Tap);
	vi.stubGlobal(
		'MediaRecorder',
		class extends EventTarget {
			static isTypeSupported = () => true;
			state = 'inactive';
			start() {
				this.state = 'recording';
			}
			stop() {
				this.state = 'inactive';
				this.dispatchEvent(new Event('stop'));
			}
		}
	);
	invoke.mockImplementation(async (command) => {
		if (command === 'start_audio_pair') return { id: 7, path };
		if (command === 'start_stream') return { runId: 8, command: [], localRecordingPath: null };
		if (command === 'finish_audio_pair') return copy;
	});
});

afterEach(async () => {
	await stopBroadcast();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});

it('flushes manual PCM in order and lets the MP3 finish after stop', async () => {
	await toggleManualRecording(canvas as never, undefined, bus);
	expect(canvas.captureStream).not.toHaveBeenCalled();
	expect(manualRecording.path).toBe(path);
	expect(invoke).toHaveBeenCalledWith('start_audio_pair', {
		title: 'Sunday',
		hqKbps: 192,
		lqKbps: 48
	});
	tap.port.onmessage({ data: new Float32Array([0.125, -0.25]) });
	let release!: (result: typeof copy) => void;
	invoke.mockImplementation(async (command) => {
		if (command === 'finish_audio_pair')
			return new Promise<typeof copy>((resolve) => {
				release = resolve;
			});
	});
	await toggleManualRecording(canvas as never);
	expect(manualRecording.active).toBe(false);
	expect(audioExport.pending).toBe(1);
	expect(invoke.mock.calls.map(([command]) => command)).toEqual([
		'start_audio_pair',
		'push_audio_pair',
		'push_audio_pair',
		'finish_audio_pair'
	]);
	const pushes = invoke.mock.calls.filter(([command]) => command === 'push_audio_pair');
	expect(pushes.map(([, bytes]) => Array.from(new Float32Array(bytes.buffer)))).toEqual([
		[0.125, -0.25],
		[0.5, -0.5]
	]);
	expect(pushes[0][2].headers['x-studio-run-id']).toBe('7');
	expect(invoke).toHaveBeenLastCalledWith('finish_audio_pair', { id: 7, complete: true });
	release(copy);
	await vi.waitFor(() => expect(audioExport.pending).toBe(0));
	expect(audioExport.saved).toEqual(saved);
});

it('saves a separate safety recording without changing the stream profile', async () => {
	studio.settings.recordingHqBitrateKbps = 256;
	studio.settings.recordingLqBitrateKbps = 64;
	canvas.captureStream.mockReturnValue({ getVideoTracks: () => [], addTrack: vi.fn() });
	await startBroadcast(
		canvas as never,
		{} as MediaStreamTrack,
		[{ name: 'radio', url: 'rtmp://localhost/live', audio_only: true }],
		bus
	);
	expect(broadcast.error).toBeNull();
	expect(recording.localPath).toBe(path);
	expect(invoke).toHaveBeenCalledWith('start_audio_pair', {
		title: 'Sunday',
		hqKbps: 256,
		lqKbps: 64
	});
	expect(invoke).toHaveBeenCalledWith(
		'start_stream',
		expect.objectContaining({
			config: expect.objectContaining({
				record_local: false,
				targets: [expect.objectContaining({ audio_only: true })]
			})
		})
	);
	await stopBroadcast();
	expect(recording.localPath).toBeNull();
	expect(invoke).toHaveBeenCalledWith('finish_audio_pair', { id: 7, complete: true });
	expect(tap.port.close).toHaveBeenCalledOnce();
});

it('keeps both rates from the start of a take and reports a reduced LQ rate', async () => {
	const starting = startAudioPair(bus, 'Sunday', vi.fn());
	studio.settings.recordingHqBitrateKbps = 320;
	studio.settings.recordingLqBitrateKbps = 16;
	const pair = await starting;
	expect(invoke).toHaveBeenCalledWith('start_audio_pair', {
		title: 'Sunday',
		hqKbps: 192,
		lqKbps: 48
	});
	invoke.mockImplementation(async (command) =>
		command === 'finish_audio_pair' ? { ...copy, lqKbps: 32 } : undefined
	);
	await pair.stop();
	await vi.waitFor(() => expect(audioExport.pending).toBe(0));
	expect(audioExport.saved).toEqual({ ...saved, lqKbps: 32 });
});

it('finalizes exactly once if the PCM writer fails while recording', async () => {
	await toggleManualRecording(canvas as never, undefined, bus);
	invoke.mockRejectedValueOnce(new Error('Disk full'));
	tap.port.onmessage({ data: new Float32Array(2) });
	await vi.waitFor(() => expect(tap.port.close).toHaveBeenCalledOnce());
	expect(audioExport.error).toContain('incomplete');
	expect(audioExport.saved).toBeNull();
	expect(manualRecording.active).toBe(false);
	expect(manualRecording.path).toBeNull();
	expect(invoke).toHaveBeenLastCalledWith('finish_audio_pair', { id: 7, complete: false });
	expect(invoke.mock.calls.filter(([name]) => name === 'finish_audio_pair')).toHaveLength(1);
});

it('reports HQ-only output if export fails, even if the graph already disconnected', async () => {
	const pair = await startAudioPair(bus, 'Sunday', vi.fn());
	master.disconnect.mockImplementationOnce(() => {
		throw new Error('Already disconnected');
	});
	invoke.mockResolvedValue(null);
	await Promise.all([pair.stop(), pair.stop()]);
	await vi.waitFor(() => expect(audioExport.pending).toBe(0));
	expect(audioExport.error).toContain('HQ saved');
	expect(audioExport.saved).toBeNull();
	expect(tap.port.close).toHaveBeenCalledOnce();
});

it('keeps the latest successful export visible when an earlier export fails late', async () => {
	const old = await startAudioPair(bus, 'Earlier sermon', vi.fn());
	let rejectOld!: (reason: Error) => void;
	invoke.mockImplementation(async (command, args) => {
		if (command === 'start_audio_pair') return { id: 8, path };
		if (command === 'finish_audio_pair') {
			if (args.id === 7)
				return new Promise<never>((_, reject) => {
					rejectOld = reject;
				});
			return copy;
		}
	});
	await old.stop();
	const current = await startAudioPair(bus, 'Sunday', vi.fn());
	await current.stop();
	await vi.waitFor(() => expect(audioExport.pending).toBe(1));
	expect(audioExport.saved).toEqual(saved);
	rejectOld(new Error('Old recording was incomplete'));
	await vi.waitFor(() => expect(audioExport.pending).toBe(0));
	expect(audioExport.error).toBeNull();
	expect(audioExport.saved).toEqual(saved);
});

it('clears stale LQ warnings when switching to another recording format', async () => {
	const previous = await startAudioPair(bus, 'Sunday', vi.fn());
	let release!: () => void;
	invoke.mockImplementation(async (command) => {
		if (command === 'finish_audio_pair')
			return new Promise<null>((resolve) => {
				release = () => resolve(null);
			});
	});
	await previous.stop();
	resetAudioExport();
	expect(audioExport.pending).toBe(1);
	release();
	await vi.waitFor(() => expect(audioExport.pending).toBe(0));
	expect(audioExport.saved).toBeNull();
	expect(audioExport.error).toBeNull();
});
