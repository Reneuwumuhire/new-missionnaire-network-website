import { z } from 'zod';
import {
	literalSearch,
	literalSearchTerms,
	objectIdString,
	pageLimit,
	pageNumber,
	searchText
} from '$lib/server/mongo-input';
import { ewaldTranscriptPattern } from '$lib/utils/ewaldTranscript';
import { searchSnippet } from '$lib/utils/librarySearch';
import { ObjectId, type Db, type Filter } from 'mongodb';
import { getDb } from '../../db/mongo';
import { getReplayIdsForTranscripts } from './recordings';
import { currentIndexedAssets, indexedParts, transcriptRecordingLookup } from './librarySearch';
import type { PDF } from '../../core/model/pdf';

export type SerializedTranscription = Omit<PDF, '_id' | 'videoId'> & {
	_id: string;
	videoId?: string;
	videoDisplayId?: string;
	replayId?: string;
	snippet?: ReturnType<typeof searchSnippet>;
};

const YEARS_TTL_MS = 5 * 60_000;
let yearsCache: { value: number[]; expires: number } | null = null;
let listIndexEnsured: Promise<string> | null = null;

// Prefer the transcript linked to a recording when several documents share a PDF.
const uniqueTranscripts = [
	{ $set: { hasRecording: { $ne: [{ $ifNull: ['$recordingId', null] }, null] } } },
	{ $sort: { hasRecording: -1, publishedOn: -1, _id: -1 } },
	{
		$group: {
			_id: {
				$cond: [
					{ $gt: [{ $strLenCP: { $ifNull: ['$s3Key', ''] } }, 0] },
					{ key: '$s3Key', exact: { $toHashedIndexKey: '$s3Key' } },
					'$_id'
				]
			},
			document: { $first: '$$ROOT' }
		}
	},
	{ $replaceWith: '$document' }
];

const unavailableTranscriptText = {
	$or: [
		{ $eq: [{ $ifNull: ['$published', true] }, false] },
		{ $in: [{ $ifNull: ['$status', ''] }, ['draft', 'scheduled', 'archived', 'private']] },
		{
			$and: [
				{ $ne: [{ $ifNull: ['$recordingId', null] }, null] },
				{ $eq: [{ $size: '$owner' }, 0] }
			]
		}
	]
};

const isEwaldFilename = {
	$regexMatch: { input: '$filename', regex: ewaldTranscriptPattern, options: 'i' }
};

const ewaldPdfText = {
	$cond: [
		{
			$and: [isEwaldFilename, { $not: [unavailableTranscriptText] }]
		},
		{
			$filter: {
				input: currentIndexedAssets(['$url']),
				as: 'asset',
				cond: { $gt: [{ $size: { $ifNull: ['$$asset.parts', []] } }, 0] }
			}
		},
		[]
	]
};

export async function getEwaldTranscriptPages(db: Db, id: ObjectId) {
	const [transcript] = await db
		.collection('pdfs')
		.aggregate<{ pages: string[] }>([
			{ $match: { _id: id, filename: { $type: 'string' } } },
			...transcriptRecordingLookup,
			{
				$project: {
					pages: {
						$let: {
							vars: { asset: { $first: ewaldPdfText } },
							in: {
								$map: {
									input: { $slice: [{ $ifNull: ['$$asset.parts', []] }, 3] },
									in: { $substrCP: [{ $ifNull: ['$$this.text', ''] }, 0, 4200] }
								}
							}
						}
					}
				}
			}
		])
		.toArray();
	return transcript?.pages ?? [];
}

function asMongoDate(input: string) {
	return { $convert: { input, to: 'date', onError: null, onNull: null } };
}

// The detail pages gained visible sermon metadata and excerpts in this release.
const ewaldTranscriptPageRevision = new Date('2026-12-10T00:00:00Z');

export async function getTranscriptionSitemapEntries(db: Db) {
	return db
		.collection('pdfs')
		.aggregate<{ _id: ObjectId; lastmod: Date }>(
			[
				{
					$match: {
						_id: { $type: 'objectId' },
						filename: { $type: 'string' },
						url: { $type: 'string', $ne: '' }
					}
				},
				...uniqueTranscripts,
				...transcriptRecordingLookup,
				{
					$project: {
						_id: 1,
						lastmod: {
							$max: [
								{
									$ifNull: [
										{
											$max: [
												asMongoDate('$updatedAt'),
												asMongoDate('$updated_at'),
												asMongoDate('$uploadDate'),
												asMongoDate('$publishedOn'),
												{
													$max: {
														$map: { input: ewaldPdfText, in: asMongoDate('$$this.indexed_at') }
													}
												}
											]
										},
										{ $toDate: '$_id' }
									]
								},
								{ $cond: [isEwaldFilename, ewaldTranscriptPageRevision, null] }
							]
						}
					}
				}
			],
			{ collation: { locale: 'fr', numericOrdering: true } }
		)
		.toArray();
}

function ensureListIndex(db: Db) {
	listIndexEnsured ??= db
		.collection('pdfs')
		.createIndex(
			{ publishedOn: -1, filename: -1, _id: -1 },
			{
				name: 'transcriptions_list_desc',
				collation: { locale: 'fr', numericOrdering: true }
			}
		)
		.catch((error) => {
			listIndexEnsured = null;
			throw error;
		});
	return listIndexEnsured;
}

export async function getTranscriptionYears(): Promise<number[]> {
	if (yearsCache && yearsCache.expires > Date.now()) return yearsCache.value;
	const db = await getDb();
	const collection = db.collection<PDF>('pdfs');
	const dates = await collection.distinct('publishedOn');
	const years = [
		...new Set(
			(dates as Array<Date | string>)
				.map((d) => {
					const date = d instanceof Date ? d : new Date(d);
					return Number.isNaN(date.getTime()) ? null : date.getFullYear();
				})
				.filter((y): y is number => y !== null)
		)
	].sort((a, b) => b - a);
	yearsCache = { value: years, expires: Date.now() + YEARS_TTL_MS };
	return years;
}

export async function queryTranscriptions(options: {
	page?: number;
	limit?: number;
	sort?: 'asc' | 'desc';
	year?: string | null;
	search?: string | string[] | null;
	filenameOrText?: string;
}): Promise<{ documents: SerializedTranscription[]; total: number }> {
	const { page, limit, sort, year, search, filenameOrText } = z
		.object({
			page: pageNumber.default(1),
			limit: pageLimit.default(12),
			sort: z.enum(['asc', 'desc']).default('desc'),
			year: z
				.string()
				.regex(/^\d{4}$/)
				.nullish(),
			search: literalSearchTerms.nullish(),
			filenameOrText: searchText.optional()
		})
		.parse(options);

	const db = await getDb();
	await ensureListIndex(db);
	const collection = db.collection<PDF>('pdfs');

	const query: Filter<PDF> = {};
	if (search?.length) {
		query.$and = search.map((pattern) => ({ filename: { $regex: pattern, $options: 'i' } }));
	}
	if (year) {
		const y = Number.parseInt(year);
		query['publishedOn'] = {
			$gte: new Date(y, 0, 1),
			$lt: new Date(y + 1, 0, 1)
		};
	}

	const skip = (page - 1) * limit;

	const direction = sort === 'desc' ? -1 : 1;
	const order = { publishedOn: direction, filename: direction, _id: direction };
	const passageSearch = filenameOrText
		? [
				...transcriptRecordingLookup,
				{
					$set: {
						matchingPassageText: {
							$cond: [
								unavailableTranscriptText,
								null,
								{
									$first: {
										$map: {
											input: indexedParts(['$url'], { q: filenameOrText, match: 'phrase' }),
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
							{ filename: { $regex: literalSearch.parse(filenameOrText), $options: 'i' } },
							{ matchingPassageText: { $type: 'string' } }
						]
					}
				}
			]
		: [];
	const [result] = await collection
		.aggregate<{
			documents: Array<PDF & { recordingId?: ObjectId | string; matchingPassageText?: string }>;
			count: Array<{ total: number }>;
		}>(
			[
				{ $match: query },
				...passageSearch,
				{
					$project: {
						filename: 1,
						url: 1,
						s3Key: 1,
						size: 1,
						publishedOn: 1,
						uploadDate: 1,
						videoId: 1,
						recordingId: 1,
						...(filenameOrText ? { matchingPassageText: 1 } : {})
					}
				},
				...uniqueTranscripts,
				{
					$facet: {
						documents: [
							{ $sort: order },
							{ $skip: skip },
							{ $limit: limit },
							{ $unset: 'hasRecording' }
						],
						count: [{ $count: 'total' }]
					}
				}
			],
			{ collation: { locale: 'fr', numericOrdering: true } }
		)
		.toArray();
	const documents = result?.documents ?? [];
	const total = result?.count[0]?.total ?? 0;

	const videoIds = documents
		.map((d) => d.videoId)
		.filter((v): v is string => Boolean(v) && objectIdString.safeParse(String(v)).success)
		.map((v) => new ObjectId(String(v)));

	const videoMap = new Map<string, string>();
	if (videoIds.length > 0) {
		const videos = await db
			.collection('videos')
			.find({ _id: { $in: videoIds } }, { projection: { _id: 1, id: 1 } })
			.toArray();
		for (const v of videos) {
			if (v.id) videoMap.set(String(v._id), v.id);
		}
	}

	const replays = await getReplayIdsForTranscripts(
		documents.map((doc) => ({
			transcriptId: String(doc._id),
			recordingId: doc.recordingId,
			sourceVideoId: videoMap.get(String(doc.videoId))
		}))
	);

	const serialized: SerializedTranscription[] = documents.map(({ matchingPassageText, ...doc }) => {
		const idStr = String(doc._id);
		const videoIdStr = doc.videoId ? String(doc.videoId) : undefined;
		const snippet =
			matchingPassageText && filenameOrText
				? searchSnippet(matchingPassageText, filenameOrText)
				: undefined;
		return {
			...doc,
			...(snippet?.match ? { snippet } : {}),
			_id: idStr,
			videoId: videoIdStr,
			videoDisplayId: videoIdStr ? videoMap.get(videoIdStr) : undefined,
			replayId: replays.get(idStr),
			publishedOn: doc.publishedOn instanceof Date ? doc.publishedOn : new Date(doc.publishedOn)
		} as SerializedTranscription;
	});

	return { documents: serialized, total };
}
