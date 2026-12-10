import { error } from '@sveltejs/kit';
import { ObjectId } from 'mongodb';
import { ewaldTranscriptMetadata, ewaldTranscriptPattern } from '$lib/utils/ewaldTranscript';
import { transcriptTitle } from '$lib/utils/transcriptTitle';
import { pageMeta, shareDescription } from '$lib/seo';
import { objectIdString } from '$lib/server/mongo-input';
import { getReplayIdForTranscript } from '$lib/server/recordings';
import { getEwaldTranscriptPages } from '$lib/server/transcriptions';
import { getDb } from '../../../db/mongo';
import type { PDF } from '../../../core/model/pdf';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
	const id = objectIdString.safeParse(params.id);
	if (!id.success) error(404);

	const db = await getDb();
	const transcriptId = new ObjectId(id.data);
	const transcript = await db
		.collection<Omit<PDF, '_id'> & { recordingId?: ObjectId | string }>('pdfs')
		.findOne(
			{ _id: transcriptId },
			{ projection: { filename: 1, url: 1, size: 1, publishedOn: 1, videoId: 1, recordingId: 1 } }
		);
	if (!transcript) error(404);

	const videoId = objectIdString.safeParse(String(transcript.videoId ?? ''));
	const isEwaldTranscript = new RegExp(ewaldTranscriptPattern, 'iu').test(transcript.filename);
	const [video, pages] = await Promise.all([
		videoId.success
			? db
					.collection('videos')
					.findOne({ _id: new ObjectId(videoId.data) }, { projection: { id: 1 } })
			: null,
		isEwaldTranscript ? getEwaldTranscriptPages(db, transcriptId) : []
	]);
	const transcriptHeading = transcriptTitle(transcript.filename);
	const ewald = isEwaldTranscript ? ewaldTranscriptMetadata(transcript.filename, pages) : null;
	const title = ewald?.title || transcriptHeading.title;
	const sourceVideoId = typeof video?.id === 'string' && video.id ? video.id : null;
	const replayId = await getReplayIdForTranscript(
		transcriptId.toHexString(),
		transcript.recordingId,
		sourceVideoId
	);
	const replayObjectId = objectIdString.safeParse(replayId);
	const replayVideo =
		ewald && !sourceVideoId && replayObjectId.success
			? await db
					.collection('recordings')
					.findOne(
						{ _id: new ObjectId(replayObjectId.data), published: true, status: 'ready' },
						{ projection: { source_video_id: 1 } }
					)
			: null;
	const relatedVideoId =
		sourceVideoId ??
		(typeof replayVideo?.source_video_id === 'string' ? replayVideo.source_video_id : null);
	const description = ewald
		? `Transcription PDF de « ${title} ». ${ewald.references.join(' · ') || ewald.excerpt || transcriptHeading.recordingDetails}`
		: `Lisez la transcription PDF de « ${title} ». ${transcriptHeading.recordingDetails}`;

	return {
		id: id.data,
		title,
		recordingDetails: transcriptHeading.recordingDetails,
		ewald,
		pdfUrl: transcript.url,
		size: transcript.size,
		publishedOn: transcript.publishedOn,
		replayUrl: replayId ? `/live/rediffusions/${replayId}` : null,
		videoUrl: relatedVideoId
			? `${ewald ? '/videos' : 'https://www.youtube.com/watch'}?v=${encodeURIComponent(relatedVideoId)}`
			: null,
		meta: pageMeta(`/transcriptions/${id.data}`, {
			title: `${title}${ewald?.preacher ? ` – ${ewald.preacher}` : ''} – Transcription PDF | Missionnaire Network`,
			description: shareDescription(description)
		})
	};
};
