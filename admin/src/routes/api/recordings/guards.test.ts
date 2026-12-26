import { ObjectId } from 'mongodb';
import { beforeEach, expect, it, vi } from 'vitest';
import { pdfDate, recordingDate } from '$lib/recording-pdf';
import { getTranscriptPdfForRecording } from '$lib/server/video-sync';
import { PATCH } from './[id]/+server';
import { POST as create } from './upload/create/+server';
import { POST as finalize } from './[id]/transcript/finalize/+server';
import { POST as presign } from './[id]/transcript/upload-url/+server';

const { findOne, updateOne, updateRecording, createRecording, getRecordingById } = vi.hoisted(
	() => ({
		findOne: vi.fn(),
		updateOne: vi.fn(),
		updateRecording: vi.fn(),
		createRecording: vi.fn(),
		getRecordingById: vi.fn()
	})
);
vi.mock('../../../db/mongo', () => ({
	getDb: async () => ({ collection: () => ({ findOne, updateOne }) })
}));
vi.mock('../../../db/collections', () => ({
	getRecordingById,
	createRecording,
	updateRecording,
	logAudit: vi.fn()
}));
vi.mock('$lib/server/admin-session', () => ({
	verifyAdminSession: async () => ({ email: 'admin@example.com' })
}));
vi.mock('$lib/models/admin-user', () => ({
	getPermissions: () => ({ can_manage_recordings: true })
}));
vi.mock('$lib/server/s3', () => ({
	generatePdfS3Key: () => 'pdf/2026/12/sermon.pdf',
	getS3Url: (key: string) => 'https://example.com/' + key,
	generatePresignedUploadUrl: async () => 'https://example.com/upload'
}));
vi.mock('$lib/server/video-sync', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/video-sync')>()),
	ensureVideoForRecording: async () => ({ videoObjectId: new ObjectId() })
}));

const id = new ObjectId().toString();
const pdfId = new ObjectId();
const video = 'TZg1SuwSFyg';
const recording = {
	_id: id,
	title: '2026-12-26 [03.10.1992]',
	started_at: '2026-12-26T17:30:00Z',
	source_video_id: video,
	transcript_pdf_id: String(pdfId)
};
function event<T>(body: Record<string, unknown>): T {
	return {
		params: { id },
		request: { json: async () => body },
		getClientAddress: () => 'localhost'
	} as unknown as T;
}
beforeEach(() => {
	vi.resetAllMocks();
	getRecordingById.mockResolvedValue(recording);
	updateRecording.mockResolvedValue(true);
});

it('never uses a YouTube match or a foreign PDF as a recording attachment', async () => {
	const unlinked = { _id: id, source_video_id: video };
	await expect(getTranscriptPdfForRecording(unlinked)).resolves.toBeNull();
	expect(findOne).not.toHaveBeenCalled();
	findOne.mockResolvedValueOnce({ url: 'wrong', recordingId: new ObjectId() });
	await expect(getTranscriptPdfForRecording(recording)).resolves.toBeNull();
	findOne.mockResolvedValueOnce({ url: 'right', recordingId: new ObjectId(id) });
	await expect(getTranscriptPdfForRecording(recording)).resolves.toMatchObject({ url: 'right' });
});

it('requires confirmation on create and edit and never attaches a PDF on link change', async () => {
	const body = {
		youtube_url: 'https://youtu.be/' + video,
		title: 'Recording',
		started_at: '2024-01-01'
	};
	findOne.mockResolvedValue({ title: 'Earlier sermon' });
	expect((await create(event(body))).status).toBe(409);
	expect(createRecording).not.toHaveBeenCalled();
	const response = await PATCH(event(body));
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({ duplicate: 'Earlier sermon', videoId: video });
	expect(updateRecording).not.toHaveBeenCalled();
	await PATCH(event({ youtube_url: body.youtube_url, confirmed_video_id: video }));
	expect(updateRecording).toHaveBeenCalledWith(id, { source_video_id: video });
});

it('compares the broadcast date, handles midnight in Kigali and rejects invalid dates', () => {
	expect(recordingDate(recording.title, recording.started_at)).toBe('2026-12-26');
	expect(recordingDate('Service', '2026-12-25T23:00Z')).toBe('2026-12-26');
	expect(pdfDate('FR 2026_12_23 Krefeld 1992 06 07.pdf')).toBe('2026-12-23');
	expect(pdfDate('2026-02-30.pdf')).toBeNull();
	expect(pdfDate('sermon.pdf')).toBeNull();
});

async function upload() {
	const file = { fileName: 'sermon.pdf', size: 30 };
	const { s3Key, s3Url } = await (await presign(event(file))).json();
	return { ...file, s3Key, s3Url, replacePdfId: String(pdfId) };
}

it('isolates identical filenames and requires confirmation of date differences', async () => {
	const file = await upload();
	expect(file.s3Key).not.toBe((await upload()).s3Key);
	await expect(
		finalize(event({ ...file, fileName: '2026-12-23 sermon.pdf' }))
	).rejects.toMatchObject({ status: 409 });
	expect(updateOne).not.toHaveBeenCalled();
});

it.each(['other', 'shared', 'reused'])(
	'blocks replacement of a %s PDF before writing',
	async (kind) => {
		findOne
			.mockResolvedValueOnce(kind === 'reused' ? { _id: pdfId } : null)
			.mockResolvedValueOnce({
				_id: pdfId,
				recordingId: kind === 'other' ? new ObjectId() : new ObjectId(id)
			})
			.mockResolvedValueOnce({ _id: new ObjectId() });
		await expect(finalize(event(await upload()))).rejects.toMatchObject({ status: 409 });
		expect(updateOne).not.toHaveBeenCalled();
		expect(updateRecording).not.toHaveBeenCalled();
	}
);

it('allows a confirmed date mismatch when replacing a recording’s own PDF', async () => {
	const file = await upload();
	findOne
		.mockResolvedValueOnce(null)
		.mockResolvedValueOnce({ _id: pdfId, recordingId: new ObjectId(id) })
		.mockResolvedValueOnce(null);
	updateOne.mockResolvedValue({ matchedCount: 1 });
	const response = await finalize(
		event({
			...file,
			fileName: '23.12.2026 sermon.pdf',
			confirmedDate: '2026-12-26'
		})
	);
	expect(response.status).toBe(200);
	expect(updateRecording).toHaveBeenCalledWith(id, { transcript_pdf_id: String(pdfId) });
	expect(pdfDate('23.12.2026 sermon.pdf')).toBe('2026-12-23');
});
