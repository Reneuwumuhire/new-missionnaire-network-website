<script lang="ts">
	import { t } from '../../../i18n';
	import Breadcrumbs from '$lib/components/+breadcrumbs.svelte';
	import SermonCatalogHeader from '$lib/components/SermonCatalogHeader.svelte';
	import SermonCatalogNav from '$lib/components/SermonCatalogNav.svelte';
	import SermonCatalogSearch from '$lib/components/SermonCatalogSearch.svelte';
	import { afterNavigate, beforeNavigate, type NavigationTarget } from '$app/navigation';
	import { navigating, page } from '$app/state';
	import ArrowRight2 from 'iconsax-svelte/ArrowRight2.svelte';
	import Book1 from 'iconsax-svelte/Book1.svelte';
	import DocumentText from 'iconsax-svelte/DocumentText.svelte';
	import PlayCircle from 'iconsax-svelte/PlayCircle.svelte';
	import { tick, untrack } from 'svelte';
	import type { EwaldCatalogKind, EwaldCatalogPage } from './catalog.server';

	let { data } = $props();
	type CatalogList = EwaldCatalogPage & { loading: boolean; failed: boolean };
	let searchInput = $state(untrack(() => data.search));
	let lists = $state(untrack(() => seedLists(data.videos, data.transcripts)));
	const searching = $derived(
		navigating.to?.url.pathname === page.url.pathname &&
			navigating.to.url.search !== page.url.search
	);

	function seedLists(
		videos: EwaldCatalogPage,
		transcripts: EwaldCatalogPage
	): Record<EwaldCatalogKind, CatalogList> {
		return {
			videos: { ...videos, rows: [...videos.rows], loading: false, failed: false },
			transcripts: { ...transcripts, rows: [...transcripts.rows], loading: false, failed: false }
		};
	}

	$effect.pre(() => {
		lists = seedLists(data.videos, data.transcripts);
		searchInput = data.search;
	});

	type SavedResults = {
		search: string;
		transcriptId: string;
		scrollY: number;
		videos: EwaldCatalogPage;
		transcripts: EwaldCatalogPage;
	};
	const resultsStorageKey = 'missionnaire:ewald-frank-results';

	function ewaldPassageId(target: NavigationTarget | null) {
		if (
			target?.route.id === '/lecture/[type]/[id]' &&
			target.params?.type === 'transcriptions' &&
			target.url.searchParams.get('catalog') === 'ewald-frank'
		)
			return target.params.id;
	}

	beforeNavigate(({ to }) => {
		const transcriptId = ewaldPassageId(to);
		if (!transcriptId) return;
		const saved: SavedResults = {
			search: data.search,
			transcriptId,
			scrollY: window.scrollY,
			videos: { rows: lists.videos.rows, nextPage: lists.videos.nextPage },
			transcripts: { rows: lists.transcripts.rows, nextPage: lists.transcripts.nextPage }
		};
		try {
			sessionStorage.setItem(resultsStorageKey, JSON.stringify(saved));
		} catch {
			// The reader's back link still opens the filtered list when storage is unavailable.
		}
	});

	afterNavigate(async ({ type, from, to }) => {
		const transcriptId = ewaldPassageId(from);
		if (!transcriptId && !(type === 'enter' && to?.url.hash === '#frank-transcripts')) return;

		let saved: SavedResults | null;
		try {
			saved = JSON.parse(sessionStorage.getItem(resultsStorageKey) ?? 'null');
		} catch {
			return;
		}
		if (
			!saved ||
			saved.search !== data.search ||
			(transcriptId && saved.transcriptId !== transcriptId)
		)
			return;

		lists = seedLists(saved.videos, saved.transcripts);
		await tick();
		if (page.url.href !== to?.url.href) return;
		document
			.getElementById(`frank-transcript-${saved.transcriptId}`)
			?.focus({ preventScroll: true });
		window.scrollTo({ top: saved.scrollY, behavior: 'instant' });
	});

	const resources = [
		{ href: '/videos?filter=Ewald%20Frank', label: 'nav.videos', icon: PlayCircle },
		{
			href: '/transcriptions?search=Ewald%20Frank',
			label: 'nav.transcriptions',
			icon: DocumentText
		},
		{ href: '/literature?author=Ewald%20Frank', label: 'ewald.books', icon: Book1 }
	] as const;
	const resourceLink =
		'group flex min-h-14 items-center gap-3 border border-stone-300 bg-cream px-4 py-3 text-sm font-semibold text-stone-800 hover:border-missionnaire-Yellow-600 hover:bg-missionnaire-50 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-missionnaire-Yellow-700';
	const rowLink =
		'group flex min-h-14 items-center gap-3 px-3 py-3 text-sm font-semibold leading-snug text-stone-800 hover:bg-missionnaire-50 hover:text-missionnaire-Yellow-700 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-missionnaire-Yellow-700 sm:px-4';

	async function loadMore(kind: EwaldCatalogKind) {
		const list = lists[kind];
		if (list.loading || list.nextPage === null) return;
		list.loading = true;
		list.failed = false;
		try {
			const params = new URLSearchParams({
				kind,
				page: String(list.nextPage),
				search: data.search
			});
			const response = await fetch(`/ewald-frank/predications/more?${params}`);
			if (!response.ok) throw new Error('Catalog page request failed');

			const next: EwaldCatalogPage = await response.json();
			const existingIds = new Set(list.rows.map(({ id }) => id));
			for (const row of next.rows) {
				if (existingIds.has(row.id)) continue;
				list.rows.push(row);
				existingIds.add(row.id);
			}
			list.nextPage = next.nextPage;
		} catch {
			list.failed = true;
		} finally {
			list.loading = false;
		}
	}
</script>

{#snippet moreControl(kind: EwaldCatalogKind)}
	{#if lists[kind].nextPage !== null}
		<button
			type="button"
			class="mt-3 inline-flex min-h-11 items-center gap-2 border border-stone-300 px-4 text-sm font-semibold text-stone-700 hover:border-missionnaire-Yellow-700 hover:text-missionnaire-Yellow-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-missionnaire-Yellow-700 disabled:opacity-60"
			disabled={searching || lists[kind].loading}
			onclick={() => loadMore(kind)}
		>
			{#if lists[kind].loading}
				{$t('ewald.loadingMore')}
			{:else}
				{$t(kind === 'videos' ? 'ewald.loadMoreVideos' : 'ewald.loadMoreTranscripts')}
			{/if}
		</button>
	{/if}
	{#if lists[kind].failed}
		<p class="mt-2 text-sm text-stone-700" role="alert">{$t('ewald.loadMoreFailed')}</p>
	{/if}
{/snippet}

<SermonCatalogHeader title={$t('ewald.sermons')}>
	<SermonCatalogSearch
		bind:value={searchInput}
		placeholder={$t('ewald.searchPlaceholder')}
		loading={searching}
		maxlength={250}
		showOnMobile
		submitOnClear
	/>
</SermonCatalogHeader>

<div class="mx-auto w-full max-w-7xl px-2 pt-4 md:px-5 md:pt-8">
	<div class="w-full max-w-6xl px-4 pb-12 md:px-6 md:pb-16">
		<SermonCatalogNav active="ewald" videoHref={null} />

		<Breadcrumbs
			items={[{ label: 'Ewald Frank', href: '/ewald-frank' }, { label: $t('nav.predications') }]}
		/>

		<nav aria-label={$t('ewald.resources')} class="grid gap-2 sm:grid-cols-3 sm:gap-3">
			{#each resources as resource (resource.href)}
				<a class={resourceLink} href={resource.href}>
					<span aria-hidden="true" class="shrink-0 text-missionnaire-Yellow-700">
						<resource.icon size={22} color="currentColor" />
					</span>
					<span class="min-w-0 flex-1">{$t(resource.label)}</span>
					<span
						aria-hidden="true"
						class="shrink-0 text-stone-500 group-hover:text-missionnaire-Yellow-700"
					>
						<ArrowRight2 size={16} color="currentColor" />
					</span>
				</a>
			{/each}
		</nav>

		<div class="mt-8 grid items-start gap-8 lg:grid-cols-2 lg:gap-6">
			<section aria-labelledby="frank-videos" aria-busy={searching || lists.videos.loading}>
				<h2
					id="frank-videos"
					class="mb-3 font-display text-2xl font-semibold text-stone-900 sm:text-3xl"
				>
					{$t('nav.videos')}
				</h2>
				{#if lists.videos.rows.length}
					<ul class="divide-y divide-stone-200 border border-stone-200 bg-white/60">
						{#each lists.videos.rows as video (video.id)}
							<li>
								<a class={rowLink} href={`/videos?v=${encodeURIComponent(video.id)}`}>
									<span
										aria-hidden="true"
										class="relative grid aspect-video w-20 shrink-0 place-items-center overflow-hidden bg-cream-dark text-missionnaire-Yellow-700 sm:w-[6.25rem]"
									>
										<PlayCircle size={22} color="currentColor" />
										{#if video.thumbnail}
											<img
												src={video.thumbnail}
												alt=""
												width="160"
												height="90"
												loading="lazy"
												decoding="async"
												onerror={(event) => event.currentTarget.setAttribute('hidden', '')}
												class="absolute inset-0 h-full w-full object-cover"
											/>
										{/if}
									</span>
									<span class="min-w-0 flex-1 break-words">{video.title}</span>
									<span aria-hidden="true" class="shrink-0 text-missionnaire-Yellow-700"
										><ArrowRight2 size={16} color="currentColor" /></span
									>
								</a>
							</li>
						{/each}
					</ul>
				{:else}
					<p class="border border-stone-200 bg-white/60 p-4 text-sm text-stone-600" role="status">
						{data.search ? $t('list.noResultsFor', { query: data.search }) : $t('videos.noVideos')}
					</p>
				{/if}
				{@render moreControl('videos')}
			</section>
			<section
				aria-labelledby="frank-transcripts"
				aria-busy={searching || lists.transcripts.loading}
			>
				<h2
					id="frank-transcripts"
					class="mb-3 font-display text-2xl font-semibold text-stone-900 sm:text-3xl"
				>
					{$t('nav.transcriptions')}
				</h2>
				{#if lists.transcripts.rows.length}
					<ul class="divide-y divide-stone-200 border border-stone-200 bg-white/60">
						{#each lists.transcripts.rows as transcript (transcript.id)}
							<li>
								<a
									id={`frank-transcript-${transcript.id}`}
									class={rowLink}
									href={transcript.passageHref ?? `/transcriptions/${transcript.id}`}
								>
									<span
										aria-hidden="true"
										class="grid size-10 shrink-0 place-items-center border border-stone-200 bg-cream text-missionnaire-Yellow-700"
									>
										<DocumentText size={20} color="currentColor" />
									</span>
									<span class="min-w-0 flex-1 break-words">
										{transcript.title}
										{#if transcript.recordingDetails}
											<span class="mt-1 block text-xs font-normal text-stone-600"
												>{transcript.recordingDetails}</span
											>
										{/if}
										{#if transcript.snippet}
											<span class="mt-2 block text-xs font-normal leading-relaxed text-stone-700">
												{transcript.snippet.before}<mark
													class="rounded-sm bg-missionnaire-100 text-stone-900"
													>{transcript.snippet.match}</mark
												>{transcript.snippet.after}
											</span>
										{/if}
									</span>
									<span aria-hidden="true" class="shrink-0 text-missionnaire-Yellow-700"
										><ArrowRight2 size={16} color="currentColor" /></span
									>
								</a>
							</li>
						{/each}
					</ul>
				{:else}
					<p class="border border-stone-200 bg-white/60 p-4 text-sm text-stone-600" role="status">
						{data.search
							? $t('list.noResultsFor', { query: data.search })
							: $t('transcriptions.noDocuments')}
					</p>
				{/if}
				{@render moreControl('transcripts')}
			</section>
		</div>
	</div>
</div>
