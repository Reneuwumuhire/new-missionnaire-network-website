import { pageMeta } from '$lib/seo';
import { loadEwaldCatalog, readEwaldSearch } from './catalog.server';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url }) => {
	const search = readEwaldSearch(url);
	const [videos, transcripts] = await Promise.all([
		loadEwaldCatalog('videos', 1, search),
		loadEwaldCatalog('transcripts', 1, search)
	]);

	return {
		videos,
		transcripts,
		search,
		meta: pageMeta('/ewald-frank/predications', {
			title: 'Prédications d’Ewald Frank – Vidéos et transcriptions | Missionnaire Network',
			description:
				'Regardez les prédications d’Ewald Frank à Krefeld, lisez leurs transcriptions en PDF et retrouvez ses livres, brochures et lettres circulaires.'
		})
	};
};
