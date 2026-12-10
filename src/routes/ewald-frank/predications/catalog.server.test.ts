import { beforeEach, expect, it, vi } from 'vitest';
import { load } from './+page.server';
import { loadEwaldCatalog } from './catalog.server';
import { GET } from './more/+server';

const { getCollection, queryTranscriptions } = vi.hoisted(() => ({
	getCollection: vi.fn(),
	queryTranscriptions: vi.fn()
}));

vi.mock('../../../db/collections', () => ({ getCollection }));
vi.mock('$lib/server/transcriptions', () => ({ queryTranscriptions }));

beforeEach(() => vi.resetAllMocks());

it('searches both lists while keeping their Ewald Frank filters', async () => {
	getCollection.mockResolvedValue([]);
	queryTranscriptions.mockResolvedValue({ documents: [], total: 0 });

	await expect(
		load({
			url: new URL('https://example.com/ewald-frank/predications?search=%20Krefeld%20')
		} as Parameters<typeof load>[0])
	).resolves.toMatchObject({ search: 'Krefeld' });
	expect(getCollection).toHaveBeenCalledWith('videos', 0, 9, 'Ewald Frank', [
		'Ewald Frank',
		'Krefeld'
	]);
	expect(queryTranscriptions).toHaveBeenCalledWith({
		page: 1,
		limit: 8,
		search: 'Ewald Frank',
		filenameOrText: 'Krefeld'
	});
});

it('loads the next video batch and uses one extra result to detect another batch', async () => {
	getCollection.mockResolvedValue(
		Array.from({ length: 9 }, (_, i) => ({
			id: `video-${i + 9}`,
			title: `Video ${i + 9}`,
			thumbnail: '/hqdefault.jpg'
		}))
	);

	const { rows, nextPage } = await loadEwaldCatalog('videos', 2);
	expect(getCollection).toHaveBeenCalledWith('videos', 8, 9, 'Ewald Frank', 'Ewald Frank');
	expect(rows).toHaveLength(8);
	expect(rows[0]).toEqual({ id: 'video-9', title: 'Video 9', thumbnail: '/mqdefault.jpg' });
	expect(nextPage).toBe(3);
	expect(queryTranscriptions).not.toHaveBeenCalled();
});

it('keeps the transcript search when loading more and stops at the last match', async () => {
	const id = '1234567890abcdef12345678';
	const filenameOnlyId = '1234567890abcdef12345679';
	const snippet = { before: 'À ', match: 'Krefeld', after: ', où nous étions réunis…' };
	queryTranscriptions.mockResolvedValue({
		documents: [
			{ _id: id, filename: 'UN SERMON.pdf', snippet },
			{ _id: filenameOnlyId, filename: 'Krefeld.pdf' }
		],
		total: 10
	});

	const response = await GET({
		url: new URL(
			'https://example.com/ewald-frank/predications/more?kind=transcripts&page=2&search=Krefeld'
		)
	} as Parameters<typeof GET>[0]);
	const result = await response.json();
	expect(result).toMatchObject({
		rows: [
			{
				id,
				title: 'Un Sermon',
				snippet,
				passageHref: `/lecture/transcriptions/${id}?q=Krefeld&catalog=ewald-frank`
			},
			{ id: filenameOnlyId }
		],
		nextPage: null
	});
	expect(result.rows[1]).not.toHaveProperty('passageHref');
	expect(queryTranscriptions).toHaveBeenCalledWith({
		page: 2,
		limit: 8,
		search: 'Ewald Frank',
		filenameOrText: 'Krefeld'
	});
	expect(getCollection).not.toHaveBeenCalled();
});

it.each(['kind=videos&page=-1', 'kind=videos&page=2.5', 'kind=other&page=2'])(
	'rejects invalid catalog pagination %s before querying',
	async (query) => {
		await expect(
			GET({
				url: new URL(`https://example.com/ewald-frank/predications/more?${query}`)
			} as Parameters<typeof GET>[0])
		).rejects.toMatchObject({ status: 400 });
		expect(getCollection).not.toHaveBeenCalled();
		expect(queryTranscriptions).not.toHaveBeenCalled();
	}
);
