import { beforeEach, expect, it, vi } from 'vitest';
import { getDb } from '../../../../db/mongo';
import { load } from './+page.server';

vi.mock('../../../../db/mongo', () => ({ getDb: vi.fn() }));

const id = '6951b3fbb0b75a82ff162d9d';
const slug = `nageze-ku-mwami-yesu-${id}`;
const path = `/musique/cantiques/${slug}`;
const song = {
	title: 'Nageze ku Mwami Yesu',
	book: 'Agakiza',
	number: 66,
	s3_url: 'https://assets.test/hymn.mp3'
};
const findOne = vi.fn();
const fetch = vi.fn();

function loadHymn(segment: string) {
	return load({ params: { id: segment }, fetch } as unknown as Parameters<typeof load>[0]);
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.mocked(getDb).mockResolvedValue({
		collection: () => ({ findOne })
	} as unknown as Awaited<ReturnType<typeof getDb>>);
	findOne.mockResolvedValue(song);
});

it.each([id, id.toUpperCase(), `old-title-${id}`])(
	'redirects %s to the current title URL',
	async (segment) => {
		await expect(loadHymn(segment)).rejects.toMatchObject({ status: 301, location: path });
		expect(findOne.mock.calls[0][0]._id.toHexString()).toBe(id);
		expect(fetch).not.toHaveBeenCalled();
	}
);

it('uses the opening verse for the search snippet and returns the canonical song URL', async () => {
	fetch.mockResolvedValue(
		Response.json({
			data: {
				lines: [
					{ text: 'Refrain', kind: 'heading' },
					{ text: 'Texte du refrain', role: 'refrain' },
					{ text: 'Première ligne.', verse_number: 1 },
					{ text: '{Deuxième ligne.} x2', verse_number: 1 },
					{ text: 'Deuxième couplet.', verse_number: 2 }
				]
			}
		})
	);
	const page = await loadHymn(slug);
	expect(page).toMatchObject({
		title: song.title,
		reference: 'Agakiza · n° 66',
		meta: {
			title: 'Nageze ku Mwami Yesu – Paroles et audio · Agakiza · n° 66 | Missionnaire Network',
			description: 'Première ligne. Deuxième ligne.',
			url: `https://missionnaire.net${path}`
		}
	});
	expect(fetch).toHaveBeenCalledWith(`/api/music-audio/${id}/lyrics`);
});

it('keeps an audio description when published lyrics are unavailable', async () => {
	fetch.mockResolvedValue(new Response(null, { status: 404 }));
	await expect(loadHymn(slug)).resolves.toMatchObject({
		lyrics: [],
		meta: {
			description: 'Écoutez le cantique « Nageze ku Mwami Yesu » (Agakiza · n° 66).'
		}
	});
});

it('returns 404 for an unknown recording and rejects a malformed ID before querying', async () => {
	findOne.mockResolvedValue(null);
	await expect(loadHymn('no-id')).rejects.toMatchObject({ status: 404 });
	expect(getDb).not.toHaveBeenCalled();
	await expect(loadHymn(slug)).rejects.toMatchObject({ status: 404 });
});
