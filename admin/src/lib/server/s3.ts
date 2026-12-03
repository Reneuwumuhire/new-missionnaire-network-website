import {
	S3Client,
	PutObjectCommand,
	GetObjectCommand,
	DeleteObjectCommand,
	DeleteObjectsCommand,
	CopyObjectCommand
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const s3 = new S3Client({
	region: process.env.AWS_S3_REGION,
	credentials: {
		accessKeyId: process.env.AWS_ACCESS_KEY_ID,
		secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
	},
	// AWS SDK v3.729+ adds a CRC32 checksum to PutObject by default. For
	// presigned URLs this bakes x-amz-checksum-crc32=AAAAAA== (empty-body
	// placeholder) into the signed query string, so the browser PUT fails
	// with 403 because the real body's CRC32 doesn't match.
	requestChecksumCalculation: 'WHEN_REQUIRED'
});

function sanitizeFilename(name: string): string {
	return name
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-zA-Z0-9._-]/g, '_')
		.replace(/_+/g, '_')
		.toLowerCase();
}

function sanitizePdfFilename(name: string): string {
	const basename = name.split(/[\\/]/).pop() || name;
	const cleaned = basename.replace(/[\x00-\x1F\x7F]/g, '').trim();
	return cleaned || 'transcription.pdf';
}

export function generateS3Key(category: string, filename: string): string {
	const timestamp = Date.now();
	const sanitized = sanitizeFilename(filename);
	return `music-audio/${category}/${timestamp}-${sanitized}`;
}

export function generatePdfS3Key(filename: string, date = new Date()): string {
	const year = date.getUTCFullYear();
	const month = String(date.getUTCMonth() + 1).padStart(2, '0');
	return `pdf/${year}/${month}/${sanitizePdfFilename(filename)}`;
}

export function getS3Url(key: string): string {
	const encodedKey = key.split('/').map(encodeURIComponent).join('/');
	return `https://${process.env.AWS_S3_BUCKET}.s3.${process.env.AWS_S3_REGION}.amazonaws.com/${encodedKey}`;
}

export async function generatePresignedUploadUrl(
	key: string,
	contentType: string,
	contentLength?: number
): Promise<string> {
	const command = new PutObjectCommand({
		Bucket: process.env.AWS_S3_BUCKET,
		Key: key,
		ContentType: contentType,
		ContentLength: contentLength
	});
	return getSignedUrl(s3, command, {
		expiresIn: 900,
		...(contentLength !== undefined && {
			signableHeaders: new Set(['content-type', 'content-length'])
		})
	});
}

export async function getObjectBytes(
	key: string
): Promise<{ bytes: ArrayBuffer; contentType: string }> {
	const object = await s3.send(
		new GetObjectCommand({ Bucket: process.env.AWS_S3_BUCKET, Key: key })
	);
	if (!object.Body) throw new Error('Uploaded thumbnail could not be read');
	const downloaded = await object.Body.transformToByteArray();
	const bytes = new ArrayBuffer(downloaded.byteLength);
	new Uint8Array(bytes).set(downloaded);
	return {
		bytes,
		contentType: object.ContentType ?? 'application/octet-stream'
	};
}

export async function putSubtitleText(key: string, text: string): Promise<void> {
	if (!/^subtitles\/[A-Za-z0-9._-]+\.srt$/.test(key)) throw new Error('Invalid subtitle key');
	await s3.send(
		new PutObjectCommand({
			Bucket: process.env.AWS_S3_BUCKET,
			Key: key,
			Body: Buffer.from(text, 'utf8'),
			ContentType: 'text/plain; charset=utf-8'
		})
	);
}

function sanitizeDownloadName(input: string): string {
	return input
		.replaceAll(/[\\/:*?"<>|\x00-\x1F]/g, '')
		.replaceAll(/\s+/g, ' ')
		.trim();
}

function buildContentDisposition(filename: string): string {
	// eslint-disable-next-line no-control-regex
	const asciiFallback = filename.replaceAll(/[^\x20-\x7E]/g, '').trim() || 'recording.mp3';
	return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** Rewrite an object's Content-Disposition so the browser download name
 *  matches the current title. Uses a self-copy with MetadataDirective=REPLACE
 *  because S3 object metadata is immutable otherwise. */
export async function updateDownloadFilename(
	key: string,
	title: string,
	contentType = 'audio/mpeg'
): Promise<void> {
	const safe = sanitizeDownloadName(title);
	if (!safe) return;
	const filename = `${safe}.mp3`;
	await s3.send(
		new CopyObjectCommand({
			Bucket: process.env.AWS_S3_BUCKET,
			Key: key,
			CopySource: `${process.env.AWS_S3_BUCKET}/${encodeURI(key)}`,
			MetadataDirective: 'REPLACE',
			ContentType: contentType,
			ContentDisposition: buildContentDisposition(filename),
			CacheControl: 'public, max-age=31536000, immutable'
		})
	);
}

export async function deleteObject(key: string): Promise<void> {
	await s3.send(
		new DeleteObjectCommand({
			Bucket: process.env.AWS_S3_BUCKET,
			Key: key
		})
	);
}

export async function deleteObjects(keys: string[]): Promise<void> {
	if (keys.length === 0) return;

	// S3 DeleteObjects supports max 1000 keys per request
	const batches: string[][] = [];
	for (let i = 0; i < keys.length; i += 1000) {
		batches.push(keys.slice(i, i + 1000));
	}

	for (const batch of batches) {
		await s3.send(
			new DeleteObjectsCommand({
				Bucket: process.env.AWS_S3_BUCKET,
				Delete: {
					Objects: batch.map((key) => ({ Key: key })),
					Quiet: true
				}
			})
		);
	}
}
