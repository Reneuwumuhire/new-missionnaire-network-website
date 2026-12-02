import { expect, it, vi } from 'vitest';
import { load } from './+page.server';

vi.mock('$lib/server/scheduled-lives', () => ({
	getWatchState: async () => ({
		live: {
			slug: 'retransmission',
			title: 'Retransmission',
			description: 'Depuis Krefeld.',
			scheduled_at: '2026-12-02T18:30:00.000Z',
			thumbnail_url: 'https://missionnaire-bucket.s3.af-south-1.amazonaws.com/live.png',
			is_test: false
		},
		phase: 'scheduled',
		isLive: false,
		replayPath: null
	})
}));

it('labels the shared start time in Kigali and requests a large play icon', async () => {
	const page = await load({
		params: { slug: 'retransmission' },
		url: new URL('https://missionnaire.net/live/retransmission'),
		setHeaders: vi.fn()
	} as unknown as Parameters<typeof load>[0]);

	expect(page?.meta.description).toContain('mercredi 2 décembre 2026 à 20:30 (heure de Kigali)');
	expect(page?.watch.scheduledAt).toBe('2026-12-02T18:30:00.000Z');
	expect(new URL(page?.meta.image ?? '').searchParams.get('play')).toBe('large');
});
