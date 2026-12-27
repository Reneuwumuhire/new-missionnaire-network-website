<script lang="ts">
	import { t } from '$lib/i18n';
	import TranscriptPdfCard from './TranscriptPdfCard.svelte';
	import { sourcePublicUrl } from '$lib/extrait-source';
	import { MAX_TRANSCRIPT_PDF_BYTES } from '$lib/transcript-pdf';

	let {
		label,
		scope,
		value = $bindable(''),
		busy = $bindable(false),
		inherited = '',
		beforeUpload,
		optional = false,
		disabled = false
	}: {
		label: string;
		scope: 'publication' | 'recording';
		value?: string;
		busy?: boolean;
		inherited?: string;
		beforeUpload?: (file: File) => Promise<boolean>;
		optional?: boolean;
		disabled?: boolean;
	} = $props();

	let input: HTMLInputElement;
	let uploadError = $state('');
	const href = $derived(value || inherited);
	const previewHref = $derived(
		href.startsWith('/') && !href.startsWith('//') && !href.includes('\\')
			? `https://missionnaire.net${href}`
			: sourcePublicUrl(href)
	);
	const filename = $derived.by(() => {
		if (!previewHref) return '';
		const segment = new URL(previewHref).pathname.split('/').at(-1) ?? '';
		try {
			return decodeURIComponent(segment);
		} catch {
			return segment;
		}
	});

	async function upload(file?: File) {
		if (!file || busy || disabled) return;
		uploadError = '';
		if (!/\.pdf$/i.test(file.name) || file.size < 5) {
			uploadError = $t('transcriptPdf.invalid');
			return;
		}
		if (file.size > MAX_TRANSCRIPT_PDF_BYTES) {
			uploadError = $t('transcriptPdf.tooLarge');
			return;
		}

		busy = true;
		try {
			if (!(await file.slice(0, 5).text()).startsWith('%PDF-')) {
				uploadError = $t('transcriptPdf.invalid');
				return;
			}
			if (beforeUpload && !(await beforeUpload(file))) return;
			const response = await fetch('/api/transcript-pdf/upload-url', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ scope, filename: file.name, size: file.size })
			});
			if (!response.ok) throw new Error();
			const { uploadUrl, publicUrl } = (await response.json()) as {
				uploadUrl: string;
				publicUrl: string;
			};
			const uploaded = await fetch(uploadUrl, {
				method: 'PUT',
				headers: { 'content-type': 'application/pdf' },
				body: file
			});
			if (!uploaded.ok) throw new Error();
			value = publicUrl;
		} catch {
			uploadError = $t('transcriptPdf.uploadFailed');
		} finally {
			busy = false;
		}
	}
</script>

{#snippet inheritedDetails()}{$t('transcriptPdf.inherited')}{/snippet}

<TranscriptPdfCard
	{label}
	{optional}
	filename={filename || href}
	details={!value && inherited ? inheritedDetails : undefined}
	onfiledrop={upload}
>
	{#snippet actions()}
		<button
			type="button"
			class="pdf-select"
			disabled={disabled || busy}
			onclick={() => input.click()}
		>
			{busy
				? $t('transcriptPdf.uploading')
				: href
					? $t('transcriptPdf.replace')
					: $t('transcriptPdf.choose')}
		</button>
		{#if previewHref}
			<a class="pdf-action" href={previewHref} target="_blank" rel="noreferrer">
				{$t('transcriptPdf.preview')}
			</a>
		{/if}
		{#if value}
			<button
				type="button"
				class="pdf-action pdf-remove"
				disabled={disabled || busy}
				onclick={() => {
					value = '';
					uploadError = '';
				}}
			>
				{inherited ? $t('transcriptPdf.useInherited') : $t('transcriptPdf.remove')}
			</button>
		{/if}
	{/snippet}
	<input
		type="file"
		accept="application/pdf,.pdf"
		hidden
		bind:this={input}
		onchange={() => {
			const file = input.files?.[0];
			input.value = '';
			void upload(file);
		}}
	/>
	{#if uploadError}<p role="alert" class="mt-2 text-sm text-red-700">{uploadError}</p>{/if}
</TranscriptPdfCard>
