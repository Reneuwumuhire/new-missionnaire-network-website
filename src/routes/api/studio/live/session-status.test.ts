import { beforeEach, expect, it, vi } from 'vitest';
import { POST } from './+server';

const { getGate, updateGate, getSession, setSessionStatus, updateSubtitles, upstreamFetch } =
	vi.hoisted(() => ({
		getGate: vi.fn(),
		updateGate: vi.fn(),
		getSession: vi.fn(),
		setSessionStatus: vi.fn(),
		updateSubtitles: vi.fn(),
		upstreamFetch: vi.fn()
	}));

vi.mock('../../../../db/collections', () => ({
	getStudioAuthorization: async () => ({ email: 'operator@example.com', name: 'Operator' }),
	getBroadcastAdminState: getGate,
	setBroadcastAdminState: updateGate,
	getScheduledLiveById: getSession,
	setStudioScheduledLiveStatus: setSessionStatus,
	updateStudioLiveSubtitles: updateSubtitles
}));
vi.mock('$lib/server/s3', () => ({}));

const sessionId = '0123456789abcdef01234567';
const startedAt = '2026-10-04T08:00:00Z';

function request(action: string, fields: Record<string, unknown> = {}) {
	const url = new URL('https://missionnaire.example/api/studio/live');
	return POST({
		url,
		fetch: upstreamFetch,
		request: new Request(url, {
			method: 'POST',
			headers: { authorization: 'Bearer 857c4709-a049-43a9-9fe2-b83c5fce22d3' },
			body: JSON.stringify({ action, sessionId, ...fields })
		})
	} as unknown as Parameters<typeof POST>[0]);
}

beforeEach(() => {
	vi.clearAllMocks();
	getSession.mockResolvedValue({ _id: sessionId, slug: 'sunday', status: 'live' });
	getGate.mockResolvedValue({ is_live: true, scheduled_live_id: sessionId, started_at: startedAt });
	updateGate.mockResolvedValue(true);
	setSessionStatus.mockResolvedValue(true);
	updateSubtitles.mockResolvedValue(true);
});

it('verifies or resumes a start without reopening a confirmed gate', async () => {
	expect(await (await request('session-status')).json()).toEqual({
		active: true,
		startedAt,
		status: 'live'
	});
	expect(await (await request('start')).json()).toMatchObject({ startedAt });
	expect(updateGate).not.toHaveBeenCalled();
	expect(setSessionStatus).not.toHaveBeenCalled();
});

it('retries a partial end without closing a different broadcast', async () => {
	getGate.mockResolvedValue({ is_live: true, scheduled_live_id: 'different-service' });
	await request('end');
	expect(updateGate).not.toHaveBeenCalled();
	expect(setSessionStatus).toHaveBeenCalledWith(sessionId, 'ended', expect.any(String));
});

it('cannot report the status of another operator’s private test', async () => {
	getSession.mockResolvedValue({ _id: sessionId, is_test: true, created_by: 'other@example.com' });
	await expect(request('session-status')).rejects.toMatchObject({ status: 404 });
	expect(getGate).not.toHaveBeenCalled();
});

const subtitleKey = 'subtitles/sermon.srt';
const subtitleUrl = 'https://bucket.s3.amazonaws.com/subtitles/sermon.srt';
const subtitle = {
	subtitle_srt_s3_key: subtitleKey,
	subtitle_srt_url: subtitleUrl,
	subtitle_filename: 'sermon.srt'
};

it('returns the existing scheduled SRT for Studio without presigning a new upload', async () => {
	getSession.mockResolvedValue({ _id: sessionId, status: 'scheduled', ...subtitle });
	upstreamFetch.mockResolvedValue(new Response('1\n00:00:00,000 --> 00:00:02,000\nHello'));
	const result = await (await request('load-subtitles')).json();
	expect(result).toEqual({
		text: '1\n00:00:00,000 --> 00:00:02,000\nHello',
		url: subtitleUrl,
		key: subtitleKey,
		filename: 'sermon.srt'
	});
	expect(upstreamFetch).toHaveBeenCalledWith(subtitleUrl, { redirect: 'error' });
	expect(updateGate).not.toHaveBeenCalled();
});

it('does not expose another operator’s private test subtitle', async () => {
	getSession.mockResolvedValue({
		_id: sessionId,
		is_test: true,
		created_by: 'other@example.com',
		...subtitle
	});
	await expect(request('load-subtitles')).rejects.toMatchObject({ status: 404 });
	expect(upstreamFetch).not.toHaveBeenCalled();
});

it('does not fetch a scheduled subtitle at an unexpected origin', async () => {
	getSession.mockResolvedValue({
		_id: sessionId,
		...subtitle,
		subtitle_srt_url: 'https://evil.example/subtitles/sermon.srt'
	});
	await expect(request('load-subtitles')).rejects.toMatchObject({ status: 404 });
	expect(upstreamFetch).not.toHaveBeenCalled();
});

it('does not reset the live subtitle anchor when Studio reattaches the same scheduled file', async () => {
	getGate.mockResolvedValue({
		is_live: true,
		scheduled_live_id: sessionId,
		started_at: startedAt,
		...subtitle,
		subtitle_anchor_epoch_ms: 1234
	});
	expect(await (await request('attach-subtitles', { subtitleKey, subtitleUrl })).json()).toEqual({
		ok: true
	});
	expect(updateGate).not.toHaveBeenCalled();
	expect(updateSubtitles).not.toHaveBeenCalled();
});

it('publishes the selected SRT and its timing in one operation without Admin', async () => {
	getGate.mockResolvedValue({
		is_live: true,
		scheduled_live_id: sessionId,
		started_at: startedAt,
		...subtitle,
		subtitle_timeline: []
	});
	const now = Date.now();
	const response = await request('sync-subtitles', {
		subtitleKey,
		subtitleUrl,
		positionMs: 2500,
		atEpochMs: now
	});
	expect(await response.json()).toMatchObject({ ok: true, anchorEpochMs: now - 2500 });
	expect(updateGate).toHaveBeenCalledWith(
		expect.objectContaining({
			subtitle_srt_s3_key: subtitleKey,
			subtitle_anchor_epoch_ms: now - 2500,
			subtitle_timeline: [expect.objectContaining({ fromEpochMs: now, anchorEpochMs: now - 2500 })]
		}),
		{ is_live: true, scheduled_live_id: sessionId, started_at: startedAt }
	);
});

it('does not falsely confirm subtitle sync when the live gate changed', async () => {
	getGate.mockResolvedValue({
		is_live: true,
		scheduled_live_id: sessionId,
		started_at: startedAt,
		...subtitle,
		subtitle_timeline: []
	});
	updateGate.mockResolvedValue(false);
	await expect(
		request('sync-subtitles', { subtitleKey, subtitleUrl, positionMs: 0 })
	).rejects.toMatchObject({ status: 409 });
});

it.each(['https://www.youtube.com/watch?v=pLtnter_FTk', null])(
	'replaces the previous recording link on Studio start with %s',
	async (youtube_url) => {
		getGate.mockResolvedValue({ is_live: false, youtube_url: 'https://youtu.be/TZg1SuwSFyg' });
		getSession.mockResolvedValue({ _id: sessionId, slug: 'new', status: 'scheduled', youtube_url });
		await request('start');
		expect(updateGate).toHaveBeenCalledWith(
			expect.objectContaining({ youtube_url, scheduled_live_id: sessionId }),
			{ is_live: false }
		);
	}
);
