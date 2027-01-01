import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
	beginPublicRun,
	endSelectedSession,
	liveSession,
	refreshPublicDestinations,
	startPublicDestinations,
	type LiveSession
} from './live-session.svelte';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const { listeners } = vi.hoisted(() => ({
	listeners: new Map<string, (event: { payload: unknown }) => void>()
}));
vi.mock('@tauri-apps/api/event', () => ({
	listen: async (name: string, listener: (event: { payload: unknown }) => void) => {
		listeners.set(name, listener);
		return () => listeners.delete(name);
	}
}));
import {
	broadcast,
	goLivePublic,
	retryPublicBroadcast,
	stopHeld,
	startBroadcast,
	stopBroadcast
} from './broadcast.svelte';
import { studio } from './state.svelte';

const service: LiveSession = {
	_id: '0123456789abcdef01234567',
	slug: 'service',
	title: 'Service',
	scheduled_at: '2026-10-04T08:00:00Z',
	status: 'scheduled',
	youtube_url: 'https://www.youtube.com/watch?v=abcdefghijk'
};

let missionnaire: LiveSession['status'];
let youtube: string;
let fail: string | null;
let timeoutAfterChange: string | null;
let actions: string[];

beforeEach(() => {
	missionnaire = 'scheduled';
	youtube = 'ready';
	fail = null;
	timeoutAfterChange = null;
	actions = [];
	liveSession.publicRun = null;
	liveSession.activeId = null;
	liveSession.pairingCode = 'test';
	liveSession.selectedId = service._id;
	beginPublicRun(service);
	vi.mocked(invoke).mockImplementation(async (_, args) => {
		const { action } = JSON.parse((args as { body: string }).body);
		actions.push(action);
		if (action === fail) throw new Error('Connection dropped');
		if (action === 'session-status')
			return JSON.stringify({
				active: missionnaire === 'live',
				startedAt: service.scheduled_at,
				status: missionnaire
			});
		if (action === 'audio-status') return JSON.stringify({ reachable: true, sourceActive: true });
		if (action === 'broadcast-status') return JSON.stringify({ status: youtube });
		if (action === 'start') missionnaire = 'live';
		if (action === 'end') missionnaire = 'ended';
		if (action === 'go-live') youtube = 'live';
		if (action === 'end-live') youtube = 'complete';
		if (action === timeoutAfterChange) throw new Error('Timed out after provider applied change');
		return JSON.stringify({ status: youtube });
	});
});

it.each([
	['start', 'go-live', 'youtube'],
	['go-live', 'start', 'missionnaire']
] as const)(
	'retries %s while preserving the confirmed destination',
	async (failed, passed, healthy) => {
		fail = failed;
		await startPublicDestinations(() => true);
		expect(liveSession.publicDestinations[healthy].status).toBe('live');
		fail = null;
		await startPublicDestinations(() => true);
		expect(actions.filter((action) => action === passed)).toHaveLength(1);
		expect(actions.filter((action) => action === failed)).toHaveLength(2);
		expect(liveSession.publicDestinations.missionnaire.status).toBe('live');
		expect(liveSession.publicDestinations.youtube.status).toBe('live');
	}
);

it.each([
	['end', 'end-live', 'youtube'],
	['end-live', 'end', 'missionnaire']
] as const)('keeps the service recoverable when %s fails', async (failed, passed, healthy) => {
	await startPublicDestinations(() => true);
	fail = failed;
	await endSelectedSession();
	expect(liveSession.publicRun).toMatchObject({ id: service._id, ending: true });
	expect(liveSession.publicDestinations[healthy].status).toBe('ended');
	fail = null;
	await endSelectedSession();
	expect(actions.filter((action) => action === passed)).toHaveLength(1);
	expect(actions.filter((action) => action === failed)).toHaveLength(2);
	expect(liveSession.publicRun).toBeNull();
});

it('rechecks both destinations without changing them when recovering a service', async () => {
	missionnaire = 'live';
	youtube = 'liveStarting';
	await refreshPublicDestinations();
	expect(actions).toEqual(
		expect.arrayContaining(['session-status', 'broadcast-status', 'audio-status'])
	);
	expect(actions).toHaveLength(3);
	expect(liveSession.publicDestinations.missionnaire.status).toBe('live');
	expect(liveSession.publicDestinations.youtube.status).toBe('waiting');
});

it('never contacts YouTube when starting an operator-only test', async () => {
	liveSession.publicRun = null;
	beginPublicRun({ ...service, is_test: true });
	await startPublicDestinations(() => true);
	expect(actions).not.toContain('broadcast-status');
	expect(actions).not.toContain('go-live');
	expect(liveSession.publicDestinations.missionnaire.status).toBe('live');
});

it('accepts provider confirmation after the request times out', async () => {
	timeoutAfterChange = 'go-live';
	await startPublicDestinations(() => true);
	expect(liveSession.publicDestinations.youtube).toEqual({ status: 'live', error: null });
	timeoutAfterChange = 'end';
	await endSelectedSession();
	expect(liveSession.publicRun).toBeNull();
});

it('waits for missing audio and retries without restarting YouTube', async () => {
	const original = vi.mocked(invoke).getMockImplementation()!;
	let sourceActive = false;
	vi.mocked(invoke).mockImplementation(async (command, args) => {
		if (JSON.parse((args as { body: string }).body).action === 'audio-status') {
			return JSON.stringify({ reachable: true, sourceActive });
		}
		return original(command, args);
	});
	await startPublicDestinations(() => true);
	expect(liveSession.publicDestinations.missionnaire.status).toBe('off');
	expect(liveSession.publicDestinations.missionnaire.error).toBeTruthy();
	expect(liveSession.publicDestinations.youtube.status).toBe('live');
	expect(actions).not.toContain('start');
	sourceActive = true;
	await startPublicDestinations(() => true);
	expect(liveSession.publicDestinations.missionnaire.status).toBe('live');
	expect(actions.filter((action) => action === 'go-live')).toHaveLength(1);
	expect(actions.filter((action) => action === 'start')).toHaveLength(1);
});

it('does not reopen an ended service', async () => {
	missionnaire = 'ended';
	youtube = 'complete';
	await startPublicDestinations(() => true);
	expect(actions).not.toContain('start');
	expect(actions).not.toContain('go-live');
});

it('never changes destinations after stop invalidates the operation', async () => {
	await startPublicDestinations(() => false);
	expect(actions).not.toContain('start');
	expect(actions).not.toContain('go-live');
});

it('automatically retries a pending public start with backoff, then stops retrying on operator stop', async () => {
	class Capture extends EventTarget {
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
	vi.stubGlobal('MediaRecorder', Capture);
	const previousDestinations = studio.destinations;
	const previousRecordingMode = studio.settings.recordingMode;
	const previousSessions = liveSession.sessions;
	const original = vi.mocked(invoke).getMockImplementation()!;
	let sourceActive = false;
	liveSession.publicRun = null;
	liveSession.sessions = [service];
	studio.settings.recordingMode = 'off';
	studio.destinations = [
		{
			id: 'radio',
			name: 'Missionnaire',
			url: 'rtmp://localhost/live',
			key: 'radio',
			enabled: true,
			platform: 'missionnaire',
			managed: true,
			hold: false
		},
		{
			id: 'youtube',
			name: 'YouTube',
			url: 'rtmp://youtube/live',
			key: 'video',
			enabled: true,
			platform: 'youtube',
			managed: true,
			hold: false
		}
	];
	vi.mocked(invoke).mockImplementation(async (command, args) => {
		if (command === 'start_stream') return { runId: 1, command: [], localRecordingPath: null };
		if (command !== 'studio_live_post' && command !== 'studio_youtube_post') return undefined;
		if (JSON.parse((args as { body: string }).body).action === 'audio-status') {
			return JSON.stringify({ reachable: true, sourceActive });
		}
		return original(command, args);
	});
	try {
		const canvas = {
			captureStream: () => ({ getVideoTracks: () => [{ stop: vi.fn() }], addTrack: vi.fn() })
		};
		await startBroadcast(canvas as never, {} as MediaStreamTrack);
		expect(
			vi.mocked(invoke).mock.calls.find(([command]) => command === 'start_stream')?.[1]
		).toMatchObject({
			config: { targets: [{ audio_only: true }, { audio_only: false }] }
		});
		listeners.get('stream://target')?.({
			payload: { group: 'main', runId: 1, index: 1, state: 'live', reason: '' }
		});
		expect(broadcast.phase).toBe('live');
		await retryPublicBroadcast(Date.now() + 60_000);
		expect(actions).not.toContain('go-live');
		await goLivePublic();
		expect(broadcast.publicAutoRetry).toBe(true);
		expect(actions.filter((action) => action === 'go-live')).toHaveLength(1);
		expect(actions).not.toContain('start');
		const beforeRetry = actions.length;
		await retryPublicBroadcast(Date.now());
		expect(actions).toHaveLength(beforeRetry);
		sourceActive = true;
		await retryPublicBroadcast(Date.now() + 6_000);
		expect(actions.filter((action) => action === 'start')).toHaveLength(1);
		expect(actions.filter((action) => action === 'go-live')).toHaveLength(1);
		expect(liveSession.publicDestinations.missionnaire.status).toBe('live');
		expect(
			vi.mocked(invoke).mock.calls.filter(([command]) => command === 'start_stream')
		).toHaveLength(1);
		// The other publisher stays live throughout this outage.
		const signal = (state: string) =>
			listeners.get('stream://target')?.({
				payload: { group: 'main', runId: 1, index: 0, state, reason: '' }
			});
		signal('live');
		await vi.waitFor(() => expect(liveSession.publicBusy).toBe(false));
		signal('reconnecting');
		sourceActive = false;
		signal('live');
		expect(broadcast.phase).toBe('live');
		expect(liveSession.publicDestinations.missionnaire.status).toBe('unknown');
		await vi.waitFor(() => expect(liveSession.publicBusy).toBe(false));
		expect(liveSession.publicDestinations.missionnaire.status).toBe('waiting');
		expect(liveSession.publicDestinations.youtube.status).toBe('live');
		expect(actions.filter((action) => action === 'go-live')).toHaveLength(1);
		await stopBroadcast();
		expect(broadcast.publicAutoRetry).toBe(false);
		const stopped = actions.length;
		await retryPublicBroadcast(Date.now() + 60_000);
		expect(actions).toHaveLength(stopped);
	} finally {
		await stopBroadcast();
		studio.destinations = previousDestinations;
		studio.settings.recordingMode = previousRecordingMode;
		liveSession.sessions = previousSessions;
		vi.unstubAllGlobals();
	}
});

it('reconfirms a recovered provider even if an older read is still in flight', async () => {
	missionnaire = 'live';
	youtube = 'live';
	await refreshPublicDestinations();
	const destinations = liveSession.publicDestinations;
	expect(destinations.youtube.status).toBe('live');
	let release!: (status: string) => void;
	const stale = new Promise<string>((resolve) => (release = resolve));
	vi.mocked(invoke).mockImplementationOnce(() => stale);
	const reading = refreshPublicDestinations('youtube');
	void refreshPublicDestinations('youtube');
	expect(destinations.youtube.status).toBe('unknown');
	youtube = 'liveStarting';
	release(JSON.stringify({ status: 'live' }));
	await reading;
	await vi.waitFor(() => expect(liveSession.publicBusy).toBe(false));
	expect(destinations.youtube.status).toBe('waiting');
	expect(destinations.missionnaire.status).toBe('live');
	expect(actions.filter((action) => action === 'session-status')).toHaveLength(1);
	expect(actions.filter((action) => action === 'broadcast-status')).toHaveLength(2);
});

it('reattaches a failed held group after public confirmation and honors Stop Held', async () => {
	class Capture extends EventTarget {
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
	vi.stubGlobal('MediaRecorder', Capture);
	const previous = studio.destinations;
	const previousSessions = liveSession.sessions;
	const previousMode = studio.settings.recordingMode;
	const original = vi.mocked(invoke).getMockImplementation()!;
	liveSession.publicRun = null;
	liveSession.sessions = [{ ...service, youtube_url: undefined }];
	studio.settings.recordingMode = 'off';
	studio.destinations = [
		{
			id: 'held',
			name: 'Held',
			url: 'rtmp://localhost/live',
			key: 'test',
			enabled: true,
			hold: true
		}
	];
	let attempts = 0;
	vi.mocked(invoke).mockImplementation(async (command, args) => {
		if (command === 'start_stream') {
			if ((args as { group: string }).group === 'held' && ++attempts === 1) throw new Error('Busy');
			return { runId: attempts + 1, command: [], localRecordingPath: null };
		}
		if (command === 'studio_live_post' || command === 'studio_youtube_post')
			return original(command, args);
	});
	try {
		const canvas = { captureStream: () => ({ getVideoTracks: () => [] }) };
		await startBroadcast(canvas as never, undefined, [
			{ name: 'Main', url: 'rtmp://localhost/live', missionnaire: true }
		]);
		listeners.get('stream://target')?.({
			payload: { group: 'main', runId: 1, index: 0, state: 'live' }
		});
		await goLivePublic();
		expect(broadcast.targets[1]).toMatchObject({ group: 'held', state: 'failed' });
		await retryPublicBroadcast(Date.now() + 6000);
		expect(attempts).toBe(2);
		expect(broadcast.heldLive).toBe(true);
		expect(actions.filter((action) => action === 'start')).toHaveLength(1);
		await stopHeld();
		await retryPublicBroadcast(Date.now() + 60000);
		expect(attempts).toBe(2);
	} finally {
		await stopBroadcast();
		studio.destinations = previous;
		studio.settings.recordingMode = previousMode;
		liveSession.sessions = previousSessions;
		vi.unstubAllGlobals();
	}
});
