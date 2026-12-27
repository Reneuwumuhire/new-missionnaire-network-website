import { z } from 'zod';
import { objectIdString } from '$lib/server/mongo-input';
import { error } from '@sveltejs/kit';
import {
	getStudioAuthorization,
	revokeStudioAuthorization,
	createStudioScheduledLive,
	getBroadcastAdminState,
	getScheduledLiveById,
	listStudioPreviousLives,
	listStudioScheduledLives,
	setBroadcastAdminState,
	setStudioScheduledLiveStatus,
	updateStudioLiveSubtitles,
	updateStudioLiveWorkflow
} from '../../../../db/collections';
import { presignUpload, s3Url } from '$lib/server/s3';

const studioLiveBody = z.object({
	action: z.string().max(2048).optional(),
	title: z.string().max(2048).optional(),
	scheduledAt: z.string().max(2048).optional(),
	description: z.string().max(10000).nullish(),
	youtubeUrl: z.string().max(2048).nullish(),
	thumbnailUrl: z.string().max(2048).nullish(),
	thumbnailKey: z.string().max(2048).nullish(),
	subtitleUrl: z.string().max(2048).nullish(),
	subtitleKey: z.string().max(2048).nullish(),
	subtitleFilename: z.string().max(2048).nullish(),
	filename: z.string().max(2048).optional(),
	contentType: z.string().max(2048).optional(),
	subtitleTimingLanguage: z.string().max(2048).nullish(),
	announce: z.boolean().optional(),
	reminderEnabled: z.boolean().optional(),
	notifyOnStart: z.boolean().optional(),
	paused: z.boolean().optional(),
	size: z.number().optional(),
	positionMs: z.number().optional(),
	offsetMs: z.number().optional(),
	atEpochMs: z.number().optional(),
	sermonStartMs: z.number().nullish(),
	sermonEndMs: z.number().nullish(),
	sessionId: objectIdString.optional(),
	subtitleMode: z.enum(['broadcast', 'armed']).optional(),
	serviceType: z.enum(['prepared', 'live']).optional(),
	phase: z.enum(['ready', 'opening', 'sermon', 'closing', 'complete']).optional()
});
const pairingCode = z.guid();

async function authorized(request: Request): Promise<{ email: string; name: string }> {
	const code = pairingCode.safeParse(
		request.headers.get('authorization')?.replace(/^Bearer\s+/, '')
	).data;
	if (!code) error(401, 'Invalid Studio authorization');
	const authorization = await getStudioAuthorization(code);
	if (!authorization) throw error(401, 'Authorize Studio in the admin app first');
	return authorization;
}

function defaultTitle(template: string | null): string {
	const date = new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Europe/Berlin',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	}).format(new Date());
	const value = template?.trim() || '{date} Missionnaire Network Live audio';
	return value.includes('{date}') ? value.replaceAll('{date}', date) : `${date} ${value}`;
}

function validSubtitleUpload(key?: string | null, url?: string | null): boolean {
	if (typeof key !== 'string' || typeof url !== 'string' || !key.startsWith('subtitles/'))
		return false;
	try {
		const parsed = new URL(url);
		const encodedKey = key.split('/').map(encodeURIComponent).join('/');
		return (
			parsed.protocol === 'https:' &&
			/^[a-z0-9.-]+\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/i.test(parsed.hostname) &&
			parsed.pathname === `/${encodedKey}`
		);
	} catch {
		return false;
	}
}

export async function POST({ request, url, fetch }) {
	const serverReceivedAtMs = Date.now();
	const parsed = studioLiveBody.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, 'Invalid Studio request');
	const body = parsed.data;
	if (body.action === 'logout') {
		const code = pairingCode.safeParse(
			request.headers.get('authorization')?.replace(/^Bearer\s+/, '')
		).data;
		if (code) await revokeStudioAuthorization(code);
		return Response.json({ ok: true });
	}
	const operator = await authorized(request);
	if (body.action === 'list') {
		const [sessions, previousSessions, recoverySession] = await Promise.all([
			listStudioScheduledLives(),
			listStudioPreviousLives(),
			body.sessionId ? getScheduledLiveById(body.sessionId) : null
		]);
		return Response.json({
			operator,
			sessions,
			previousSessions,
			recoverySession:
				recoverySession?.is_test && recoverySession.created_by !== operator.email
					? null
					: recoverySession,
			serverReceivedAtMs,
			serverSentAtMs: Date.now()
		});
	}
	if (body.action === 'presign-thumbnail') {
		const ext = (
			{
				'image/jpeg': 'jpg',
				'image/png': 'png',
				'image/webp': 'webp',
				'image/gif': 'gif'
			} as Record<string, string>
		)[body.contentType ?? ''];
		if (!ext || !body.size || body.size > 5 * 1024 * 1024)
			throw error(400, 'Thumbnail must be a JPEG, PNG, WebP or GIF under 5 MB');
		const key = `broadcast-thumbnails/${Date.now()}-${crypto.randomUUID()}.${ext}`;
		return Response.json({
			uploadUrl: await presignUpload(key, body.contentType as string),
			key,
			publicUrl: s3Url(key)
		});
	}
	if (body.action === 'presign-subtitle') {
		if (!body.filename?.toLowerCase().endsWith('.srt') || !body.size || body.size > 2 * 1024 * 1024)
			throw error(400, 'Subtitle must be an .srt file under 2 MB');
		const key = `subtitles/${Date.now()}-${crypto.randomUUID()}.srt`;
		return Response.json({
			uploadUrl: await presignUpload(key, 'text/plain; charset=utf-8'),
			key,
			publicUrl: s3Url(key),
			contentType: 'text/plain; charset=utf-8'
		});
	}
	if (body.action === 'create') {
		const title = body.title?.trim();
		if (!title || title.length > 160) throw error(400, 'A session title is required');
		const scheduledAt = body.scheduledAt ? new Date(body.scheduledAt) : new Date();
		if (Number.isNaN(scheduledAt.getTime())) throw error(400, 'Invalid scheduled time');
		const session = await createStudioScheduledLive({
			title,
			scheduledAt,
			createdBy: operator.email,
			description: body.description?.trim() || null,
			youtubeUrl: body.youtubeUrl?.trim() || null,
			thumbnailUrl: body.thumbnailUrl ?? null,
			thumbnailKey: body.thumbnailKey ?? null,
			subtitleUrl: body.subtitleUrl ?? null,
			subtitleKey: body.subtitleKey ?? null,
			subtitleFilename: body.subtitleFilename ?? null,
			serviceType: body.serviceType === 'live' ? 'live' : 'prepared',
			announce: body.announce === true,
			reminderEnabled: body.reminderEnabled === true,
			notifyOnStart: body.notifyOnStart === true
		});
		return Response.json({ session });
	}
	if (body.action === 'quick-test') {
		const current = await getBroadcastAdminState();
		const accessToken = crypto.randomUUID();
		const session = await createStudioScheduledLive({
			title: defaultTitle(current.default_title),
			scheduledAt: new Date(),
			createdBy: operator.email,
			description: current.default_description,
			youtubeUrl: current.default_youtube_url,
			thumbnailUrl: current.default_thumbnail_url,
			thumbnailKey: current.default_thumbnail_s3_key,
			announce: false,
			reminderEnabled: false,
			testAccessToken: accessToken
		});
		return Response.json({
			session,
			watchUrl: new URL(
				`/live/${session.slug}?test=${encodeURIComponent(accessToken)}`,
				url.origin
			).toString()
		});
	}
	if (!body.sessionId) throw error(400, 'sessionId required');
	if (body.action === 'load-subtitles') {
		const session = await getScheduledLiveById(body.sessionId);
		if (!session || (session.is_test && session.created_by !== operator.email)) {
			throw error(404, 'Session not found');
		}
		const key = session.subtitle_srt_s3_key;
		const subtitleUrl = session.subtitle_srt_url;
		if (!validSubtitleUpload(key, subtitleUrl)) throw error(404, 'No scheduled SRT file');
		const upstream = await fetch(subtitleUrl!, { redirect: 'error' });
		if (!upstream.ok) throw error(502, 'Subtitle file unavailable');
		const maxSize = 2 * 1024 * 1024;
		if (Number(upstream.headers.get('content-length')) > maxSize)
			throw error(413, 'Subtitle file is too large');
		const buffer = await upstream.arrayBuffer();
		if (buffer.byteLength > maxSize) throw error(413, 'Subtitle file is too large');
		return Response.json({
			text: new TextDecoder().decode(buffer),
			url: subtitleUrl,
			key,
			filename: session.subtitle_filename || 'studio.srt'
		});
	}
	if (body.action === 'workflow') {
		const session = await getScheduledLiveById(body.sessionId);
		if (!session || (session.is_test && session.created_by !== operator.email)) {
			error(404, 'Session not found');
		}
		if (!body.phase) {
			throw error(400, 'Invalid service phase');
		}
		await updateStudioLiveWorkflow(body.sessionId, {
			active_phase: body.phase,
			sermon_start_ms:
				typeof body.sermonStartMs === 'number' ? Math.max(0, Math.round(body.sermonStartMs)) : null,
			sermon_end_ms:
				typeof body.sermonEndMs === 'number' ? Math.max(0, Math.round(body.sermonEndMs)) : null,
			subtitle_timing_language: body.subtitleTimingLanguage?.slice(0, 80) || null
		});
		return Response.json({ ok: true });
	}
	if (body.action === 'attach-subtitles') {
		const current = await getBroadcastAdminState(true);
		if (current.is_test && current.started_by !== operator.email) error(404, 'Session not found');
		if (!current.is_live || current.scheduled_live_id !== body.sessionId) {
			throw error(409, 'This session is not live');
		}
		if (!validSubtitleUpload(body.subtitleKey, body.subtitleUrl)) {
			throw error(400, 'Invalid subtitle upload');
		}
		if (current.subtitle_srt_s3_key === body.subtitleKey) return Response.json({ ok: true });
		if (
			!(await updateStudioLiveSubtitles(body.sessionId, {
				subtitle_srt_url: body.subtitleUrl!,
				subtitle_srt_s3_key: body.subtitleKey!,
				subtitle_filename: body.subtitleFilename?.slice(0, 255) || 'studio.srt',
				subtitle_anchor_epoch_ms: null,
				subtitle_offset_ms: 0
			}))
		)
			throw error(409, 'This session is no longer live');
		if (
			!(await setBroadcastAdminState(
				{
					subtitle_srt_url: body.subtitleUrl!,
					subtitle_srt_s3_key: body.subtitleKey!,
					subtitle_anchor_epoch_ms: null,
					subtitle_offset_ms: 0,
					subtitle_paused_position_ms: null
				},
				{ is_live: true, scheduled_live_id: body.sessionId, started_at: current.started_at }
			))
		)
			throw error(409, 'This session is no longer live');
		return Response.json({ ok: true });
	}
	if (body.action === 'hide-subtitles') {
		const current = await getBroadcastAdminState(true);
		if (current.is_test && current.started_by !== operator.email) error(404, 'Session not found');
		if (!current.is_live || current.scheduled_live_id !== body.sessionId) {
			throw error(409, 'This session is not live');
		}
		if (!(await updateStudioLiveSubtitles(body.sessionId, { subtitle_anchor_epoch_ms: null })))
			throw error(409, 'This session is no longer live');
		const timeline = current.subtitle_timeline.slice(-199);
		const active = timeline.at(-1);
		const requestedEnd = Number(body.atEpochMs ?? Date.now());
		const endedAt =
			Number.isFinite(requestedEnd) && Math.abs(requestedEnd - Date.now()) <= 60_000
				? requestedEnd
				: Date.now();
		if (active && active.toEpochMs === null)
			active.toEpochMs = Math.max(active.fromEpochMs, endedAt);
		if (
			!(await setBroadcastAdminState(
				{
					subtitle_anchor_epoch_ms: null,
					subtitle_paused_position_ms: null,
					subtitle_timeline: timeline
				},
				{ is_live: true, scheduled_live_id: body.sessionId, started_at: current.started_at }
			))
		)
			throw error(409, 'This session is no longer live');
		return Response.json({ ok: true });
	}
	if (body.action === 'sync-subtitles') {
		const current = await getBroadcastAdminState(true);
		if (current.is_test && current.started_by !== operator.email) error(404, 'Session not found');
		if (!current.is_live || current.scheduled_live_id !== body.sessionId) {
			throw error(409, 'This session is not live');
		}
		const positionMs = Number(body.positionMs);
		const offsetMs = Number(body.offsetMs ?? 0);
		if (!Number.isFinite(positionMs) || positionMs < 0 || positionMs > 24 * 60 * 60 * 1000) {
			throw error(400, 'Invalid subtitle position');
		}
		if (!Number.isFinite(offsetMs) || Math.abs(offsetMs) > 30 * 60 * 1000) {
			throw error(400, 'Invalid subtitle offset');
		}

		const attached = Boolean(body.subtitleKey || body.subtitleUrl);
		if (attached) {
			if (!validSubtitleUpload(body.subtitleKey, body.subtitleUrl)) {
				throw error(400, 'Invalid subtitle upload');
			}
		} else if (!current.subtitle_srt_s3_key) {
			throw error(400, 'Attach an .srt file first');
		}
		const at = Number(body.atEpochMs ?? Date.now());
		const clickedAt = Number.isFinite(at) && Math.abs(at - Date.now()) <= 60_000 ? at : Date.now();
		const paused = body.paused === true;
		const anchorEpochMs = Math.round(clickedAt - positionMs);
		const pausedPositionMs = paused ? Math.max(0, Math.round(positionMs + offsetMs)) : null;
		const timeline = current.subtitle_timeline.slice(-199);
		const previous = timeline.at(-1);
		if (previous && previous.toEpochMs === null)
			previous.toEpochMs = Math.max(previous.fromEpochMs, clickedAt);
		timeline.push({
			fromEpochMs: clickedAt,
			toEpochMs: null,
			url: attached ? body.subtitleUrl! : current.subtitle_srt_url!,
			anchorEpochMs,
			offsetMs: Math.round(offsetMs),
			pausedPositionMs
		});
		if (
			!(await updateStudioLiveSubtitles(body.sessionId, {
				...(attached
					? {
							subtitle_srt_url: body.subtitleUrl!,
							subtitle_srt_s3_key: body.subtitleKey!,
							subtitle_filename: body.subtitleFilename?.slice(0, 255) || 'studio.srt'
						}
					: {}),
				subtitle_anchor_epoch_ms: anchorEpochMs,
				subtitle_offset_ms: Math.round(offsetMs)
			}))
		)
			throw error(409, 'This session is no longer live');
		// Make the proxy lookup valid before exposing the key to listeners.
		if (
			!(await setBroadcastAdminState(
				{
					...(attached
						? {
								subtitle_srt_url: body.subtitleUrl!,
								subtitle_srt_s3_key: body.subtitleKey!
							}
						: {}),
					subtitle_anchor_epoch_ms: anchorEpochMs,
					subtitle_offset_ms: Math.round(offsetMs),
					subtitle_paused_position_ms: pausedPositionMs,
					subtitle_timeline: timeline
				},
				{ is_live: true, scheduled_live_id: body.sessionId, started_at: current.started_at }
			))
		)
			throw error(409, 'This session is no longer live');
		return Response.json({ ok: true, anchorEpochMs, offsetMs, pausedPositionMs });
	}
	if (body.action === 'session-status' || body.action === 'start' || body.action === 'end') {
		const session = await getScheduledLiveById(body.sessionId);
		if (!session || (session.is_test && session.created_by !== operator.email)) {
			error(404, 'Session not found');
		}
		const current = await getBroadcastAdminState(true);
		const active = current.is_live && current.scheduled_live_id === session._id;
		if (active && current.is_test && current.started_by !== operator.email) {
			throw error(404, 'Session not found');
		}
		if (body.action === 'session-status') {
			return Response.json({
				active,
				startedAt: active ? current.started_at : null,
				status: session.status
			});
		}
		if (body.action === 'end') {
			const endedAt = new Date().toISOString();
			if (
				active &&
				!(await setBroadcastAdminState(
					{
						is_live: false,
						ended_at: endedAt,
						notification_pending: false,
						is_test: false,
						subtitle_paused_position_ms: null
					},
					{ is_live: true, scheduled_live_id: session._id, started_at: current.started_at }
				))
			) {
				throw error(409, 'The live session changed. Check its status and try again.');
			}
			if (session.status === 'live')
				await setStudioScheduledLiveStatus(session._id, 'ended', endedAt);
			return Response.json({ ok: true, endedAt });
		}
		const watchPath = `/live/${session.slug}`;
		if (active) return Response.json({ ok: true, startedAt: current.started_at, watchPath });
		if (current.is_live) throw error(409, 'Another session is already live');
		// An interrupted start can leave the schedule marked live before the gate opens.
		const interruptedStart = session.status === 'live' && current.scheduled_live_id !== session._id;
		const startedAt = (interruptedStart && session.live_started_at) || new Date().toISOString();
		if (
			!interruptedStart &&
			(session.status !== 'scheduled' ||
				!(await setStudioScheduledLiveStatus(session._id, 'live', startedAt)))
		) {
			throw error(409, 'Session is no longer available');
		}
		// A transcript attached while scheduling should work without a second
		// admin-side edit. Opening the public gate is SRT 00:00 for that file;
		// Studio's live/media sync can replace this anchor immediately when the
		// operator has chosen a different cue or is following recorded media.
		const subtitleAnchorEpochMs =
			session.subtitle_srt_s3_key && body.subtitleMode !== 'armed'
				? new Date(startedAt).getTime()
				: null;
		if (subtitleAnchorEpochMs !== null) {
			await updateStudioLiveSubtitles(session._id, {
				subtitle_anchor_epoch_ms: subtitleAnchorEpochMs,
				subtitle_offset_ms: 0
			});
		}
		if (
			!(await setBroadcastAdminState(
				{
					is_live: true,
					started_at: startedAt,
					ended_at: null,
					started_by: operator.email,
					started_by_name: operator.name,
					icecast_offline_since: null,
					is_test: Boolean(session.is_test),
					// Test links are deliberately unlisted and silent: no subscriber push
					// may be sent merely because an operator is checking the signal.
					notification_pending: !session.is_test && session.notify_on_start === true,
					title: session.title,
					description: session.description,
					thumbnail_url: session.thumbnail_url,
					thumbnail_s3_key: session.thumbnail_s3_key,
					youtube_url: session.youtube_url ?? null,
					scheduled_live_id: session._id,
					scheduled_live_slug: session.slug,
					subtitle_srt_url: session.subtitle_srt_url,
					subtitle_srt_s3_key: session.subtitle_srt_s3_key,
					subtitle_anchor_epoch_ms: subtitleAnchorEpochMs,
					subtitle_offset_ms: 0,
					subtitle_paused_position_ms: null,
					subtitle_timeline: []
				},
				{ is_live: false }
			))
		)
			throw error(409, 'Another session is already live');
		return Response.json({ ok: true, startedAt, watchPath });
	}

	throw error(400, 'Unknown action');
}
