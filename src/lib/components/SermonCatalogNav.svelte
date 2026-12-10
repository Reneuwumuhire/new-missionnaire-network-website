<script lang="ts">
	import { t } from '../../i18n';

	let {
		active,
		retransmissionsHref = '/predications',
		branhamHref = '/predications?author=William%20Marrion%20Branham',
		videoHref = '/videos'
	}: {
		active: 'retransmissions' | 'branham' | 'ewald';
		retransmissionsHref?: string;
		branhamHref?: string;
		videoHref?: string | null;
	} = $props();
	const BRANHAM_AUTHOR = 'William Marrion Branham';
	const catalogLinkClass =
		'inline-flex min-h-11 items-center justify-center border-b-2 border-transparent px-2 py-3 text-center font-body text-[10px] font-bold uppercase leading-tight tracking-[0.06em] text-stone-600 transition-colors hover:text-missionnaire-Yellow-700 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-missionnaire-Yellow-700 aria-[current=page]:border-missionnaire aria-[current=page]:text-missionnaire-Yellow-700 sm:px-4 sm:text-xs sm:tracking-[0.15em] lg:px-6 lg:text-[13px]';
</script>

<div
	class="mb-4 md:mb-5 lg:flex lg:items-center lg:justify-between lg:gap-3 lg:border-b lg:border-stone-200/60"
>
	<nav
		aria-label={$t('nav.predications')}
		class="grid grid-cols-[max-content_1fr_1fr] border-b border-stone-200/60 sm:flex lg:-mb-px lg:border-b-0"
	>
		<a
			href={retransmissionsHref}
			aria-current={active === 'retransmissions' ? 'page' : undefined}
			class={catalogLinkClass}
		>
			{$t('predications.retransmissions')}
		</a>
		<a
			href={branhamHref}
			aria-current={active === 'branham' ? 'page' : undefined}
			aria-label={BRANHAM_AUTHOR}
			class={catalogLinkClass}
		>
			<span class="sm:hidden">W.M. Branham</span>
			<span class="hidden sm:inline">{BRANHAM_AUTHOR}</span>
		</a>
		<a
			href="/ewald-frank/predications"
			aria-current={active === 'ewald' ? 'page' : undefined}
			aria-label={$t('ewald.sermons')}
			class={catalogLinkClass}
		>
			<span class="sm:hidden">Ewald Frank</span>
			<span class="hidden sm:inline">{$t('ewald.sermons')}</span>
		</a>
	</nav>
	{#if videoHref}
		<a
			href={videoHref}
			class="ml-auto flex w-fit min-h-11 shrink-0 items-center gap-2 text-[10px] md:text-[11px] font-semibold text-stone-600 hover:text-missionnaire-Yellow-700 uppercase tracking-[0.15em] font-body transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-missionnaire-Yellow-700"
		>
			<svg
				width="14"
				height="14"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="2"
				stroke-linecap="round"
				stroke-linejoin="round"
				aria-hidden="true"
				><polygon points="23 7 16 12 23 17 23 7" /><rect
					x="1"
					y="5"
					width="15"
					height="14"
					rx="2"
					ry="2"
				/></svg
			>
			{$t('predications.watchVideo')} →
		</a>
	{/if}
</div>
