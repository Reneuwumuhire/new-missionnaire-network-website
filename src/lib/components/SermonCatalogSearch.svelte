<script lang="ts">
	import { tick } from 'svelte';
	import { t } from '../../i18n';
	import LoadingRing from './LoadingRing.svelte';

	let {
		value = $bindable(),
		placeholder,
		loading,
		showOnMobile = false,
		submitOnClear = false,
		maxlength,
		onsubmit
	}: {
		value: string;
		placeholder: string;
		loading: boolean;
		showOnMobile?: boolean;
		submitOnClear?: boolean;
		maxlength?: number;
		onsubmit?: (event: SubmitEvent) => void;
	} = $props();
	let form: HTMLFormElement;

	async function clearSearch() {
		value = '';
		if (submitOnClear) {
			await tick();
			form.requestSubmit();
		}
	}
</script>

<form
	class="{showOnMobile
		? 'flex w-full'
		: 'hidden'} h-11 shrink-0 items-stretch overflow-hidden border border-stone-200/60 bg-white transition-shadow focus-within:border-missionnaire/40 focus-within:ring-2 focus-within:ring-missionnaire/30 md:flex md:w-72 lg:w-96"
	role="search"
	autocomplete="off"
	method="get"
	bind:this={form}
	{onsubmit}
>
	<svg
		class="ml-3 shrink-0 self-center text-stone-400"
		width="14"
		height="14"
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		stroke-width="2.2"
		stroke-linecap="round"
		stroke-linejoin="round"
		aria-hidden="true"
	>
		<circle cx="11" cy="11" r="7" />
		<line x1="21" y1="21" x2="16.65" y2="16.65" />
	</svg>
	<input
		name="search"
		{maxlength}
		type="text"
		class="min-w-0 flex-1 bg-transparent px-2.5 font-body text-sm text-stone-800 outline-none placeholder:text-stone-400"
		{placeholder}
		aria-label={placeholder}
		autocomplete="off"
		autocorrect="off"
		autocapitalize="off"
		spellcheck="false"
		bind:value
	/>
	{#if loading}
		<LoadingRing
			size={14}
			className="mr-3 flex h-6 w-6 shrink-0 self-center items-center justify-center text-missionnaire"
		/>
	{:else if value}
		<button
			type="button"
			aria-label={$t('predications.clearSearch')}
			title={$t('predications.clearSearch')}
			class="mr-1.5 flex h-7 w-7 shrink-0 self-center items-center justify-center text-stone-400 transition-colors duration-150 hover:text-stone-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-missionnaire/50"
			onclick={clearSearch}
		>
			<svg
				width="13"
				height="13"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="2"
				stroke-linecap="round"
				stroke-linejoin="round"
				aria-hidden="true"
			>
				<path d="M6 6l12 12M6 18L18 6" />
			</svg>
		</button>
	{/if}
	<button
		type="submit"
		disabled={loading}
		class="shrink-0 self-stretch bg-missionnaire px-4 text-[10px] font-bold uppercase tracking-[0.15em] text-white font-body transition-colors duration-200 hover:bg-missionnaire/90 active:scale-[0.98]"
	>
		{$t('search.action')}
	</button>
</form>
