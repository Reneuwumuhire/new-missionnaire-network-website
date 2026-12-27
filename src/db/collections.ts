import { z } from 'zod';
import {
	literalSearch,
	literalSearchTerms,
	objectIdString,
	pageLimit,
	pageNumber as pageSchema,
	searchText
} from '$lib/server/mongo-input';
import { getDb } from './mongo';
import { availableTypesTag } from '../utils/data';
import {
	ObjectId,
	MongoServerError,
	type Db,
	type Document,
	type Filter,
	type Sort
} from 'mongodb';
import { randomBytes } from 'node:crypto';
import type { YoutubeVideo } from '$lib/models/youtube';
import type { AudioAsset } from '$lib/models/media-assets';
import type { MusicAudio } from '$lib/models/music-audio';
import type { Sermon } from '$lib/models/sermon';
import type { Literature } from '$lib/models/literature';
import { buildFuzzySearchPattern } from '$lib/utils/searchText';

const titleDateSortExpression = {
	$switch: {
		branches: [
			{
				case: {
					$regexMatch: {
						input: { $ifNull: ['$title', ''] },
						regex: /^\d{4}-\d{2}-\d{2} \d{2}h\d{2}/
					}
				},
				then: {
					$dateFromString: {
						dateString: { $substrBytes: ['$title', 0, 16] },
						format: '%Y-%m-%d %Hh%M',
						timezone: 'Africa/Kigali',
						onError: null,
						onNull: null
					}
				}
			},
			{
				case: {
					$regexMatch: {
						input: { $ifNull: ['$title', ''] },
						regex: /^\d{4}-\d{2}-\d{2}/
					}
				},
				then: {
					$dateFromString: {
						dateString: { $substrBytes: ['$title', 0, 10] },
						format: '%Y-%m-%d',
						timezone: 'Africa/Kigali',
						onError: null,
						onNull: null
					}
				}
			}
		],
		default: null
	}
} as const;

const releaseTimestampSortExpression = {
	$cond: [
		{ $ne: ['$release_timestamp', null] },
		{ $toDate: { $multiply: ['$release_timestamp', 1000] } },
		null
	]
} as const;

export async function getCollection(
	collection_name: string,
	skip: number,
	limit: number,
	filter?: string,
	search?: string | string[]
): Promise<YoutubeVideo[]> {
	z.enum(['videos', 'audios']).parse(collection_name);
	z.int().min(0).parse(skip);
	z.int().min(1).max(1000).parse(limit);
	const patterns = literalSearchTerms.parse(search ?? '');

	try {
		const db = await getDb();
		const query: Filter<Document> = {};
		const conditions: Filter<Document>[] = [];

		// Add search condition if provided
		for (const pattern of patterns) {
			conditions.push({
				$or: [
					{ title: { $regex: pattern, $options: 'i' } },
					{ description: { $regex: pattern, $options: 'i' } }
				]
			});
		}

		// Add filter condition if provided and not 'All'
		if (filter && filter !== 'All') {
			const tagConfig = availableTypesTag.find((tag) => tag.label === filter);
			console.log('[DB] Tag config for filter:', tagConfig);

			if (tagConfig) {
				const regexPatterns = tagConfig.value.map((value) => new RegExp(`^${value}$`, 'i'));
				conditions.push({
					tags: { $in: regexPatterns }
				});
			}
		}

		// Combine conditions if they exist
		if (conditions.length > 0) {
			query.$and = conditions;
		}

		console.log('[DB] Final query:', JSON.stringify(query, null, 2));

		let data;
		if (collection_name === 'videos') {
			// Homepage cards lead with an event date in the title, which should win over upload time.
			data = await db
				.collection(collection_name)
				.aggregate([
					{ $match: query },
					{
						$addFields: {
							titleSortDate: titleDateSortExpression,
							releaseTimestampSortDate: releaseTimestampSortExpression
						}
					},
					{
						$addFields: {
							sortDate: {
								$ifNull: [
									'$titleSortDate',
									{ $ifNull: ['$publishedAt', '$releaseTimestampSortDate'] }
								]
							}
						}
					},
					{ $sort: { sortDate: -1, release_timestamp: -1, _id: -1 } },
					{ $skip: skip },
					{ $limit: limit },
					{ $project: { titleSortDate: 0, releaseTimestampSortDate: 0, sortDate: 0 } }
				])
				.toArray();
		} else {
			// Let MongoDB handle sorting and pagination
			data = await db
				.collection(collection_name)
				.find(query)
				.sort({ release_timestamp: -1 }) // Sort in MongoDB instead of in memory
				.skip(skip)
				.limit(limit)
				.toArray();
		}

		console.log(`[DB] Found ${data.length} documents`);

		// Convert MongoDB documents to plain objects and stringify all ObjectIds recursively
		return data.map((doc) => serializeDocument<YoutubeVideo>(doc));
	} catch (error) {
		console.error('[DB] Error in getCollection:', error);
		throw error;
	}
}

export async function getLiveVideos(): Promise<YoutubeVideo[]> {
	try {
		const db = await getDb();
		// Try 'videos' collection first, looking for live_status 'live'
		let data = await db
			.collection('videos')
			.find({ live_status: 'live' })
			.sort({ timestamp: -1 })
			.toArray();

		if (data.length === 0) {
			// Fallback: look for generic livestream collection if it exists
			try {
				data = await db.collection('livestream').find({}).toArray();
			} catch (e) {
				console.warn('[DB] Fallback collection "livestream" not found or error accessing it:', e);
			}
		}

		return data.map((doc) => serializeDocument<YoutubeVideo>(doc));
	} catch (error) {
		console.error('[DB] Error in getLiveVideos:', error);
		throw error;
	}
}

export async function getUpcomingVideos(limit = 20): Promise<YoutubeVideo[]> {
	try {
		const db = await getDb();
		const data = await db
			.collection('videos')
			.find({ liveBroadcastContent: 'upcoming' })
			.sort({ scheduledStartTime: 1 })
			.limit(limit)
			.toArray();

		return data.map((doc) => serializeDocument<YoutubeVideo>(doc));
	} catch (error) {
		console.error('[DB] Error in getUpcomingVideos:', error);
		throw error;
	}
}

export async function getVideosByDuration(options: {
	minDuration?: number;
	maxDuration?: number;
	limit?: number;
	skip?: number;
}): Promise<YoutubeVideo[]> {
	const { minDuration, maxDuration, limit = 20, skip = 0 } = options;
	try {
		const db = await getDb();
		const query: Filter<Document> = {};

		if (minDuration !== undefined || maxDuration !== undefined) {
			const dur: Filter<Document> = {};
			if (minDuration !== undefined) dur.$gte = minDuration;
			if (maxDuration !== undefined) dur.$lte = maxDuration;
			query.duration = dur;
		}

		const data = await db
			.collection('videos')
			.find(query)
			.sort({ release_timestamp: -1 })
			.skip(skip)
			.limit(limit)
			.toArray();

		return data.map((doc) => serializeDocument<YoutubeVideo>(doc));
	} catch (error) {
		console.error('[DB] Error in getVideosByDuration:', error);
		throw error;
	}
}

export async function getVideosWithAudio(options: {
	limit?: number;
	skip?: number;
	maxDuration?: number;
	minDuration?: number;
}): Promise<YoutubeVideo[]> {
	const { limit = 20, skip = 0, maxDuration, minDuration } = options;
	try {
		const db = await getDb();
		const query: Filter<Document> = { audioFiles: { $exists: true, $ne: null } };

		if (maxDuration !== undefined || minDuration !== undefined) {
			const dur: Filter<Document> = {};
			if (maxDuration !== undefined) dur.$lte = maxDuration;
			if (minDuration !== undefined) dur.$gte = minDuration;
			query.duration = dur;
		}

		const data = await db
			.collection('videos')
			.find(query)
			.sort({ release_timestamp: -1 })
			.skip(skip)
			.limit(limit)
			.toArray();

		return data.map((doc) => serializeDocument<YoutubeVideo>(doc));
	} catch (error) {
		console.error('[DB] Error in getVideosWithAudio:', error);
		throw error;
	}
}

export async function queryVideos(options: {
	searchTags?: string[];
	limit?: number;
	pageNumber?: number;
	startDate?: Date;
	endDate?: Date;
	orderBy?: string;
}): Promise<YoutubeVideo[]> {
	const {
		searchTags = ['any'],
		limit = 20,
		pageNumber = 1,
		startDate,
		endDate,
		orderBy = 'release_timestamp:desc'
	} = options;
	pageLimit.parse(limit);
	pageSchema.parse(pageNumber);

	try {
		const db = await getDb();
		const query: Filter<Document> = {};

		if (searchTags && searchTags.length > 0 && !searchTags.includes('any')) {
			const regexPatterns = searchTags.map(
				(tag) => new RegExp(`^${literalSearch.parse(tag)}$`, 'i')
			);
			query.tags = { $in: regexPatterns };
		}

		if (startDate || endDate) {
			query.publishedAt = {};
			if (startDate) query.publishedAt.$gte = startDate;
			if (endDate) query.publishedAt.$lte = endDate;
		}

		const [property, order] = orderBy.split(/[: ,]/);
		const sort: Sort = { [property]: order === 'asc' ? 1 : -1 };

		const skip = (pageNumber - 1) * limit;

		const data = await db
			.collection('videos')
			.find(query)
			.sort(sort)
			.skip(skip)
			.limit(limit)
			.toArray();

		return data.map((doc) => serializeDocument<YoutubeVideo>(doc));
	} catch (error) {
		console.error('[DB] Error in queryVideos:', error);
		throw error;
	}
}

export async function queryAudios(options: {
	searchTags?: string[];
	limit?: number;
	pageNumber?: number;
	startDate?: Date;
	endDate?: Date;
	orderBy?: string;
}): Promise<AudioAsset[]> {
	const {
		searchTags = ['any'],
		limit = 20,
		pageNumber = 1,
		startDate,
		endDate,
		orderBy = 'release_timestamp:desc'
	} = options;

	try {
		const db = await getDb();
		const query: Filter<Document> = {};

		if (searchTags && searchTags.length > 0 && !searchTags.includes('any')) {
			const regexPatterns = searchTags.map(
				(tag) => new RegExp(`^${literalSearch.parse(tag)}$`, 'i')
			);
			query.tags = { $in: regexPatterns };
		}

		if (startDate || endDate) {
			query.releaseDate = {};
			if (startDate) query.releaseDate.$gte = startDate;
			if (endDate) query.releaseDate.$lte = endDate;
		}

		const [property, order] = orderBy.split(/[: ,]/);
		const sort: Sort = { [property]: order === 'asc' ? 1 : -1 };

		const skip = (pageNumber - 1) * limit;

		const data = await db
			.collection('AUDIO_ASSETS')
			.find(query)
			.sort(sort)
			.skip(skip)
			.limit(limit)
			.toArray();

		return data.map((doc) => serializeDocument<AudioAsset>(doc));
	} catch (error) {
		console.error('[DB] Error in queryAudios:', error);
		throw error;
	}
}

function hashSeed(seed: string): number {
	let hash = 2166136261;
	for (let i = 0; i < seed.length; i++) {
		hash ^= seed.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return hash >>> 0;
}

function createSeededRandom(seed: string): () => number {
	let state = hashSeed(seed) || 1;
	return () => {
		state += 0x6d2b79f5;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function seededShuffle<T>(items: T[], seed: string): T[] {
	const random = createSeededRandom(seed);
	for (let i = items.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		[items[i], items[j]] = [items[j], items[i]];
	}
	return items;
}

// 24 hours. The cached value is the SHUFFLED ORDERING of `_id`s for a
// given (filter + seed) combination — it doesn't include track metadata,
// so a stale ordering only matters if the music_audio collection had a
// document inserted/removed within the window (which is fine: the next
// page-level $in fetch still pulls fresh metadata, and a missing _id is
// silently skipped). Holding the ordering for a full day means a single
// listener's seed survives every reload, back/forward, and lambda warm-
// up across an entire session — turning what was a multi-MB per-cold-
// lambda fetch into a one-time cost per (lambda, seed).
const RANDOM_MUSIC_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RANDOM_MUSIC_CACHE_ENTRIES = 20;
const randomMusicOrderCache = new Map<string, { ids: string[]; fetchedAt: number }>();

function buildRandomMusicCacheKey(options: {
	category?: string;
	search?: string;
	alpha?: string;
	artist?: string;
	number?: number;
	seed: string;
}): string {
	return JSON.stringify({
		category: options.category ?? '',
		search: options.search?.trim() ?? '',
		alpha: options.alpha ?? '',
		artist: options.artist ?? '',
		number: options.number ?? null,
		seed: options.seed
	});
}

function pruneRandomMusicOrderCache(now = Date.now()) {
	for (const [key, entry] of randomMusicOrderCache) {
		if (now - entry.fetchedAt >= RANDOM_MUSIC_CACHE_TTL_MS) {
			randomMusicOrderCache.delete(key);
		}
	}

	if (randomMusicOrderCache.size <= MAX_RANDOM_MUSIC_CACHE_ENTRIES) return;

	const oldestEntries = [...randomMusicOrderCache.entries()]
		.sort((a, b) => a[1].fetchedAt - b[1].fetchedAt)
		.slice(0, randomMusicOrderCache.size - MAX_RANDOM_MUSIC_CACHE_ENTRIES);

	for (const [key] of oldestEntries) {
		randomMusicOrderCache.delete(key);
	}
}

function getRandomMusicOrderFromCache(key: string): string[] | null {
	const cachedEntry = randomMusicOrderCache.get(key);
	if (!cachedEntry) return null;

	if (Date.now() - cachedEntry.fetchedAt >= RANDOM_MUSIC_CACHE_TTL_MS) {
		randomMusicOrderCache.delete(key);
		return null;
	}

	return cachedEntry.ids;
}

function setRandomMusicOrderCache(key: string, ids: string[]): string[] {
	const fetchedAt = Date.now();
	randomMusicOrderCache.set(key, { ids, fetchedAt });
	pruneRandomMusicOrderCache(fetchedAt);
	return ids;
}

export async function queryMusicAudio(options: {
	category?: string;
	search?: string;
	alpha?: string;
	artist?: string;
	number?: number;
	limit?: number;
	pageNumber?: number;
	orderBy?: string;
	seed?: string;
}): Promise<{ data: MusicAudio[]; total: number }> {
	const {
		category,
		search,
		alpha,
		artist,
		number,
		limit = 20,
		pageNumber = 1,
		orderBy = 'uploaded_at:desc',
		seed
	} = options;
	pageLimit.parse(limit);
	pageSchema.parse(pageNumber);
	searchText.optional().parse(category);
	searchText.optional().parse(artist);

	try {
		const db = await getDb();
		const query: Filter<Document> = {};
		const conditions: Filter<Document>[] = [];

		if (category && category !== 'All') {
			conditions.push({ category: category });
		}

		if (search && search.trim()) {
			const searchPattern = buildFuzzySearchPattern(searchText.parse(search));
			const fields = ['title', 'book_full_name', 'artist'];
			const searchConditions: Filter<Document>[] = [];
			for (const field of fields) {
				searchConditions.push({ [field]: { $regex: searchPattern, $options: 'i' } });
			}
			// Also search with plain escaped term for exact substring match (in case regex char classes fail)
			const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			for (const field of fields) {
				searchConditions.push({ [field]: { $regex: escaped, $options: 'i' } });
			}
			conditions.push({ $or: searchConditions });
		}

		if (alpha && alpha.length === 1) {
			conditions.push({ title: { $regex: `^${literalSearch.parse(alpha)}`, $options: 'i' } });
		}

		if (artist) {
			conditions.push({ artist: artist });
		}

		if (number !== undefined && number !== null) {
			conditions.push({ number: number });
		}

		if (conditions.length > 0) {
			query.$and = conditions;
		}

		const skip = (pageNumber - 1) * limit;
		const [property, order] = orderBy.split(/[: ,]/);

		let total = 0;
		let data: MusicAudio[];
		const collection = db.collection('music_audio');
		if (property === 'random' && seed) {
			// Random sort with stable seed: shuffle a list of `_id`s once
			// per (filter+seed), cache the ordering, then page-fetch only
			// the documents needed for the current page.
			//
			// The previous implementation read the ENTIRE filtered
			// collection's documents into memory, shuffled them, and
			// cached the full-document array. With ~thousands of music
			// tracks that's multi-MB of bandwidth and serialisation work
			// per cold lambda — and it's the default sort on /musique,
			// so it was the dominant cold-start cost on the music page.
			const cacheKey = buildRandomMusicCacheKey({
				category,
				search,
				alpha,
				artist,
				number,
				seed
			});
			let orderedIds = getRandomMusicOrderFromCache(cacheKey);
			if (!orderedIds) {
				const idDocs = await collection
					.find(query, { projection: { _id: 1 } })
					.sort({ _id: 1 })
					.toArray();
				const ids = idDocs.map((doc) => String(doc._id));
				orderedIds = setRandomMusicOrderCache(cacheKey, seededShuffle(ids, seed));
			}

			total = orderedIds.length;
			const pageIds = orderedIds.slice(skip, skip + limit);
			if (pageIds.length === 0) {
				data = [];
			} else {
				const objectIds = pageIds
					.filter((id) => objectIdString.safeParse(id).success)
					.map((id) => new ObjectId(id));
				const docs = await collection
					.find({ _id: { $in: objectIds } as Filter<Document>['_id'] })
					.toArray();
				const docMap = new Map<string, Document>();
				for (const doc of docs) {
					docMap.set(String(doc._id), doc);
				}
				data = pageIds
					.map((id) => docMap.get(id))
					.filter((doc): doc is Document => doc != null)
					.map((doc) => serializeDocument<MusicAudio>(doc));
			}
		} else if (property === 'random') {
			// Random without seed: ephemeral $sample. Count + sample run
			// in parallel — they don't depend on each other.
			const [totalResult, sampleDocs] = await Promise.all([
				collection.countDocuments(query, { collation: { locale: 'fr', strength: 1 } }),
				collection.aggregate([{ $match: query }, { $sample: { size: limit } }]).toArray()
			]);
			total = totalResult;
			data = sampleDocs.map((doc) => serializeDocument<MusicAudio>(doc));
		} else {
			// Standard sort: count + find in parallel, eliminating the
			// "wait for count, then issue find" round-trip stall.
			const sort: Sort = { [property]: order === 'asc' ? 1 : -1 };
			const [totalResult, docs] = await Promise.all([
				collection.countDocuments(query, { collation: { locale: 'fr', strength: 1 } }),
				collection
					.find(query)
					.sort(sort)
					.collation({ locale: 'fr', numericOrdering: true })
					.skip(skip)
					.limit(limit)
					.toArray()
			]);
			total = totalResult;
			data = docs.map((doc) => serializeDocument<MusicAudio>(doc));
		}

		return {
			data,
			total
		};
	} catch (error) {
		console.error('[DB] Error in queryMusicAudio:', error);
		throw error;
	}
}

export async function getMusicArtists(): Promise<string[]> {
	try {
		const db = await getDb();
		// Get unique artists that are not null or empty
		const artists = await db.collection('music_audio').distinct('artist', {
			artist: { $ne: null, $nin: ['', undefined] }
		});

		return (artists as string[])
			.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
			.sort((a, b) => a.localeCompare(b, 'fr', { numeric: true, sensitivity: 'base' }));
	} catch (error) {
		console.error('[DB] Error in getMusicArtists:', error);
		throw error;
	}
}

export async function getVideoById(videoId: string): Promise<YoutubeVideo | null> {
	try {
		const db = await getDb();
		const collection = db.collection('videos');

		// Try matching by `id` field first (YouTube video ID), then by `_id`
		let doc = await collection.findOne({ id: videoId });
		if (!doc && objectIdString.safeParse(videoId).success) {
			doc = await collection.findOne({ _id: new ObjectId(videoId) });
		}

		return doc ? serializeDocument<YoutubeVideo>(doc) : null;
	} catch (error) {
		console.error('[DB] Error in getVideoById:', error);
		return null;
	}
}

// ── Push Subscription helpers ─────────────────────────────────────

export interface PushSubscriptionRecord {
	endpoint: string;
	keys: { p256dh: string; auth: string };
	createdAt: Date;
	userAgent?: string;
}

export async function savePushSubscription(
	subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
	userAgent?: string
): Promise<void> {
	const db = await getDb();
	const col = db.collection('push_subscriptions');
	await col.updateOne(
		{ endpoint: subscription.endpoint },
		{
			$set: {
				keys: subscription.keys,
				userAgent: userAgent ?? null,
				createdAt: new Date()
			}
		},
		{ upsert: true }
	);
}

export async function removePushSubscription(endpoint: string): Promise<void> {
	const db = await getDb();
	const col = db.collection('push_subscriptions');
	await col.deleteOne({ endpoint });
}

export async function getAllPushSubscriptions(): Promise<PushSubscriptionRecord[]> {
	const db = await getDb();
	const col = db.collection<PushSubscriptionRecord>('push_subscriptions');
	return col.find({}).toArray();
}

// ── Notification dedup helpers ───────────────────────────────────

let lockIndexEnsured = false;

async function ensureLockIndex() {
	if (lockIndexEnsured) return;
	try {
		const db = await getDb();
		const col = db.collection('notification_locks');
		// Drop duplicate documents first — keep only the most recent per type
		const pipeline = [
			{ $sort: { lastSentAt: -1 } },
			{
				$group: {
					_id: '$type',
					keepId: { $first: '$_id' },
					allIds: { $push: '$_id' }
				}
			},
			{ $project: { removeIds: { $slice: ['$allIds', 1, { $size: '$allIds' }] } } }
		];
		const dupes = await col.aggregate(pipeline).toArray();
		for (const dupe of dupes) {
			if (dupe.removeIds.length > 0) {
				await col.deleteMany({ _id: { $in: dupe.removeIds } });
				console.log(
					`[NotifLock] Cleaned ${dupe.removeIds.length} duplicate(s) for type "${dupe._id}"`
				);
			}
		}
		await col.createIndex({ type: 1 }, { unique: true });
		lockIndexEnsured = true;
	} catch (e: unknown) {
		// If index creation fails due to existing duplicates, drop and recreate
		if (e instanceof MongoServerError && (e.code === 11000 || e.codeName === 'DuplicateKey')) {
			const db = await getDb();
			await db.collection('notification_locks').dropIndexes();
			await db.collection('notification_locks').createIndex({ type: 1 }, { unique: true });
			lockIndexEnsured = true;
		} else {
			console.error('[NotifLock] Index setup error:', e);
		}
	}
}

/**
 * Check whether a push notification of the given type was sent recently.
 * Returns true if it's safe to send (i.e. cooldown has elapsed).
 * Uses a unique index on `type` + atomic findOneAndUpdate so that
 * only one serverless instance can win the race, even across cold starts.
 */
export async function claimNotificationSlot(type: string, cooldownMs: number): Promise<boolean> {
	await ensureLockIndex();

	const db = await getDb();
	const col = db.collection('notification_locks');
	const now = Date.now();

	try {
		const result = await col.findOneAndUpdate(
			{
				type,
				$or: [{ lastSentAt: { $exists: false } }, { lastSentAt: { $lt: now - cooldownMs } }]
			},
			{ $set: { lastSentAt: now } },
			{ upsert: true, returnDocument: 'after' }
		);

		return result !== null;
	} catch (e: unknown) {
		// Duplicate key error → another instance already claimed the slot
		if (e instanceof MongoServerError && e.code === 11000) return false;
		console.error('[NotifLock] claimNotificationSlot error:', e);
		// On unexpected errors, allow sending to avoid silent notification blackout
		return true;
	}
}

// ── Notification event tracking ──────────────────────────────────

export async function trackNotificationEvent(event: {
	action: string;
	tag: string;
	timestamp: number;
}): Promise<void> {
	const db = await getDb();
	const col = db.collection('notification_events');
	await col.insertOne({
		action: event.action,
		tag: event.tag,
		timestamp: event.timestamp,
		createdAt: new Date()
	});
}

// ── Shared check-slot lock (YouTube & Radio) ───────────────────

let checkLockIndexEnsured = false;

async function ensureCheckLockIndex() {
	if (checkLockIndexEnsured) return;
	try {
		const db = await getDb();
		await db.collection('check_locks').createIndex({ type: 1 }, { unique: true });
		checkLockIndexEnsured = true;
	} catch (e: unknown) {
		if (e instanceof MongoServerError && (e.code === 11000 || e.codeName === 'DuplicateKey')) {
			// Duplicates exist — clean them up and retry
			const db = await getDb();
			const col = db.collection('check_locks');
			const pipeline = [
				{ $sort: { lastCheckAt: -1 } },
				{ $group: { _id: '$type', keepId: { $first: '$_id' }, allIds: { $push: '$_id' } } },
				{ $project: { removeIds: { $slice: ['$allIds', 1, { $size: '$allIds' }] } } }
			];
			const dupes = await col.aggregate(pipeline).toArray();
			for (const dupe of dupes) {
				if (dupe.removeIds.length > 0) {
					await col.deleteMany({ _id: { $in: dupe.removeIds } });
				}
			}
			await col.createIndex({ type: 1 }, { unique: true });
			checkLockIndexEnsured = true;
		} else {
			console.error('[CheckLock] Index setup error:', e);
		}
	}
}

/**
 * Atomic DB-level throttle that works across serverless instances.
 * Returns `true` if the caller should proceed with the check (slot claimed).
 * Returns `false` if another instance already checked recently.
 *
 * On DB errors, returns `true` to avoid silently skipping checks.
 */
export async function claimCheckSlot(type: string, intervalMs: number): Promise<boolean> {
	await ensureCheckLockIndex();

	try {
		const db = await getDb();
		const col = db.collection('check_locks');
		const now = Date.now();

		const result = await col.findOneAndUpdate(
			{
				type,
				$or: [{ lastCheckAt: { $exists: false } }, { lastCheckAt: { $lt: now - intervalMs } }]
			},
			{ $set: { lastCheckAt: now } },
			{ upsert: true, returnDocument: 'after' }
		);

		return result !== null;
	} catch (e: unknown) {
		if (e instanceof MongoServerError && e.code === 11000) return false;
		console.error('[CheckLock] claimCheckSlot error:', e);
		return true;
	}
}

// ── YouTube live status cache ──────────────────────────────────

export type YouTubeCachedStatus = {
	isLive: boolean;
	videoId: string | null;
	title: string | null;
	description: string | null;
	thumbnail: string | null;
	duration: number;
	url: string | null;
	updatedAt: string | null;
};

export async function getYouTubeCachedStatus(): Promise<YouTubeCachedStatus | null> {
	try {
		const db = await getDb();
		const doc = await db
			.collection('youtube_live_cache')
			.findOne({ _id: 'current' as unknown as ObjectId });
		if (!doc) return null;
		return {
			isLive: doc.isLive,
			videoId: doc.videoId,
			title: doc.title,
			description: doc.description,
			thumbnail: doc.thumbnail,
			duration: doc.duration,
			url: doc.url,
			updatedAt: doc.updatedAt
		};
	} catch (e) {
		console.error('[YouTubeCache] getYouTubeCachedStatus error:', e);
		return null;
	}
}

export async function setYouTubeCachedStatus(status: YouTubeCachedStatus): Promise<void> {
	try {
		const db = await getDb();
		await db
			.collection('youtube_live_cache')
			.updateOne(
				{ _id: 'current' as unknown as ObjectId },
				{ $set: { ...status } },
				{ upsert: true }
			);
	} catch (e) {
		console.error('[YouTubeCache] setYouTubeCachedStatus error:', e);
	}
}

// ── Radio status cache ─────────────────────────────────────────

export type RadioCachedStatus = {
	isLive: boolean;
	checkedAt: string;
	streamUrl?: string;
	// Real Icecast listener count (same source Fly reports), refreshed alongside
	// the live probe. Absent on legacy docs written before this field existed.
	listeners?: number;
};

export async function getRadioCachedStatus(): Promise<RadioCachedStatus | null> {
	try {
		const db = await getDb();
		const doc = await db
			.collection('radio_status_cache')
			.findOne({ _id: 'current' as unknown as ObjectId });
		if (!doc) return null;
		return {
			isLive: doc.isLive,
			checkedAt: doc.checkedAt,
			streamUrl: doc.streamUrl,
			listeners: doc.listeners
		};
	} catch (e) {
		console.error('[RadioCache] getRadioCachedStatus error:', e);
		return null;
	}
}

export async function setRadioCachedStatus(status: RadioCachedStatus): Promise<void> {
	try {
		const db = await getDb();
		await db
			.collection('radio_status_cache')
			.updateOne(
				{ _id: 'current' as unknown as ObjectId },
				{ $set: { ...status } },
				{ upsert: true }
			);
	} catch (e) {
		console.error('[RadioCache] setRadioCachedStatus error:', e);
	}
}

// ── Broadcast admin gate state ─────────────────────────────────
// Single document controlling whether the public site shows "live" — toggled
// by an admin via the /recordings page. Independent from Icecast detection.
// `icecast_offline_since` powers the auto-end safety net implemented in the
// radio-poll endpoint (window configurable via ICECAST_OFFLINE_AUTO_END_MS,
// default 5 min — gives streamers on poor uplinks room to reconnect).

export type BroadcastAdminState = {
	is_live: boolean;
	started_at: string | null;
	ended_at: string | null;
	started_by: string | null;
	started_by_name: string | null;
	icecast_offline_since: string | null;
	notification_pending: boolean;
	is_test: boolean;
	/** Admin-owned defaults for an unscheduled Studio test/live. */
	default_title: string | null;
	default_description: string | null;
	default_thumbnail_url: string | null;
	default_thumbnail_s3_key: string | null;
	default_youtube_url: string | null;
	youtube_url: string | null;
	title: string | null;
	description: string | null;
	thumbnail_url: string | null;
	thumbnail_s3_key: string | null;
	/** scheduled_lives entry currently on air (or last aired) — set by the
	 *  admin go-live handler. Lets /live/<slug> know whether "live right now"
	 *  is that entry, and lets the go-live push deep-link to the watch URL. */
	scheduled_live_id: string | null;
	scheduled_live_slug: string | null;
	/** Live transcript: SRT copied from the linked scheduled live at go-live.
	 *  anchor = wall-clock ms when SRT 00:00:00 started playing on air; offset
	 *  = manual nudge correction in ms. */
	subtitle_srt_url: string | null;
	subtitle_srt_s3_key: string | null;
	subtitle_anchor_epoch_ms: number | null;
	subtitle_offset_ms: number;
	subtitle_paused_position_ms: number | null;
	subtitle_timeline: Array<{
		fromEpochMs: number;
		toEpochMs: number | null;
		url: string;
		anchorEpochMs: number;
		offsetMs: number;
		pausedPositionMs: number | null;
	}>;
	updated_at: string;
};

const BROADCAST_DEFAULT: BroadcastAdminState = {
	is_live: false,
	started_at: null,
	ended_at: null,
	started_by: null,
	started_by_name: null,
	icecast_offline_since: null,
	notification_pending: false,
	is_test: false,
	default_title: null,
	default_description: null,
	default_thumbnail_url: null,
	default_thumbnail_s3_key: null,
	default_youtube_url: null,
	youtube_url: null,
	title: null,
	description: null,
	thumbnail_url: null,
	thumbnail_s3_key: null,
	scheduled_live_id: null,
	scheduled_live_slug: null,
	subtitle_srt_url: null,
	subtitle_srt_s3_key: null,
	subtitle_anchor_epoch_ms: null,
	subtitle_offset_ms: 0,
	subtitle_paused_position_ms: null,
	subtitle_timeline: [],
	updated_at: new Date(0).toISOString()
};

export async function getBroadcastAdminState(strict = false): Promise<BroadcastAdminState> {
	try {
		const db = await getDb();
		const doc = await db
			.collection('broadcast_admin_state')
			.findOne({ _id: 'current' as unknown as ObjectId });
		if (!doc) return BROADCAST_DEFAULT;
		return {
			is_live: Boolean(doc.is_live),
			started_at: (doc.started_at as string | null) ?? null,
			ended_at: (doc.ended_at as string | null) ?? null,
			started_by: (doc.started_by as string | null) ?? null,
			started_by_name: (doc.started_by_name as string | null) ?? null,
			icecast_offline_since: (doc.icecast_offline_since as string | null) ?? null,
			notification_pending: Boolean(doc.notification_pending),
			is_test: Boolean(doc.is_test),
			default_title: (doc.default_title as string | null) ?? null,
			default_description: (doc.default_description as string | null) ?? null,
			default_thumbnail_url: (doc.default_thumbnail_url as string | null) ?? null,
			default_thumbnail_s3_key: (doc.default_thumbnail_s3_key as string | null) ?? null,
			default_youtube_url: (doc.default_youtube_url as string | null) ?? null,
			youtube_url: (doc.youtube_url as string | null) ?? null,
			title: (doc.title as string | null) ?? null,
			description: (doc.description as string | null) ?? null,
			thumbnail_url: (doc.thumbnail_url as string | null) ?? null,
			thumbnail_s3_key: (doc.thumbnail_s3_key as string | null) ?? null,
			scheduled_live_id: (doc.scheduled_live_id as string | null) ?? null,
			scheduled_live_slug: (doc.scheduled_live_slug as string | null) ?? null,
			subtitle_srt_url: (doc.subtitle_srt_url as string | null) ?? null,
			subtitle_srt_s3_key: (doc.subtitle_srt_s3_key as string | null) ?? null,
			subtitle_anchor_epoch_ms:
				typeof doc.subtitle_anchor_epoch_ms === 'number' ? doc.subtitle_anchor_epoch_ms : null,
			subtitle_offset_ms: typeof doc.subtitle_offset_ms === 'number' ? doc.subtitle_offset_ms : 0,
			subtitle_paused_position_ms:
				typeof doc.subtitle_paused_position_ms === 'number'
					? doc.subtitle_paused_position_ms
					: null,
			subtitle_timeline: Array.isArray(doc.subtitle_timeline)
				? (doc.subtitle_timeline as BroadcastAdminState['subtitle_timeline'])
				: [],
			updated_at: (doc.updated_at as string) ?? new Date(0).toISOString()
		};
	} catch (e) {
		if (strict) throw e;
		console.error('[BroadcastAdminState] get error:', e);
		return BROADCAST_DEFAULT;
	}
}

export async function setBroadcastAdminState(
	updates: Partial<BroadcastAdminState>,
	guard?:
		{ is_live: false } | { is_live: true; scheduled_live_id: string; started_at: string | null }
): Promise<boolean> {
	// Single-anchor controls must not leave an older Studio timeline overriding
	// their file/timing. Studio sync/hide supplies its own DVR timeline.
	const resetTimeline =
		updates.subtitle_timeline === undefined &&
		Object.keys(updates).some(
			(key) => key.startsWith('subtitle_') || key === 'is_live' || key === 'scheduled_live_id'
		);
	try {
		const db = await getDb();
		const result = await db.collection('broadcast_admin_state').updateOne(
			{
				_id: 'current' as unknown as ObjectId,
				...(guard?.is_live === false ? { is_live: { $ne: true } } : guard)
			},
			{
				$set: {
					...updates,
					...(resetTimeline ? { subtitle_timeline: [] } : {}),
					updated_at: new Date().toISOString()
				}
			},
			{ upsert: guard?.is_live !== true }
		);
		return result.matchedCount > 0 || result.upsertedCount > 0;
	} catch (e) {
		if (guard?.is_live === false && e instanceof MongoServerError && e.code === 11000) return false;
		if (guard) throw e;
		console.error('[BroadcastAdminState] set error:', e);
		return false;
	}
}

// ── Scheduled lives (public reads) ─────────────────────────────
// Mirrors the admin-side scheduled_lives collection. Each entry backs a stable
// watch URL (/live/<slug>) shareable before/during/after the broadcast. The
// admin app owns all writes except the lazy back-fills below (replay link,
// announcement claim, reminder claim).

export type ScheduledLiveStatus = 'scheduled' | 'live' | 'ended' | 'cancelled';

export type ScheduledLive = {
	_id: string;
	slug: string;
	title: string;
	description: string | null;
	thumbnail_url: string | null;
	thumbnail_s3_key: string | null;
	youtube_url: string | null;
	youtube_channel_id: string | null;
	youtube_channel_title: string | null;
	privacy_status?: 'private' | 'unlisted' | 'public';
	made_for_kids?: boolean;
	scheduled_at: string; // ISO
	status: ScheduledLiveStatus;
	live_started_at: string | null;
	live_ended_at: string | null;
	recording_id: string | null;
	/** Previous replay ids stay associated for subtitle lookup when a schedule is reused. */
	recording_history?: string[];
	announce_pending: boolean;
	announced_at: string | null;
	reminder_enabled: boolean;
	reminder_sent_at: string | null;
	notify_on_start: boolean;
	/** Unlisted operator-only smoke test. It is never announced or listed. */
	is_test: boolean;
	/** Pre-made SRT transcript for the broadcast audio. anchor/offset are
	 *  mirrored here by the admin sync actions so the replay can recompute the
	 *  transcript position against recording.started_at. */
	subtitle_srt_url: string | null;
	subtitle_srt_s3_key: string | null;
	subtitle_filename: string | null;
	subtitle_anchor_epoch_ms: number | null;
	subtitle_offset_ms: number;
	service_type: 'prepared' | 'live';
	active_phase: 'ready' | 'opening' | 'sermon' | 'closing' | 'complete';
	sermon_start_ms: number | null;
	sermon_end_ms: number | null;
	subtitle_timing_language: string | null;
	created_at: string;
	updated_at: string;
	created_by?: string;
};

export async function getStudioAuthorization(
	code: string
): Promise<{ email: string; name: string } | null> {
	try {
		const db = await getDb();
		const doc = await db
			.collection('studio_authorizations')
			.findOne({ code, revoked_at: { $exists: false }, expires_at: { $gt: new Date() } });
		if (typeof doc?.user_email !== 'string') return null;
		const admin = await db
			.collection('admin_users')
			.findOne(
				{ email: doc.user_email, is_active: true, must_change_password: { $ne: true } },
				{ projection: { role: 1, 'permissions.can_manage_recordings': 1 } }
			);
		if (
			admin?.role !== 'superadmin' &&
			!(admin?.role === 'editor' && admin.permissions?.can_manage_recordings === true)
		)
			return null;
		return {
			email: doc.user_email,
			name: typeof doc.user_name === 'string' ? doc.user_name : doc.user_email
		};
	} catch (e) {
		console.error('[StudioAuthorization] get error:', e);
		return null;
	}
}

export async function revokeStudioAuthorization(code: string): Promise<void> {
	if (!code) return;
	const db = await getDb();
	const authorizations = db.collection('studio_authorizations');
	const authorization = await authorizations.findOneAndUpdate(
		{ code },
		{ $set: { revoked_at: new Date() }, $unset: { missionnaire_ingest: '' } }
	);
	const ingest = authorization?.missionnaire_ingest;
	if (ingest && typeof ingest === 'object') {
		const value = ingest as Record<string, unknown>;
		const key = typeof value.key === 'string' ? value.key.split('?', 1)[0] : '';
		const expiresAt = typeof value.expiresAt === 'string' ? new Date(value.expiresAt) : null;
		if (
			typeof value.url === 'string' &&
			/^[0-9a-f-]{36}$/i.test(key) &&
			expiresAt &&
			Number.isFinite(expiresAt.getTime()) &&
			expiresAt > new Date()
		) {
			let path: string | null = null;
			try {
				const base = new URL(value.url).pathname.replace(/^\/+|\/+$/g, '');
				path = base ? `${base}/${key}` : key;
			} catch {
				// A malformed legacy value cannot authorize MediaMTX and needs no revocation.
			}
			if (path) {
				const revocations = db.collection<{
					_id: string;
					revoked_at: Date;
					expires_at: Date;
				}>('studio_ingest_revocations');
				await revocations.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
				await revocations.updateOne(
					{ _id: path },
					{ $set: { revoked_at: new Date(), expires_at: expiresAt } },
					{ upsert: true }
				);
			}
		}
	}
}

export async function listStudioScheduledLives(): Promise<ScheduledLive[]> {
	const db = await getDb();
	// Studio selects the next service to air. Completed/cancelled sessions stay
	// in Mongo for admin's history and recording workflow, never in this picker.
	const docs = await db
		.collection('scheduled_lives')
		.find({ status: 'scheduled', is_test: { $ne: true } })
		.sort({ scheduled_at: 1 })
		.limit(50)
		.toArray();
	return docs.map((doc) => serializeDocument<ScheduledLive>(doc));
}

export async function getNextPublicScheduledLive() {
	const db = await getDb();
	const next = await db.collection('scheduled_lives').findOne<{
		slug: string;
		title: string;
		scheduled_at: Date;
	}>(
		{
			status: 'scheduled',
			is_test: { $ne: true },
			privacy_status: { $ne: 'private' },
			scheduled_at: { $gte: new Date() }
		},
		{ sort: { scheduled_at: 1 }, projection: { _id: 0, slug: 1, title: 1, scheduled_at: 1 } }
	);
	return next && { ...next, scheduled_at: next.scheduled_at.toISOString() };
}

export async function listStudioPreviousLives(): Promise<ScheduledLive[]> {
	const db = await getDb();
	// ponytail: recent history stays a short picker; paginate if operators need an archive browser.
	const docs = await db
		.collection('scheduled_lives')
		.find({ status: 'ended', is_test: { $ne: true } })
		.sort({ live_ended_at: -1, scheduled_at: -1 })
		.limit(8)
		.toArray();
	return docs.map((doc) => serializeDocument<ScheduledLive>(doc));
}

export async function createStudioScheduledLive(input: {
	title: string;
	scheduledAt: Date;
	createdBy: string;
	description?: string | null;
	youtubeUrl?: string | null;
	youtubeChannelId?: string | null;
	youtubeChannelTitle?: string | null;
	thumbnailUrl?: string | null;
	thumbnailKey?: string | null;
	subtitleUrl?: string | null;
	subtitleKey?: string | null;
	subtitleFilename?: string | null;
	serviceType?: 'prepared' | 'live';
	announce?: boolean;
	reminderEnabled?: boolean;
	notifyOnStart?: boolean;
	testAccessToken?: string;
}): Promise<ScheduledLive> {
	const db = await getDb();
	const now = new Date().toISOString();
	for (let attempt = 0; attempt < 5; attempt++) {
		const doc = {
			slug: randomBytes(8).toString('base64url'),
			title: input.title,
			description: input.description ?? null,
			thumbnail_url: input.thumbnailUrl ?? null,
			thumbnail_s3_key: input.thumbnailKey ?? null,
			youtube_url: input.youtubeUrl ?? null,
			youtube_channel_id: input.youtubeChannelId ?? null,
			youtube_channel_title: input.youtubeChannelTitle ?? null,
			scheduled_at: input.scheduledAt,
			status: 'scheduled',
			live_started_at: null,
			live_ended_at: null,
			recording_id: null,
			announce_pending: input.announce === true,
			announced_at: null,
			reminder_enabled: input.reminderEnabled === true,
			reminder_sent_at: null,
			notify_on_start: input.notifyOnStart === true,
			is_test: Boolean(input.testAccessToken),
			...(input.testAccessToken ? { test_access_token: input.testAccessToken } : {}),
			subtitle_srt_url: input.subtitleUrl ?? null,
			subtitle_srt_s3_key: input.subtitleKey ?? null,
			subtitle_filename: input.subtitleFilename ?? null,
			subtitle_anchor_epoch_ms: null,
			subtitle_offset_ms: 0,
			service_type: input.serviceType ?? 'prepared',
			active_phase: 'ready',
			sermon_start_ms: null,
			sermon_end_ms: null,
			subtitle_timing_language: null,
			created_by: input.createdBy,
			created_at: now,
			updated_at: now
		};
		try {
			const result = await db.collection('scheduled_lives').insertOne(doc);
			return serializeDocument<ScheduledLive>({ ...doc, _id: result.insertedId });
		} catch (error) {
			if ((error as { code?: number }).code !== 11000 || attempt === 4) throw error;
		}
	}
	throw new Error('Could not create Studio session');
}

export async function setStudioScheduledLiveStatus(
	id: string,
	status: ScheduledLiveStatus,
	at: string
): Promise<boolean> {
	if (!objectIdString.safeParse(id).success) return false;
	const db = await getDb();
	const extra = status === 'live' ? { live_started_at: at } : { live_ended_at: at };
	const result = await db
		.collection('scheduled_lives')
		.updateOne(
			{ _id: new ObjectId(id), status: status === 'live' ? 'scheduled' : 'live' },
			{ $set: { status, ...extra, updated_at: new Date().toISOString() } }
		);
	return result.matchedCount > 0;
}

export async function updateStudioLiveSubtitles(
	id: string,
	updates: Partial<
		Pick<
			ScheduledLive,
			| 'subtitle_srt_url'
			| 'subtitle_srt_s3_key'
			| 'subtitle_filename'
			| 'subtitle_anchor_epoch_ms'
			| 'subtitle_offset_ms'
		>
	>
): Promise<boolean> {
	if (!objectIdString.safeParse(id).success) return false;
	const db = await getDb();
	const result = await db
		.collection('scheduled_lives')
		.updateOne(
			{ _id: new ObjectId(id), status: 'live' },
			{ $set: { ...updates, updated_at: new Date().toISOString() } }
		);
	return result.matchedCount > 0;
}

export async function updateStudioLiveWorkflow(
	id: string,
	updates: Partial<
		Pick<
			ScheduledLive,
			'active_phase' | 'sermon_start_ms' | 'sermon_end_ms' | 'subtitle_timing_language'
		>
	>
): Promise<boolean> {
	if (!objectIdString.safeParse(id).success) return false;
	const db = await getDb();
	const result = await db
		.collection('scheduled_lives')
		.updateOne(
			{ _id: new ObjectId(id), status: 'live' },
			{ $set: { ...updates, updated_at: new Date().toISOString() } }
		);
	return result.matchedCount > 0;
}

export async function getScheduledLiveBySlug(slug: string): Promise<ScheduledLive | null> {
	try {
		const db = await getDb();
		const doc = await db.collection('scheduled_lives').findOne({ slug });
		return doc ? serializeDocument<ScheduledLive>(doc) : null;
	} catch (e) {
		console.error('[ScheduledLive] getBySlug error:', e);
		return null;
	}
}

/** A test URL is a capability link, never a subscriber-facing live. */
export async function canAccessStudioTest(
	id: string | null,
	token: string | null
): Promise<boolean> {
	if (!id || !token || !objectIdString.safeParse(id).success) return false;
	const db = await getDb();
	return Boolean(
		await db.collection('scheduled_lives').findOne(
			{
				_id: new ObjectId(id),
				is_test: true,
				test_access_token: token
			},
			{ projection: { _id: 1 } }
		)
	);
}

export async function getScheduledLiveById(id: string): Promise<ScheduledLive | null> {
	try {
		if (!objectIdString.safeParse(id).success) return null;
		const db = await getDb();
		const doc = await db.collection('scheduled_lives').findOne({ _id: new ObjectId(id) });
		return doc ? serializeDocument<ScheduledLive>(doc) : null;
	} catch (e) {
		console.error('[ScheduledLive] getById error:', e);
		return null;
	}
}

/** Close out a scheduled live the auto-end safety just took off air. Guarded on
 *  status: 'live' so a concurrent manual End Live (or a re-run of the probe)
 *  can't clobber an entry that already moved to 'ended'/'cancelled'. Mirrors the
 *  admin End Live transition (setScheduledLiveStatus → 'ended' + live_ended_at). */
export async function endScheduledLiveIfLive(id: string, endedAt: string): Promise<void> {
	try {
		if (!objectIdString.safeParse(id).success) return;
		const db = await getDb();
		await db
			.collection('scheduled_lives')
			.updateOne(
				{ _id: new ObjectId(id), status: 'live' },
				{ $set: { status: 'ended', live_ended_at: endedAt, updated_at: new Date().toISOString() } }
			);
	} catch (e) {
		console.error('[ScheduledLive] endIfLive error:', e);
	}
}

/** The scheduled live a published recording came from — lets the replay page
 *  recover the subtitle file + sync anchor for that broadcast. */
export async function getScheduledLiveByRecordingId(
	recordingId: string
): Promise<ScheduledLive | null> {
	try {
		const db = await getDb();
		const doc = await db.collection('scheduled_lives').findOne({
			$or: [{ recording_id: recordingId }, { recording_history: recordingId }]
		});
		return doc ? serializeDocument<ScheduledLive>(doc) : null;
	} catch (e) {
		console.error('[ScheduledLive] getByRecordingId error:', e);
		return null;
	}
}

/** Sticky replay link: once the watch page has matched an ended live to its
 *  published recording, persist the id so later visits skip the
 *  timestamp-proximity search. Fire-and-forget — failure just means we match
 *  again next time. */
export async function setScheduledLiveRecordingId(id: string, recordingId: string): Promise<void> {
	try {
		if (!objectIdString.safeParse(id).success) return;
		const db = await getDb();
		await db
			.collection('scheduled_lives')
			.updateOne(
				{ _id: new ObjectId(id), recording_id: null },
				{ $set: { recording_id: recordingId, updated_at: new Date().toISOString() } }
			);
	} catch (e) {
		console.error('[ScheduledLive] setRecordingId error:', e);
	}
}

/** Atomically claim a pending "live scheduled" announcement so duplicate pings
 *  (admin retry + cron backstop racing) can never double-push. Same pattern as
 *  the notification_pending clear in the broadcast-event handler. Returns the
 *  claimed doc, or null if there was nothing pending. */
export async function claimScheduledLiveAnnouncement(id: string): Promise<ScheduledLive | null> {
	try {
		if (!objectIdString.safeParse(id).success) return null;
		const db = await getDb();
		const doc = await db.collection('scheduled_lives').findOneAndUpdate(
			{ _id: new ObjectId(id), announce_pending: true, status: 'scheduled' },
			{
				$set: {
					announce_pending: false,
					announced_at: new Date().toISOString(),
					updated_at: new Date().toISOString()
				}
			},
			{ returnDocument: 'after' }
		);
		return doc ? serializeDocument<ScheduledLive>(doc) : null;
	} catch (e) {
		console.error('[ScheduledLive] claimAnnouncement error:', e);
		return null;
	}
}

/** Backstop sweep for the cron: announcements still pending a couple of
 *  minutes after creation (the admin→main-site ping failed). Caller claims
 *  each via claimScheduledLiveAnnouncement before sending. */
export async function listStaleScheduledLiveAnnouncements(
	olderThanMs = 2 * 60 * 1000
): Promise<ScheduledLive[]> {
	try {
		const db = await getDb();
		const cutoff = new Date(Date.now() - olderThanMs).toISOString();
		const docs = await db
			.collection('scheduled_lives')
			.find({ status: 'scheduled', announce_pending: true, created_at: { $lte: cutoff } })
			.limit(10)
			.toArray();
		return docs.map((doc) => serializeDocument<ScheduledLive>(doc));
	} catch (e) {
		console.error('[ScheduledLive] listStaleAnnouncements error:', e);
		return [];
	}
}

/** Atomically claim "starts soon" reminders due within the next `windowMs`.
 *  Each doc is claimed via findOneAndUpdate so a doubled cron tick can't
 *  double-send. Returns the claimed docs. */
export async function claimDueScheduledLiveReminders(
	windowMs = 30 * 60 * 1000
): Promise<ScheduledLive[]> {
	try {
		const db = await getDb();
		const now = new Date();
		const horizon = new Date(now.getTime() + windowMs);
		const claimed: ScheduledLive[] = [];
		// Tiny loop (a handful of docs at most) — atomic claim per doc.
		for (let i = 0; i < 10; i++) {
			const doc = await db.collection('scheduled_lives').findOneAndUpdate(
				{
					status: 'scheduled',
					reminder_enabled: true,
					reminder_sent_at: null,
					scheduled_at: { $gte: now, $lte: horizon }
				},
				{
					$set: {
						reminder_sent_at: new Date().toISOString(),
						updated_at: new Date().toISOString()
					}
				},
				{ returnDocument: 'after' }
			);
			if (!doc) break;
			claimed.push(serializeDocument<ScheduledLive>(doc));
		}
		return claimed;
	} catch (e) {
		console.error('[ScheduledLive] claimDueReminders error:', e);
		return [];
	}
}

/**
 * Recursively serializes a MongoDB document, converting all ObjectIds to strings
 * and ensuring the document is fully serializable for SvelteKit data loading.
 *
 * @param doc The document or value to serialize
 * @returns A serialized version of the document with all ObjectIds converted to strings
 */
function serializeDocument<T = unknown>(doc: unknown): T {
	if (doc == null) {
		return doc as T;
	}

	if (doc instanceof ObjectId) {
		return doc.toString() as T;
	}

	if (doc instanceof Date) {
		return doc.toISOString() as T;
	}

	if (Array.isArray(doc)) {
		return doc.map((item) => serializeDocument(item)) as T;
	}

	if (typeof doc === 'object' && (doc as object).constructor === Object) {
		const result: Record<string, unknown> = {};
		for (const key in doc as Record<string, unknown>) {
			if (Object.hasOwn(doc as object, key)) {
				result[key] = serializeDocument((doc as Record<string, unknown>)[key]);
			}
		}
		return result as T;
	}

	return doc as T;
}

export async function getSongs(options: {
	limit?: number;
	skip?: number;
	search?: string;
}): Promise<YoutubeVideo[]> {
	const { limit = 20, skip = 0, search } = options;
	pageLimit.parse(limit);
	z.int().min(0).max(100_000_000).parse(skip);
	const pattern = literalSearch.optional().parse(search);
	try {
		const db = await getDb();
		const query: Filter<Document> = {};

		if (pattern) {
			query.$or = [
				{ title: { $regex: pattern, $options: 'i' } },
				{ description: { $regex: pattern, $options: 'i' } }
			];
		}

		const data = await db
			.collection('songs')
			.find(query)
			.sort({ release_timestamp: -1 })
			.skip(skip)
			.limit(limit)
			.toArray();

		return data.map((doc) => serializeDocument<YoutubeVideo>(doc));
	} catch (error) {
		console.error('[DB] Error in getSongs:', error);
		throw error;
	}
}

export async function getSongsCount(search?: string): Promise<number> {
	const pattern = literalSearch.optional().parse(search);
	try {
		const db = await getDb();
		const query: Filter<Document> = {};

		if (pattern) {
			query.$or = [
				{ title: { $regex: pattern, $options: 'i' } },
				{ description: { $regex: pattern, $options: 'i' } }
			];
		}

		return await db.collection('songs').countDocuments(query);
	} catch (error) {
		console.error('[DB] Error in getSongsCount:', error);
		throw error;
	}
}

const sermonSortFields = new Set(['french_title', 'author', 'iso_date', 'duration']);
const sermonLanguageFields = {
	french: { title: 'french_title', audio: 'mp3_url', pdf: 'pdf_url', duration: 'duration' },
	english: {
		title: 'english_title',
		audio: 'english_audio_url',
		pdf: 'english_pdf_url',
		duration: 'english_duration'
	},
	kinyarwanda: {
		title: 'localizations.rw.title',
		audio: 'localizations.rw.audio_url',
		pdf: 'localizations.rw.pdf_url',
		duration: 'localizations.rw.duration'
	},
	swahili: {
		title: 'localizations.sw.title',
		audio: 'localizations.sw.audio_url',
		pdf: 'localizations.sw.pdf_url',
		duration: 'localizations.sw.duration'
	}
} as const;
let sermonIndexesEnsured: Promise<string[]> | null = null;

function ensureSermonIndexes(db: Db) {
	sermonIndexesEnsured ??= db
		.collection('sermons')
		.createIndexes([
			{ key: { french_title: 1 } },
			{ key: { 'localizations.rw.title': 1 } },
			{ key: { 'localizations.sw.title': 1 } },
			{ key: { author: 1 } },
			{ key: { iso_date: 1 } },
			{ key: { duration: 1 } }
		])
		.catch((error) => {
			sermonIndexesEnsured = null;
			throw error;
		});
	return sermonIndexesEnsured;
}

export async function querySermons(options: {
	author?: string;
	search?: string;
	alpha?: string;
	year?: string;
	hasAudio?: boolean;
	limit?: number;
	pageNumber?: number;
	orderBy?: string;
	language?: string;
}): Promise<{ data: Sermon[]; total: number }> {
	const {
		author,
		search,
		alpha,
		year,
		hasAudio = false,
		limit = 100,
		pageNumber = 1,
		orderBy = 'iso_date:desc',
		language = 'french'
	} = options;
	pageLimit.parse(limit);
	pageSchema.parse(pageNumber);
	searchText.optional().parse(author);
	const languageFields =
		sermonLanguageFields[language as keyof typeof sermonLanguageFields] ??
		sermonLanguageFields.french;
	const allLanguageAudioFields = Object.values(sermonLanguageFields).map(({ audio }) => audio);

	const pattern = literalSearch.optional().parse(search);
	try {
		const db = await getDb();
		await ensureSermonIndexes(db);
		const query: Filter<Document> = {};
		const conditions: Filter<Document>[] = [];

		if (author && author !== 'All' && author !== 'Tous') {
			conditions.push({ author: author });
		}

		if (pattern) {
			conditions.push({
				$or: [
					{ english_title: { $regex: pattern, $options: 'i' } },
					{ french_title: { $regex: pattern, $options: 'i' } },
					{ 'localizations.rw.title': { $regex: pattern, $options: 'i' } },
					{ 'localizations.sw.title': { $regex: pattern, $options: 'i' } },
					{ full_date_code: { $regex: pattern, $options: 'i' } },
					// Also match the preacher's name so a search like "Frank" or
					// "Branham" returns their sermons (the title holds the subject,
					// not the speaker, so author must be searched explicitly).
					{ author: { $regex: pattern, $options: 'i' } }
				]
			});
		}

		if (alpha && alpha.length === 1) {
			conditions.push({
				[languageFields.title]: { $regex: `^${literalSearch.parse(alpha)}`, $options: 'i' }
			});
		}

		if (year) {
			conditions.push({ iso_date: { $regex: `^${literalSearch.parse(year)}` } });
		}

		if (hasAudio) {
			conditions.push(
				language === 'all'
					? { $or: allLanguageAudioFields.map((field) => ({ [field]: { $regex: '.+' } })) }
					: { [languageFields.audio]: { $regex: '.+' } }
			);
		}

		// Language filtering logic
		if (language !== 'french' && language !== 'all') {
			conditions.push({
				$or: [
					{ [languageFields.pdf]: { $regex: '.+' } },
					{ [languageFields.audio]: { $regex: '.+' } }
				]
			});
		}
		// For French (default), we show everything unless specifically filtered out,
		// but typically the default view is the "French" view.
		// If we wanted to be strict about "French only", we could check for french_title,
		// but traditionally the main collection is French.

		if (conditions.length > 0) {
			query.$and = conditions;
		}

		const skip = (pageNumber - 1) * limit;
		const total = await db.collection('sermons').countDocuments(query);

		const [requestedProperty, order] = orderBy.split(/[: ,]/);
		const requestedPropertyAllowed = sermonSortFields.has(requestedProperty);
		let property = requestedPropertyAllowed ? requestedProperty : 'iso_date';
		if (property === 'french_title') property = languageFields.title;
		if (property === 'duration') property = languageFields.duration;
		const sort: Sort = {
			[property]: requestedPropertyAllowed && order === 'asc' ? 1 : -1
		};

		const data = await db
			.collection('sermons')
			.find(query)
			.project({ library_search: 0 })
			.sort(sort)
			.skip(skip)
			.limit(limit)
			.toArray();

		return {
			data: data.map((doc) => serializeDocument<Sermon>(doc)),
			total
		};
	} catch (error) {
		console.error('[DB] Error in querySermons:', error);
		throw error;
	}
}

/** Distinct authors that actually have at least one sermon in the DB.
 *  Used by the Prédications page to hide filter buttons for authors with
 *  no curated sermons — avoids the misleading "Aucun sermon trouvé" state. */
export async function getSermonAuthors(): Promise<string[]> {
	try {
		const db = await getDb();
		const authors = await db.collection('sermons').distinct('author', {
			author: { $ne: null, $nin: ['', undefined] }
		});
		return (authors as string[])
			.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
			.sort((a, b) => a.localeCompare(b, 'fr'));
	} catch (error) {
		console.error('[DB] Error in getSermonAuthors:', error);
		return [];
	}
}

export async function getSermonYears(): Promise<string[]> {
	try {
		const db = await getDb();
		const dates = await db.collection('sermons').distinct('iso_date', {
			iso_date: { $ne: null, $nin: ['', undefined] }
		});

		const years = new Set<string>();
		(dates as string[]).forEach((date) => {
			if (date && date.length >= 4) {
				years.add(date.substring(0, 4));
			}
		});

		return Array.from(years).sort((a, b) => b.localeCompare(a));
	} catch (error) {
		console.error('[DB] Error in getSermonYears:', error);
		throw error;
	}
}

const literatureSortFields = new Set(['release_date', 'title', 'author']);

export async function queryLiterature(options: {
	author?: string;
	search?: string;
	type?: string;
	language?: string;
	source?: string;
	limit?: number;
	pageNumber?: number;
	orderBy?: string;
}): Promise<{ data: Literature[]; total: number }> {
	const {
		author,
		search,
		type,
		language,
		source,
		limit = 20,
		pageNumber = 1,
		orderBy = 'release_date:desc'
	} = options;
	pageLimit.parse(limit);
	pageSchema.parse(pageNumber);
	searchText.optional().parse(author);
	searchText.optional().parse(source);
	searchText.optional().parse(language);

	try {
		const db = await getDb();
		const query: Filter<Document> = {};
		const conditions: Filter<Document>[] = [];

		if (author && author !== 'All' && author !== 'Tous') {
			conditions.push({ author: author });
		}

		if (type && type !== 'All' && type !== 'Tous' && type !== 'Tout') {
			conditions.push({ type: { $regex: new RegExp(`^${literalSearch.parse(type)}$`, 'i') } });
		}

		if (search && search.trim()) {
			const escaped = literalSearch.parse(search);
			conditions.push({
				$or: [
					{ title: { $regex: escaped, $options: 'i' } },
					{ description: { $regex: escaped, $options: 'i' } },
					{ 'parts.title': { $regex: escaped, $options: 'i' } },
					{ 'parts.code': { $regex: escaped, $options: 'i' } }
				]
			});
		}

		if (source && source !== 'All' && source !== 'Tous' && source !== 'Tout') {
			conditions.push({ source: source });
		}

		if (language && language !== 'All') {
			if (language === 'french') {
				conditions.push({
					$or: [{ language: 'french' }, { language: { $exists: false } }]
				});
			} else {
				conditions.push({ language: language });
			}
		}

		if (conditions.length > 0) {
			query.$and = conditions;
		}

		const [requestedProperty, order] = orderBy.split(/[: ,]/);
		const property = literatureSortFields.has(requestedProperty)
			? requestedProperty
			: 'release_date';
		const sort: Sort = {
			[property]: property === requestedProperty && order === 'asc' ? 1 : -1
		};

		const skip = (pageNumber - 1) * limit;
		const [total, data] = await Promise.all([
			db.collection('literature').countDocuments(query),
			db
				.collection('literature')
				.find(query)
				.project({ library_search: 0 })
				.sort(sort)
				.skip(skip)
				.limit(limit)
				.toArray()
		]);

		return {
			data: data.map((doc) => ({
				...serializeDocument<Literature>(doc),
				parts: doc.parts ?? []
			})),
			total
		};
	} catch (error) {
		console.error('[DB] Error in queryLiterature:', error);
		throw error;
	}
}
