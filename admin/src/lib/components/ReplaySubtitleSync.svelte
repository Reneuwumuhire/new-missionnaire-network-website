<script lang="ts">
	import { onMount } from 'svelte';
	import { t } from '$lib/i18n';
	import { findCueIndex, parseSrt, type SrtCue } from '$lib/utils/srt';
	import { MAX_SUBTITLE_OFFSET_MS, type Recording } from '$lib/models/recording';

	let {
		recording,
		onClose,
		onSaved
	}: {
		recording: Recording;
		onClose: () => void;
		onSaved: () => void;
	} = $props();

	const secondaryButton =
		'rounded border border-stone-300 bg-white px-2.5 py-2 text-sm font-medium text-stone-700 hover:border-missionnaire-700 hover:text-missionnaire-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-missionnaire-700 disabled:opacity-50';

	let dialog: HTMLDialogElement;
	let audio = $state<HTMLAudioElement>();
	let loading = $state(true);
	let subtitle = $state<{ filename: string; offsetIntoRecordingMs: number | null } | null>(null);
	let cues = $state<SrtCue[]>([]);
	let previewUnavailable = $state(false);
	let loadError = $state(false);
	let audioReady = $state(false);
	let audioUnavailable = $state(false);
	let seeking = $state(false);
	let currentTime = $state(0);
	let markedStartMs = $state<number | null>(null);
	let seconds = $state<number | undefined>();
	let saving = $state(false);
	let saveError = $state(false);

	const offsetMs = $derived(seconds === undefined ? null : Math.round(seconds * 1000));
	const offsetOutOfRange = $derived(
		offsetMs !== null && Math.abs(offsetMs) > MAX_SUBTITLE_OFFSET_MS
	);
	const canSave = $derived(
		subtitle !== null &&
			offsetMs !== null &&
			!offsetOutOfRange &&
			offsetMs !== subtitle.offsetIntoRecordingMs
	);
	const firstCue = $derived(cues[0]);
	const cue = $derived(cues[findCueIndex(cues, currentTime * 1000 - (offsetMs ?? 0))]);

	onMount(() => {
		dialog.showModal();
		const controller = new AbortController();
		void loadSubtitle(controller.signal);
		return () => controller.abort();
	});

	async function loadSubtitle(signal: AbortSignal) {
		const endpoint = `/api/recordings/${recording._id}`;
		try {
			const res = await fetch(`${endpoint}/auto-correct`, { signal });
			if (!res.ok) throw new Error();
			const data = (await res.json()) as { subtitle: typeof subtitle };
			subtitle = data.subtitle;
			if (subtitle?.offsetIntoRecordingMs != null) seconds = subtitle.offsetIntoRecordingMs / 1000;
		} catch {
			if (!signal.aborted) loadError = true;
		} finally {
			if (!signal.aborted) loading = false;
		}

		if (!subtitle || !recording.s3_url || signal.aborted) return;
		try {
			const res = await fetch(`${endpoint}/subtitle`, { signal });
			if (!res.ok) throw new Error();
			cues = parseSrt(await res.text());
			previewUnavailable = cues.length === 0;
		} catch {
			if (!signal.aborted) previewUnavailable = true;
		}
	}

	function nudge(deltaMs: number) {
		seconds = ((offsetMs ?? 0) + deltaMs) / 1000;
		clearMarkedStart();
	}

	function clearMarkedStart() {
		markedStartMs = null;
		saveError = false;
	}

	function markStartHere() {
		if (!audioReady || !audio || audio.seeking || !firstCue) return;
		const playheadMs = Math.round(audio.currentTime * 1000);
		seconds = (playheadMs - firstCue.startMs) / 1000;
		markedStartMs = playheadMs;
		saveError = false;
	}

	function formatPlayhead(ms: number) {
		const hours = Math.floor(ms / 3600000);
		const time = new Date(ms % 3600000).toISOString().slice(14, 23);
		return hours ? `${hours}:${time}` : time;
	}

	async function save() {
		if (!canSave || saving) return;
		saving = true;
		saveError = false;
		try {
			const res = await fetch(`/api/recordings/${recording._id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ subtitle_offset_into_recording_ms: offsetMs })
			});
			if (!res.ok) throw new Error();
			dialog.close();
			onSaved();
		} catch {
			saveError = true;
		} finally {
			saving = false;
		}
	}
</script>

<dialog
	bind:this={dialog}
	aria-labelledby="replay-sync-title"
	class="m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-lg bg-white p-0 text-stone-800 shadow-2xl"
	oncancel={(event) => {
		if (saving) event.preventDefault();
	}}
	onclose={onClose}
>
	<header class="border-b border-stone-200 px-5 py-4 sm:px-6">
		<h2 id="replay-sync-title" class="text-xl font-semibold">
			{$t('recordings.edit.subtitleResync')}
		</h2>
		<p class="mt-0.5 text-sm text-stone-600">{recording.title}</p>
	</header>

	<div class="space-y-5 px-5 py-5 sm:px-6">
		{#if loading}
			<p role="status" class="text-sm text-stone-600">{$t('recordings.edit.subtitleChecking')}</p>
		{:else if loadError}
			<p role="alert" class="text-sm text-red-800">{$t('recordings.sync.loadFailed')}</p>
		{:else if !subtitle}
			<p class="text-sm text-stone-600">{$t('recordings.sync.noFile')}</p>
		{:else}
			{#if recording.s3_url}
				<div class="rounded-md border border-stone-200 bg-stone-50 px-3 pb-3 pt-2.5">
					<audio
						bind:this={audio}
						bind:currentTime
						aria-label={$t('recordings.sync.audio')}
						class="mb-2 block h-10 w-full"
						src={recording.s3_url}
						preload="metadata"
						controls
						onloadedmetadata={() => (audioReady = true)}
						onseeking={() => (seeking = true)}
						onseeked={() => (seeking = false)}
						onerror={() => {
							audioReady = false;
							audioUnavailable = true;
						}}
					></audio>
					<div class="rounded border border-stone-200 bg-white px-3 py-2 text-sm leading-snug">
						{#if firstCue && !audioUnavailable}
							<p class="mb-1 text-xs font-medium text-stone-600">
								{$t(cue ? 'recordings.sync.previewCue' : 'recordings.sync.firstCue')}
							</p>
						{/if}
						<p class="whitespace-pre-line">
							{#if audioUnavailable}
								{$t('recordings.sync.audioUnavailable')}
							{:else if firstCue}
								{(cue ?? firstCue).text}
							{:else}
								{$t(
									previewUnavailable
										? 'recordings.sync.previewUnavailable'
										: 'recordings.sync.loadingPreview'
								)}
							{/if}
						</p>
					</div>
					{#if firstCue && !audioUnavailable}
						<div class="mt-3">
							<p id="replay-sync-mark-hint" class="mb-2 text-sm text-stone-600">
								{$t('recordings.sync.markHint')}
							</p>
							<button
								type="button"
								onclick={markStartHere}
								disabled={!audioReady || seeking || saving}
								aria-describedby="replay-sync-mark-hint"
								class="min-h-10 w-full rounded border border-missionnaire-700 bg-missionnaire-50 px-3 py-2 text-sm font-semibold text-missionnaire-800 hover:bg-missionnaire-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-missionnaire-700 disabled:opacity-50"
							>
								{$t('recordings.sync.markStart')}
							</button>
							<div role="status">
								{#if markedStartMs !== null}
									<p class="mt-2 text-sm font-medium tabular-nums text-stone-700">
										{$t('recordings.sync.startMarked', { time: formatPlayhead(markedStartMs) })}
									</p>
								{/if}
							</div>
						</div>
					{/if}
				</div>
			{/if}

			<details open={!recording.s3_url || previewUnavailable || audioUnavailable}>
				<summary
					class="cursor-pointer rounded text-sm font-semibold text-stone-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-missionnaire-700"
				>
					{$t('recordings.sync.fineTune')}
				</summary>
				<div class="mt-3">
					<div class="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
						<label for="replay-sync-offset" class="text-sm font-semibold">
							{$t('recordings.edit.subtitleOffsetLabel')}
						</label>
						<span class="min-w-0 break-all text-xs text-stone-600">{subtitle.filename}</span>
					</div>
					<div class="grid grid-cols-[1fr_4.5rem_1fr] gap-2 sm:grid-cols-[1fr_6rem_1fr]">
						<button
							type="button"
							class={secondaryButton}
							onclick={() => nudge(-500)}
							disabled={saving}
						>
							{$t('recordings.sync.earlier')}
						</button>
						<input
							id="replay-sync-offset"
							type="number"
							step="any"
							min={-MAX_SUBTITLE_OFFSET_MS / 1000}
							max={MAX_SUBTITLE_OFFSET_MS / 1000}
							bind:value={seconds}
							aria-describedby="replay-sync-hint"
							aria-invalid={offsetOutOfRange}
							disabled={saving}
							oninput={clearMarkedStart}
							class="w-full rounded border border-stone-300 px-2 py-1.5 text-center text-sm tabular-nums focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-missionnaire-700"
						/>
						<button
							type="button"
							class={secondaryButton}
							onclick={() => nudge(500)}
							disabled={saving}
						>
							{$t('recordings.sync.later')}
						</button>
					</div>
					<p id="replay-sync-hint" class="mt-2 text-sm text-stone-600">
						{$t('recordings.sync.hint')}
					</p>
				</div>
			</details>
			{#if offsetOutOfRange}
				<p role="alert" class="text-sm text-red-800">{$t('recordings.sync.offsetLimit')}</p>
			{/if}
			{#if saveError}
				<p role="alert" class="text-sm text-red-800">{$t('audio.trim.subtitleSyncFailed')}</p>
			{/if}
		{/if}
	</div>

	<footer class="flex flex-wrap justify-end gap-2 border-t border-stone-200 px-5 py-3.5 sm:px-6">
		<button type="button" onclick={() => dialog.close()} disabled={saving} class={secondaryButton}>
			{$t('recordings.common.close')}
		</button>
		{#if subtitle}
			<button
				type="button"
				onclick={save}
				disabled={!canSave || saving}
				class="rounded bg-missionnaire-700 px-4 py-2 text-sm font-semibold text-white hover:bg-missionnaire-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-missionnaire-700 disabled:opacity-50"
			>
				{saving ? $t('recordings.common.saving') : $t('recordings.sync.save')}
			</button>
		{/if}
	</footer>
</dialog>

<style>
	dialog::backdrop {
		background: rgb(28 25 23 / 64%);
	}
</style>
