<script lang="ts">
	import SermonCatalogHeader from '$lib/components/SermonCatalogHeader.svelte';
	import ResumeToast from '$lib/components/+resumeToast.svelte';
	import { browser } from '$app/environment';
	import { page } from '$app/state';
	import { searchQuery } from '$lib/stores/global';
	import { goto } from '$app/navigation';
	import { onDestroy, onMount, untrack } from 'svelte';
	import { t } from '../../i18n';
	import SermonCatalogSearch from '$lib/components/SermonCatalogSearch.svelte';

	let { children } = $props();
	const isCatalog = $derived(page.url.pathname === '/predications');
	const isReplayCatalog = $derived(page.data.filterType === 'retransmission');
	// Seeded from the URL (not load data) so there's no initial-value capture;
	// the sync $effect below keeps it aligned on every navigation.
	let heroSearchValue = $state(page.url.searchParams.get('search') || '');
	let debounceTimer: ReturnType<typeof setTimeout> | undefined = $state();
	let isHeroSearchLoading = $state(false);
	let lastSyncedSearch = $state('');

	let currentSearch = $derived(page.url.searchParams.get('search') || '');
	$effect(() => {
		if (currentSearch !== lastSyncedSearch) {
			heroSearchValue = currentSearch;
			untrack(() => {
				lastSyncedSearch = currentSearch;
			});
		}
	});

	async function handleHeroSearch() {
		if (!browser) return;
		const params = new URLSearchParams(page.url.searchParams);
		if (heroSearchValue.trim()) {
			params.set('search', heroSearchValue.trim());
		} else {
			params.delete('search');
		}
		params.set('page', '1');
		params.delete('alpha');
		params.delete('year');
		isHeroSearchLoading = true;
		try {
			await goto(`?${params.toString()}`, { reset: false });
		} finally {
			isHeroSearchLoading = false;
		}
	}

	$effect(() => {
		if (browser) {
			if (heroSearchValue !== undefined) {
				// Timer bookkeeping is untracked: reading + reassigning
				// `debounceTimer` inside the effect would re-trigger it forever.
				untrack(() => {
					clearTimeout(debounceTimer);
					debounceTimer = setTimeout(() => {
						if (heroSearchValue.trim() !== currentSearch) {
							isHeroSearchLoading = true;
							void handleHeroSearch();
						} else {
							isHeroSearchLoading = false;
						}
					}, 300);
				});
			}
		}
	});

	onMount(() => {
		// Sync global search query if needed
		searchQuery.set(heroSearchValue);
	});

	onDestroy(() => {
		clearTimeout(debounceTimer);
	});
</script>

<SermonCatalogHeader
	title={isCatalog
		? $t(isReplayCatalog ? 'predications.retransmissions' : 'predications.branhamCatalog')
		: undefined}
>
	<SermonCatalogSearch
		bind:value={heroSearchValue}
		loading={isHeroSearchLoading}
		placeholder={$t('predications.searchPlaceholder')}
		onsubmit={(event) => {
			event.preventDefault();
			void handleHeroSearch();
		}}
	/>
</SermonCatalogHeader>

<div
	class="flex flex-row justify-center h-auto w-full pt-4 pb-16 md:pt-8 md:pb-10 overflow-x-hidden"
>
	<div class="flex flex-col w-full max-w-7xl px-2 md:px-5">
		{@render children?.()}
	</div>
</div>

<ResumeToast />
