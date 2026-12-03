<script lang="ts">
	import type { Snippet } from 'svelte';
	import { t } from '$lib/i18n';

	let {
		label,
		filename,
		optional = false,
		actions,
		details,
		children,
		onfiledrop
	}: {
		label: string;
		filename?: string;
		optional?: boolean;
		actions?: Snippet;
		details?: Snippet;
		children?: Snippet;
		onfiledrop?: (file?: File) => void;
	} = $props();
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	class="pdf-card min-w-0 border border-stone-200 bg-white px-3 py-3 sm:px-4"
	ondragover={onfiledrop ? (event) => event.preventDefault() : undefined}
	ondrop={onfiledrop
		? (event) => {
				event.preventDefault();
				onfiledrop?.(event.dataTransfer?.files[0]);
			}
		: undefined}
>
	<div class="flex flex-wrap items-baseline gap-x-2">
		<span class="text-sm font-semibold text-stone-800">{label}</span>
		{#if optional}<span class="text-xs text-stone-500">{$t('transcriptPdf.optional')}</span>{/if}
	</div>
	{#if filename}
		<p class="mt-1 text-sm text-stone-600 [overflow-wrap:anywhere]">{filename}</p>
	{/if}
	{#if details}
		<div class="mt-1 text-xs text-stone-500">{@render details()}</div>
	{/if}
	{#if actions}
		<div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
			{@render actions()}
		</div>
	{/if}
	{@render children?.()}
</div>

<style>
	.pdf-card :global(.pdf-select) {
		min-height: 2.25rem;
		border: 1px solid #e7e5e4;
		padding: 0 0.75rem;
		color: #292524;
		font-weight: 500;
	}

	.pdf-card :global(.pdf-select:hover:not(:disabled)) {
		border-color: var(--color-missionnaire);
	}

	.pdf-card :global(.pdf-action) {
		color: #57534e;
		text-decoration: underline;
		text-underline-offset: 2px;
	}

	.pdf-card :global(.pdf-remove:hover:not(:disabled)) {
		color: #b91c1c;
	}

	.pdf-card :global(button:disabled) {
		opacity: 0.5;
	}
</style>
