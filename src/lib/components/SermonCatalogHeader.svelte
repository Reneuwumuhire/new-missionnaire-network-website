<script lang="ts">
	import type { Snippet } from 'svelte';
	import { t } from '../../i18n';

	let { title, children }: { title?: string; children?: Snippet } = $props();
</script>

<header class="predications-band relative border-b border-stone-200/80">
	<div class="predications-band-overlay">
		<div
			class="mx-auto flex w-full max-w-7xl flex-col gap-3 px-4 py-4 md:flex-row md:items-center md:justify-between md:gap-8 md:px-6 md:py-8"
		>
			<div class="min-w-0">
				<p
					class="font-body text-[9px] font-bold uppercase tracking-[0.35em] text-missionnaire md:text-[10px]"
				>
					{$t('predications.headerKicker')}
				</p>
				<div class="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
					{#if title}
						<h1 class="font-display text-[26px] font-semibold leading-none text-white md:text-4xl">
							{title}
						</h1>
					{:else}
						<a
							href="/predications"
							class="font-display text-[26px] font-semibold leading-none text-white hover:text-missionnaire md:text-4xl"
						>
							{$t('nav.predications')}
						</a>
					{/if}
				</div>
			</div>

			{@render children?.()}
		</div>
	</div>
</header>

<style>
	.predications-band {
		background-image: url('/img/predications_header.jpg');
		background-color: #1c1917;
		background-repeat: no-repeat;
		background-size: cover;
		background-position: center 30%;
	}
	.predications-band-overlay {
		background-color: rgba(16, 14, 12, 0.84);
	}
</style>
