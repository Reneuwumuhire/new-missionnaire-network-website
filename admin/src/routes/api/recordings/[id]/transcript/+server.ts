import { verifyAdminSession } from '$lib/server/admin-session';
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getPermissions } from '$lib/models/admin-user';
import { getRecordingById } from '../../../../../db/collections';
import { duplicateVideoTitle, getTranscriptPdfForRecording } from '$lib/server/video-sync';

export const GET: RequestHandler = async ({ params, cookies }) => {
	const adminUser = await verifyAdminSession(cookies);
	if (!getPermissions(adminUser).can_manage_recordings) throw error(403, 'Accès refusé');

	const recording = await getRecordingById(params.id);
	if (!recording) throw error(404, 'Enregistrement introuvable');

	const transcript = await getTranscriptPdfForRecording(recording);
	const duplicate = recording.source_video_id
		? await duplicateVideoTitle(recording.source_video_id, params.id)
		: null;
	return json({ data: transcript, duplicate });
};
