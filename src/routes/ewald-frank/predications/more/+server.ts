import { pageNumber } from '$lib/server/mongo-input';
import { error, json } from '@sveltejs/kit';
import { loadEwaldCatalog, readEwaldSearch } from '../catalog.server';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url }) => {
	const kind = url.searchParams.get('kind');
	const page = pageNumber.safeParse(Number(url.searchParams.get('page')));
	if ((kind !== 'videos' && kind !== 'transcripts') || !page.success) {
		error(400, 'Invalid catalog page');
	}

	return json(await loadEwaldCatalog(kind, page.data, readEwaldSearch(url)));
};
