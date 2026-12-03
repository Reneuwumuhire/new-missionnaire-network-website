import { randomUUID } from 'node:crypto';
import { error, json } from '@sveltejs/kit';
import { z } from 'zod';
import { verifyAdminSession } from '$lib/server/admin-session';
import { getPermissions } from '$lib/models/admin-user';
import { generatePdfS3Key, generatePresignedUploadUrl, getS3Url } from '$lib/server/s3';
import { MAX_TRANSCRIPT_PDF_BYTES } from '$lib/transcript-pdf';
import type { RequestHandler } from './$types';

const uploadSchema = z.object({
	scope: z.enum(['publication', 'recording']),
	filename: z
		.string()
		.trim()
		.min(5)
		.max(255)
		.regex(/\.pdf$/i),
	size: z.number().int().positive().max(MAX_TRANSCRIPT_PDF_BYTES)
});

export const POST: RequestHandler = async ({ request, cookies }) => {
	const adminUser = await verifyAdminSession(cookies);
	const permissions = getPermissions(adminUser);
	const parsed = uploadSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) throw error(400, 'Fichier PDF invalide');
	const { scope, filename, size } = parsed.data;
	if (
		scope === 'publication' ? !permissions.can_manage_extraits : !permissions.can_manage_recordings
	) {
		throw error(403, 'Accès refusé');
	}

	const [folder, year, month, basename] = generatePdfS3Key(filename).split('/');
	const key = [folder, year, month, scope, randomUUID(), basename].join('/');
	return json({
		uploadUrl: await generatePresignedUploadUrl(key, 'application/pdf', size),
		publicUrl: getS3Url(key)
	});
};
