import { queryTranscriptions, type SerializedTranscription } from '$lib/server/transcriptions';
import { looksLikeObjectId } from '$lib/utils/songSlug';
import { transcriptTitle } from '$lib/utils/transcriptTitle';
import { getCollection } from '../../../db/collections';

const PAGE_SIZE = 8;
const AUTHOR = 'Ewald Frank';

export type EwaldCatalogKind = 'videos' | 'transcripts';

export type EwaldCatalogPage = {
	rows: {
		id: string;
		title: string;
		thumbnail?: string;
		recordingDetails?: string;
		snippet?: SerializedTranscription['snippet'];
		passageHref?: string;
	}[];
	nextPage: number | null;
};

export function readEwaldSearch(url: URL) {
	return (url.searchParams.get('search') ?? '').trim().slice(0, 250);
}

export async function loadEwaldCatalog(
	kind: EwaldCatalogKind,
	page = 1,
	search = ''
): Promise<EwaldCatalogPage> {
	const terms = search ? [AUTHOR, search] : AUTHOR;
	if (kind === 'videos') {
		const videos = await getCollection(
			'videos',
			(page - 1) * PAGE_SIZE,
			PAGE_SIZE + 1,
			AUTHOR,
			terms
		);
		return {
			rows: videos
				.slice(0, PAGE_SIZE)
				.filter((video) => video.id)
				.map(({ id, title, thumbnail }) => ({
					id,
					title,
					thumbnail: thumbnail?.replace(/maxresdefault|hqdefault/, 'mqdefault')
				})),
			nextPage: videos.length > PAGE_SIZE ? page + 1 : null
		};
	}

	const { documents, total } = await queryTranscriptions({
		search: AUTHOR,
		filenameOrText: search || undefined,
		page,
		limit: PAGE_SIZE
	});
	return {
		rows: documents.map(({ _id, filename, snippet }) => ({
			id: _id,
			...transcriptTitle(filename),
			snippet,
			passageHref:
				snippet?.match && search && looksLikeObjectId(_id)
					? `/lecture/transcriptions/${_id}?${new URLSearchParams({ q: search, catalog: 'ewald-frank' })}`
					: undefined
		})),
		nextPage: page * PAGE_SIZE < total ? page + 1 : null
	};
}
