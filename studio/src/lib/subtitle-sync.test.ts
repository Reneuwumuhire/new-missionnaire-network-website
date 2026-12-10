import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
	liveSession,
	loadScheduledSubtitles,
	syncLiveLyrics,
	retryLiveSubtitles,
	hideLiveLyrics,
	type LiveSession
} from './live-session.svelte';
import { anchorAt, clearSync, lyrics, loadSrt } from './lyrics.svelte';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const srt = '1\n00:00:00,000 --> 00:00:10,000\nHello';
let session: LiveSession;
let sequence = 0;
let actions: Record<string, unknown>[];
let failure: string | null;

beforeEach(() => {
	const id = 'session-' + ++sequence;
	session = {
		_id: id,
		slug: id,
		title: id,
		status: 'scheduled',
		scheduled_at: '2026-12-10',
		subtitle_srt_url: 'https://bucket.s3.amazonaws.com/subtitles/' + id + '.srt',
		subtitle_srt_s3_key: 'subtitles/' + id + '.srt',
		subtitle_filename: 'sermon.srt'
	};
	actions = [];
	failure = null;
	liveSession.pairingCode = 'test';
	liveSession.selectedId = id;
	liveSession.activeId = null;
	liveSession.publicRun = null;
	liveSession.sessions = [session];
	liveSession.subtitleStatus = 'idle';
	loadSrt('', '');
	clearSync();
	lyrics.onAir = true;
	vi.mocked(invoke).mockImplementation(async (_, args) => {
		const body = JSON.parse((args as { body: string }).body);
		actions.push(body);
		if (body.action === failure) throw new Error('network unavailable');
		if (body.action === 'load-subtitles')
			return JSON.stringify({
				text: srt,
				url: session.subtitle_srt_url,
				key: session.subtitle_srt_s3_key,
				filename: session.subtitle_filename
			});
		return JSON.stringify({ ok: true });
	});
});

it('reuses scheduled SRT and publishes timing established before the public gate opens', async () => {
	expect(await loadScheduledSubtitles(session._id)).toBe(true);
	expect(lyrics.cues).toHaveLength(1);
	anchorAt(2500);
	expect(await syncLiveLyrics()).toBe(false);
	liveSession.activeId = session._id;
	expect(await syncLiveLyrics()).toBe(true);
	expect(actions.map(({ action }) => action)).toEqual(['load-subtitles', 'sync-subtitles']);
	expect(actions[1]).toMatchObject({
		sessionId: session._id,
		subtitleKey: session.subtitle_srt_s3_key,
		paused: false
	});
	expect(Number(actions[1].positionMs)).toBeGreaterThanOrEqual(2500);
	expect(liveSession.subtitleStatus).toBe('synced');
});

it('retries a failed website sync at the current cue, without stopping local subtitles', async () => {
	await loadScheduledSubtitles(session._id);
	liveSession.activeId = session._id;
	anchorAt(1000);
	failure = 'sync-subtitles';
	expect(await syncLiveLyrics()).toBe(false);
	expect(lyrics.onAir).toBe(true);
	expect(liveSession.subtitleStatus).toBe('error');
	anchorAt(9000);
	failure = null;
	expect(await retryLiveSubtitles()).toBe(true);
	expect(actions.at(-1)).toMatchObject({ action: 'sync-subtitles' });
	expect(Number(actions.at(-1)?.positionMs)).toBeGreaterThanOrEqual(9000);
	expect(liveSession.subtitleStatus).toBe('synced');
});

it('serializes attach and start, and also hides and restores website captions from Studio', async () => {
	await loadScheduledSubtitles(session._id);
	liveSession.activeId = session._id;
	const previous = vi.mocked(invoke).getMockImplementation()!;
	let finishAttach!: () => void;
	vi.mocked(invoke).mockImplementation(async (cmd, args) => {
		const body = JSON.parse((args as { body: string }).body);
		if (body.action === 'attach-subtitles') {
			actions.push(body);
			await new Promise<void>((resolve) => {
				finishAttach = resolve;
			});
			return JSON.stringify({ ok: true });
		}
		return previous(cmd, args);
	});
	const attaching = syncLiveLyrics();
	await vi.waitFor(() => expect(finishAttach).toBeTypeOf('function'));
	anchorAt(3000);
	const starting = syncLiveLyrics();
	expect(actions.map(({ action }) => action)).toEqual(['load-subtitles', 'attach-subtitles']);
	finishAttach();
	await Promise.all([attaching, starting]);
	expect(actions.at(-1)?.action).toBe('sync-subtitles');
	lyrics.onAir = false;
	await hideLiveLyrics();
	expect(actions.at(-1)?.action).toBe('hide-subtitles');
	lyrics.onAir = true;
	await syncLiveLyrics();
	expect(actions.at(-1)?.action).toBe('sync-subtitles');
	expect(liveSession.subtitleStatus).toBe('synced');
});

it('does not publish or retry once the public run is ending', async () => {
	await loadScheduledSubtitles(session._id);
	liveSession.activeId = session._id;
	anchorAt(0);
	failure = 'sync-subtitles';
	await syncLiveLyrics();
	liveSession.publicRun = {
		id: session._id,
		title: session.title,
		youtube: false,
		isTest: false,
		ending: true
	};
	failure = null;
	const count = actions.length;
	await retryLiveSubtitles();
	expect(actions).toHaveLength(count);
});

it('keeps an intentionally selected local SRT when automatically loading scheduled subtitles', async () => {
	const different = srt.replace('Hello', 'Different translation');
	loadSrt(different, 'different.srt');
	anchorAt(1000);
	const previousAnchor = lyrics.anchorEpochMs;
	expect(await loadScheduledSubtitles(session._id, false)).toBe(false);
	expect(lyrics.srtText).toBe(different);
	expect(lyrics.anchorEpochMs).toBe(previousAnchor);
	expect(await loadScheduledSubtitles(session._id)).toBe(true);
	expect(lyrics.srtText).toBe(srt);
});

it('retries a failed hide without reopening subtitles locally', async () => {
	await loadScheduledSubtitles(session._id);
	liveSession.activeId = session._id;
	anchorAt(1000);
	await syncLiveLyrics();
	lyrics.onAir = false;
	failure = 'hide-subtitles';
	await hideLiveLyrics();
	expect(liveSession.subtitleStatus).toBe('error');
	failure = null;
	await retryLiveSubtitles();
	expect(actions.at(-1)?.action).toBe('hide-subtitles');
	expect(lyrics.onAir).toBe(false);
	expect(liveSession.subtitleStatus).toBe('attached');
});
