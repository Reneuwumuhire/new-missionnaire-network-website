import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	createIndex: vi.fn(async () => 'transcriptions_list_desc'),
	aggregate: vi.fn(() => ({ toArray: async (): Promise<unknown[]> => [] })),
	find: vi.fn(() => ({ toArray: async () => [] }))
}));

vi.mock('../../db/mongo', () => ({
	getDb: async () => ({ collection: () => mocks })
}));

import { queryTranscriptions } from './transcriptions';
import { indexedParts } from './librarySearch';

it('groups stored PDF keys before counting and paging without projecting full text', async () => {
	await queryTranscriptions({ page: 2, limit: 100 });

	expect(mocks.aggregate).toHaveBeenCalledWith(
		expect.arrayContaining([
			{ $project: expect.not.objectContaining({ library_search: expect.anything() }) },
			{ $group: expect.objectContaining({ document: { $first: '$$ROOT' } }) },
			{
				$facet: {
					documents: expect.arrayContaining([{ $skip: 100 }, { $limit: 100 }]),
					count: [{ $count: 'total' }]
				}
			}
		]),
		{ collation: { locale: 'fr', numericOrdering: true } }
	);
});

it('requires each literal search term in the transcript filename', async () => {
	await queryTranscriptions({ search: ['Ewald Frank', 'A.B'] });

	expect(mocks.aggregate).toHaveBeenLastCalledWith(
		expect.arrayContaining([
			{
				$match: {
					$and: [
						{ filename: { $regex: 'Ewald Frank', $options: 'i' } },
						{ filename: { $regex: 'A\\.B', $options: 'i' } }
					]
				}
			}
		]),
		expect.anything()
	);
});

it('matches the filename or a current PDF passage and returns only the excerpt', async () => {
	const passage = `${'Introduction. '.repeat(50)} Jésus-Christ est le même. ${'Suite. '.repeat(50)}`;
	mocks.aggregate.mockReturnValueOnce({
		toArray: async () => [
			{
				documents: [
					{ _id: 'body-match', filename: 'Un sermon.pdf', matchingPassageText: passage },
					{ _id: 'filename-match', filename: 'Jésus Christ.pdf' }
				],
				count: [{ total: 2 }]
			}
		]
	});

	const result = await queryTranscriptions({
		search: 'Ewald Frank',
		filenameOrText: 'Jesus Christ'
	});

	expect(mocks.aggregate).toHaveBeenLastCalledWith(
		expect.arrayContaining([
			{ $match: { $and: [{ filename: { $regex: 'Ewald Frank', $options: 'i' } }] } },
			{
				$set: {
					matchingPassageText: {
						$cond: [
							expect.anything(),
							null,
							{
								$first: {
									$map: {
										input: indexedParts(['$url'], { q: 'Jesus Christ', match: 'phrase' }),
										in: '$$this.text'
									}
								}
							}
						]
					}
				}
			},
			{
				$match: {
					$or: [
						{ filename: { $regex: 'Jesus Christ', $options: 'i' } },
						{ matchingPassageText: { $type: 'string' } }
					]
				}
			}
		]),
		expect.anything()
	);
	const [bodyMatch, filenameMatch] = result.documents;
	expect(bodyMatch.snippet).toMatchObject({ match: 'Jésus-Christ' });
	expect(bodyMatch.snippet?.before.startsWith('…')).toBe(true);
	expect(bodyMatch.snippet?.after.endsWith('…')).toBe(true);
	expect(bodyMatch).not.toHaveProperty('matchingPassageText');
	expect(filenameMatch).not.toHaveProperty('snippet');
});
