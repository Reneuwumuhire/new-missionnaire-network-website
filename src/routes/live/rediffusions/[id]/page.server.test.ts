import { expect, it, vi } from 'vitest';
import { getPublishedById } from '$lib/server/recordings';
import { getScheduledLiveByRecordingId } from '../../../../db/collections';
import { load } from './+page.server';

vi.mock('$lib/server/recordings', () => ({
	getPublishedById: vi.fn(),
	getTranscriptForRecording: vi.fn()
}));
vi.mock('../../../../db/collections', () => ({
	getScheduledLiveByRecordingId: vi.fn()
}));

it('uses the saved replay timing with the inherited subtitle file', async () => {
	const startedAt = '2026-10-11T08:04:13.568Z';
	vi.mocked(getPublishedById).mockResolvedValue({
		id: 'replay',
		started_at: startedAt,
		subtitle_srt_s3_key: null,
		subtitle_offset_into_recording_ms: -500
	} as Awaited<ReturnType<typeof getPublishedById>>);
	vi.mocked(getScheduledLiveByRecordingId).mockResolvedValue({
		subtitle_srt_s3_key: 'subtitles/live.srt',
		subtitle_anchor_epoch_ms: Date.parse(startedAt) + 1000
	} as Awaited<ReturnType<typeof getScheduledLiveByRecordingId>>);

	await expect(
		load({
			params: { id: 'replay' },
			url: new URL('https://missionnaire.net/live/rediffusions/replay')
		} as Parameters<typeof load>[0])
	).resolves.toMatchObject({
		subtitles: {
			url: '/api/subtitles/file?key=subtitles%2Flive.srt',
			offsetIntoRecordingMs: -500
		}
	});
});
