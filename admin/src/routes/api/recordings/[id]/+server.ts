import { verifyAdminSession } from '$lib/server/admin-session';
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { canDeleteRecordings, getPermissions } from '$lib/models/admin-user';
import { MAX_SUBTITLE_OFFSET_MS } from '$lib/models/recording';
import {
	deleteRecording,
	getRecordingById,
	isThumbnailS3KeyReferenced,
	logAudit,
	updateRecording
} from '../../../../db/collections';
import { deleteObject, getS3Url, updateDownloadFilename } from '$lib/server/s3';
import { parseSubtitleTriple } from '$lib/server/scheduled-live-validation';
import {
	ensureVideoForRecording,
	extractYoutubeVideoId,
	getFirstTranscriptPdfForVideo
} from '$lib/server/video-sync';

const MAX_TITLE_LEN = 200;
const MAX_DESCRIPTION_LEN = 2000;

export const PATCH: RequestHandler = async ({ params, request, getClientAddress, cookies }) => {
	const adminUser = await verifyAdminSession(cookies);
	if (!getPermissions(adminUser).can_manage_recordings) throw error(403, 'Accès refusé');

	const { id } = params;
	if (!id) throw error(400, 'ID manquant');

	const body = (await request.json()) as {
		title?: unknown;
		published?: unknown;
		description?: unknown;
		thumbnail_url?: unknown;
		thumbnail_s3_key?: unknown;
		youtube_url?: unknown;
		transcript_pdf_id?: unknown;
		transcript_print_pdf_url?: unknown;
		subtitle_srt_url?: unknown;
		subtitle_srt_s3_key?: unknown;
		subtitle_filename?: unknown;
		subtitle_offset_into_recording_ms?: unknown;
		subtitles_hidden?: unknown;
		french_audio_s3_url?: unknown;
		original_audio_language?: unknown;
	};
	const updates: {
		title?: string;
		published?: boolean;
		description?: string | null;
		thumbnail_url?: string | null;
		thumbnail_s3_key?: string | null;
		source_video_id?: string | null;
		transcript_pdf_id?: string | null;
		transcript_print_pdf_url?: string | null;
		subtitle_srt_url?: string | null;
		subtitle_srt_s3_key?: string | null;
		subtitle_filename?: string | null;
		subtitle_offset_into_recording_ms?: number | null;
		subtitles_hidden?: boolean;
		french_audio_s3_key?: string | null;
		french_audio_s3_url?: string | null;
		french_audio_size_bytes?: number | null;
		french_audio_duration_sec?: number | null;
		original_audio_language?: string;
	} = {};
	let nextSourceVideoId: string | null | undefined;

	if (typeof body.title === 'string' && body.title.trim()) {
		const trimmed = body.title.trim();
		if (trimmed.length > MAX_TITLE_LEN) {
			throw error(400, `Titre trop long (max ${MAX_TITLE_LEN} caractères)`);
		}
		updates.title = trimmed;
	}

	if (typeof body.published === 'boolean') updates.published = body.published;

	if ('description' in body) {
		if (body.description === null || body.description === '') {
			updates.description = null;
		} else if (typeof body.description === 'string') {
			const normalized = body.description.replaceAll('\r\n', '\n').trim();
			if (normalized.length > MAX_DESCRIPTION_LEN) {
				throw error(400, `Description trop longue (max ${MAX_DESCRIPTION_LEN} caractères)`);
			}
			updates.description = normalized || null;
		} else {
			throw error(400, 'Description invalide');
		}
	}

	if ('youtube_url' in body) {
		if (body.youtube_url === null || body.youtube_url === '') {
			updates.source_video_id = null;
		} else if (typeof body.youtube_url === 'string') {
			const videoId = extractYoutubeVideoId(body.youtube_url);
			if (!videoId) throw error(400, 'URL YouTube invalide');
			updates.source_video_id = videoId;
			nextSourceVideoId = videoId;
		} else {
			throw error(400, 'URL YouTube invalide');
		}
	}

	if ('thumbnail_url' in body || 'thumbnail_s3_key' in body) {
		if (body.thumbnail_url === null && body.thumbnail_s3_key === null) {
			updates.thumbnail_url = null;
			updates.thumbnail_s3_key = null;
		} else if (
			typeof body.thumbnail_url === 'string' &&
			typeof body.thumbnail_s3_key === 'string' &&
			body.thumbnail_url.startsWith('https://') &&
			body.thumbnail_s3_key.startsWith('broadcast-thumbnails/')
		) {
			updates.thumbnail_url = body.thumbnail_url;
			updates.thumbnail_s3_key = body.thumbnail_s3_key;
		} else {
			throw error(400, 'Données de vignette invalides');
		}
	}

	// ── Replay subtitles (attach/replace/remove/resync/hide) ──────────────
	// Attach or replace: the triple (url + subtitles/ key + filename) must come
	// together. Remove: explicit nulls for both url and key. parseSubtitleTriple
	// returns all-null for the remove case and validated values otherwise.
	if ('subtitle_srt_s3_key' in body || 'subtitle_srt_url' in body) {
		const isRemove = body.subtitle_srt_url === null && body.subtitle_srt_s3_key === null;
		if (isRemove) {
			updates.subtitle_srt_url = null;
			updates.subtitle_srt_s3_key = null;
			updates.subtitle_filename = null;
			updates.subtitle_offset_into_recording_ms = null;
		} else {
			const triple = parseSubtitleTriple(
				body.subtitle_srt_url,
				body.subtitle_srt_s3_key,
				body.subtitle_filename
			);
			if (!triple.subtitle_srt_url || !triple.subtitle_srt_s3_key) {
				throw error(400, 'Fichier .srt invalide');
			}
			updates.subtitle_srt_url = triple.subtitle_srt_url;
			updates.subtitle_srt_s3_key = triple.subtitle_srt_s3_key;
			updates.subtitle_filename = triple.subtitle_filename;
		}
	}

	// Sync point: ms into the recording where SRT 00:00 sits (may be negative).
	if ('subtitle_offset_into_recording_ms' in body) {
		if (body.subtitle_offset_into_recording_ms === null) {
			updates.subtitle_offset_into_recording_ms = null;
		} else if (typeof body.subtitle_offset_into_recording_ms === 'number') {
			const value = Math.round(body.subtitle_offset_into_recording_ms);
			if (!Number.isFinite(value) || Math.abs(value) > MAX_SUBTITLE_OFFSET_MS) {
				throw error(400, 'Décalage de sous-titres invalide');
			}
			updates.subtitle_offset_into_recording_ms = value;
		} else {
			throw error(400, 'Décalage de sous-titres invalide');
		}
	}

	if (typeof body.subtitles_hidden === 'boolean') {
		updates.subtitles_hidden = body.subtitles_hidden;
	}

	// Language of the original/primary audio (labels the replay version switch).
	if (typeof body.original_audio_language === 'string') {
		const allowed = new Set(['rw', 'fr', 'en']);
		if (!allowed.has(body.original_audio_language)) {
			throw error(400, 'Langue audio invalide');
		}
		updates.original_audio_language = body.original_audio_language;
	}

	// Remove the French audio version (attach/replace goes through the audio
	// finalize endpoint; only explicit removal is handled here).
	if (body.french_audio_s3_url === null) {
		updates.french_audio_s3_key = null;
		updates.french_audio_s3_url = null;
		updates.french_audio_size_bytes = null;
		updates.french_audio_duration_sec = null;
	}

	if (Object.hasOwn(body, 'transcript_print_pdf_url')) {
		const value = body.transcript_print_pdf_url;
		const prefix = getS3Url('pdf/');
		if (
			value !== null &&
			(typeof value !== 'string' ||
				!value.startsWith(prefix) ||
				!/^\d{4}\/\d{2}\/recording\/[a-f0-9-]{36}\/[^/?#]+\.pdf$/i.test(value.slice(prefix.length)))
		) {
			throw error(400, 'Le PDF imprimable est invalide');
		}
		updates.transcript_print_pdf_url = value;
	}

	// `transcript_pdf_id: 'none'` (detach) is applied further below, after the
	// YouTube auto-attach so a deliberate detach wins — so it isn't in `updates`
	// yet. Exempt it here, otherwise a detach-only request looks empty and 400s.
	if (Object.keys(updates).length === 0 && body.transcript_pdf_id !== 'none') {
		throw error(400, 'Aucune modification valide');
	}

	let currentRecording = null as Awaited<ReturnType<typeof getRecordingById>>;
	async function loadCurrentRecording() {
		currentRecording ??= await getRecordingById(id);
		if (!currentRecording) throw error(404, 'Enregistrement introuvable');
		return currentRecording;
	}

	// If replacing or removing the thumbnail, delete the previous S3 object.
	const isThumbnailChange = 'thumbnail_s3_key' in updates;
	let oldThumbnailKey: string | null = null;
	if (isThumbnailChange) {
		const current = await loadCurrentRecording();
		oldThumbnailKey = current?.thumbnail_s3_key ?? null;
	}

	const isSubtitleChange = 'subtitle_srt_s3_key' in updates;
	let oldSubtitleKey: string | null = null;
	if (isSubtitleChange) {
		const current = await loadCurrentRecording();
		oldSubtitleKey = current?.subtitle_srt_s3_key ?? null;
	}

	const isFrenchAudioRemoval = updates.french_audio_s3_url === null;
	let oldFrenchAudioKey: string | null = null;
	if (isFrenchAudioRemoval) {
		const current = await loadCurrentRecording();
		oldFrenchAudioKey = current?.french_audio_s3_key ?? null;
	}

	if (nextSourceVideoId) {
		const current = await loadCurrentRecording();
		const { videoObjectId } = await ensureVideoForRecording({
			videoId: nextSourceVideoId,
			title: updates.title ?? current.title,
			description: Object.hasOwn(updates, 'description')
				? (updates.description ?? null)
				: current.description,
			thumbnailUrl: updates.thumbnail_url ?? current.thumbnail_url,
			startedAt: current.started_at,
			durationSec: current.duration_sec
		});
		const existingTranscript = await getFirstTranscriptPdfForVideo(videoObjectId);
		updates.transcript_pdf_id = existingTranscript?._id ?? null;
	}

	// Explicit transcript detach. 'none' is a sentinel (not a valid ObjectId)
	// that both transcript resolvers treat as "no PDF, and don't fall back to
	// the date-based auto-match" — that auto-match is exactly what attaches a
	// wrong same-day PDF in the first place, so plain null wouldn't stick.
	// Applied after the youtube_url block so a deliberate detach wins.
	if (body.transcript_pdf_id === 'none') {
		updates.transcript_pdf_id = 'none';
	}

	const ok = await updateRecording(id, updates);
	if (!ok) throw error(404, 'Enregistrement introuvable');

	if (isThumbnailChange && oldThumbnailKey && oldThumbnailKey !== updates.thumbnail_s3_key) {
		// The same `broadcast-thumbnails/...` key is typically shared across
		// every recording snapshotted from the same default — and may also
		// match the live or default broadcast thumbnail. Only delete if this
		// row was the last reference. We exclude the current id because
		// updateRecording above has already overwritten it, but `excludeRecordingId`
		// keeps the helper correct if the call order ever changes.
		const stillReferenced = await isThumbnailS3KeyReferenced(oldThumbnailKey, {
			excludeRecordingId: id
		});
		if (!stillReferenced) {
			deleteObject(oldThumbnailKey).catch((err) =>
				console.error('[recordings/patch] old thumbnail delete failed:', err)
			);
		}
	}

	// Replaced or removed SRT — drop the old object. Subtitle keys are unique
	// per recording (presigned with a fresh name), so no shared-reference check.
	if (
		isSubtitleChange &&
		oldSubtitleKey &&
		oldSubtitleKey.startsWith('subtitles/') &&
		oldSubtitleKey !== updates.subtitle_srt_s3_key
	) {
		deleteObject(oldSubtitleKey).catch((err) =>
			console.error('[recordings/patch] old subtitle delete failed:', err)
		);
	}

	if (isFrenchAudioRemoval && oldFrenchAudioKey) {
		deleteObject(oldFrenchAudioKey).catch((err) =>
			console.error('[recordings/patch] French audio delete failed:', err)
		);
	}

	// When the title changes, rewrite the S3 Content-Disposition so future
	// downloads use the new name. Done asynchronously — admins shouldn't wait
	// for S3, and a failure here doesn't invalidate the DB update.
	if (updates.title) {
		const current = await getRecordingById(id);
		if (current?.s3_key) {
			updateDownloadFilename(current.s3_key, updates.title).catch((err) =>
				console.error('[recordings/patch] Content-Disposition update failed:', err)
			);
		}
	}

	await logAudit({
		user_id: adminUser.email,
		user_email: adminUser.email,
		action: 'update',
		target_collection: 'recordings',
		target_id: id,
		changes: Object.fromEntries(
			Object.entries(updates).map(([k, v]) => [k, { old: null, new: v }])
		),
		ip_address: getClientAddress()
	});

	return json({ ok: true });
};

export const DELETE: RequestHandler = async ({ params, getClientAddress, cookies }) => {
	const adminUser = await verifyAdminSession(cookies);
	if (!canDeleteRecordings(adminUser)) {
		throw error(403, "Vous n'avez pas la permission de supprimer des enregistrements");
	}

	const { id } = params;
	if (!id) throw error(400, 'ID manquant');

	const doc = await getRecordingById(id);
	if (!doc) throw error(404, 'Enregistrement introuvable');

	if (doc.s3_key) {
		try {
			await deleteObject(doc.s3_key);
		} catch (err) {
			console.error('[recordings/delete] S3 delete failed', err);
			throw error(502, 'Suppression S3 impossible — réessayez plus tard');
		}
	}

	await deleteRecording(id);

	await logAudit({
		user_id: adminUser.email,
		user_email: adminUser.email,
		action: 'delete',
		target_collection: 'recordings',
		target_id: id,
		ip_address: getClientAddress()
	});

	return json({ ok: true });
};
