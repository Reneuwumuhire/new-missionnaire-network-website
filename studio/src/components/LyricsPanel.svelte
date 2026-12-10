<script lang="ts">
	import { onMount } from 'svelte';
	import {
		anchorAt,
		clearSync,
		exportManualSrt,
		goTo,
		loadLines,
		loadSrt,
		lyrics,
		nudge,
		onAirLines,
		timedPositionMs
	} from '../lib/lyrics.svelte';
	import { t } from '../lib/i18n.svelte';
	import {
		hideLiveLyrics,
		prepareLiveSubtitles,
		syncLiveLyrics,
		liveSession,
		currentStudioSession,
		loadScheduledSubtitles
	} from '../lib/live-session.svelte';
	import { referenceSourceLayer } from '../lib/state.svelte';
	import {
		chooseReferenceAudio,
		hideReferenceSubtitles,
		referenceMatcher,
		resumeReferenceMatching,
		sermonBeginsNow,
		useReferenceSource
	} from '../lib/reference-match.svelte';

	let fileInput = $state<HTMLInputElement | null>(null);
	let pasteOpen = $state(false);
	let pasteText = $state('');
	let notice = $state<string | null>(null);
	let now = $state(Date.now());
	let listEl = $state<HTMLDivElement | null>(null);

	onMount(() => {
		const timer = setInterval(() => (now = Date.now()), 200);
		return () => clearInterval(timer);
	});

	const live = $derived(onAirLines(now, true));
	const positionMs = $derived(timedPositionMs(now, true));
	const activeIndex = $derived(live.index);

	$effect(() => {
		const source = referenceSourceLayer();
		if (!source && referenceMatcher.sourceId) useReferenceSource(null);
		else if (source && source.id !== referenceMatcher.sourceId)
			useReferenceSource(source.id, source.name);
	});

	// Keep the line being sung in view without stealing focus from the operator.
	$effect(() => {
		const index = activeIndex;
		if (index < 0 || !listEl) return;
		listEl.querySelector<HTMLElement>(`[data-index="${index}"]`)?.scrollIntoView({
			block: 'nearest',
			behavior: 'smooth'
		});
	});

	async function onFile(event: Event) {
		const input = event.target as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;
		const text = await file.text();
		if (file.name.toLowerCase().endsWith('.srt')) {
			const count = loadSrt(text, file.name);
			notice = count ? t('lyrics.loadedCues', { count }) : t('lyrics.unreadableSrt');
			if (count) void prepareLiveSubtitles().then((uploaded) => uploaded && syncLiveLyrics());
		} else {
			const count = loadLines(text, file.name);
			notice = count ? t('lyrics.loadedLines', { count }) : t('lyrics.emptyFile');
		}
	}

	function startTimed(cueStartMs: number) {
		lyrics.onAir = true;
		lyrics.followLayerId = null;
		anchorAt(cueStartMs);
		void syncLiveLyrics();
	}

	function adjust(deltaMs: number) {
		nudge(deltaMs);
		void syncLiveLyrics();
	}

	async function stopTimed() {
		if (referenceMatcher.fileName || referenceMatcher.sourceId) {
			await hideReferenceSubtitles();
			return;
		}
		lyrics.onAir = false;
		clearSync();
		await hideLiveLyrics();
	}

	function applyPaste() {
		const count = loadLines(pasteText, t('lyrics.pastedName'));
		notice = count ? t('lyrics.loadedLines', { count }) : t('lyrics.nothingToLoad');
		pasteOpen = false;
		pasteText = '';
	}

	function downloadSrt() {
		const srt = exportManualSrt();
		if (!srt.trim()) {
			notice = t('lyrics.noTimings');
			return;
		}
		const url = URL.createObjectURL(new Blob([srt], { type: 'text/plain;charset=utf-8' }));
		const a = document.createElement('a');
		a.href = url;
		a.download = `${(lyrics.fileName || 'subtitles').replace(/\.[^.]+$/, '')}.srt`;
		a.click();
		URL.revokeObjectURL(url);
	}

	function fmt(ms: number): string {
		const total = Math.max(0, Math.floor(ms / 1000));
		const m = String(Math.floor(total / 60)).padStart(2, '0');
		const s = String(total % 60).padStart(2, '0');
		const h = Math.floor(total / 3600);
		return h > 0
			? `${h}:${String(Math.floor((total % 3600) / 60)).padStart(2, '0')}:${s}`
			: `${m}:${s}`;
	}

	const referenceStatus = $derived.by(() => {
		switch (referenceMatcher.status) {
			case 'loading':
				return t('lyrics.referenceLoading');
			case 'armed':
				return t('lyrics.referenceArmed');
			case 'searching':
				return t('lyrics.referenceSearching');
			case 'locked':
				return t('lyrics.referenceLocked', {
					position: fmt(referenceMatcher.positionMs ?? 0),
					score: Math.round((referenceMatcher.score ?? 1) * 100)
				});
			case 'recovering':
				return t('lyrics.referenceRecovering');
			case 'error':
				return referenceMatcher.error ?? t('lyrics.referenceIdle');
			default:
				return t('lyrics.referenceIdle');
		}
	});

	const rows = $derived(
		lyrics.mode === 'timed'
			? lyrics.cues.map((cue, index) => ({ index, time: fmt(cue.startMs), text: cue.text }))
			: lyrics.lines.map((text, index) => ({
					index,
					time: lyrics.taps[index] === null ? '—' : fmt(lyrics.taps[index]!),
					text
				}))
	);
</script>

<input bind:this={fileInput} type="file" accept=".srt,.txt" class="hidden" onchange={onFile} />

<div class="flex h-full min-h-0 flex-col">
	<!-- ── On-air readout ─────────────────────────────────── -->
	<div class="border-b border-ink-700 bg-ink-850 px-4 py-3">
		<div class="flex items-center justify-between">
			<span class="text-[12px] font-semibold text-muted">{t('lyrics.onAir')}</span>
			<button
				class="studio-chip {lyrics.onAir
					? 'bg-emerald-500/15 text-success'
					: 'bg-red-500/20 text-danger'}"
				onclick={() => {
					lyrics.onAir = !lyrics.onAir;
					if (lyrics.mode !== 'timed') return;
					if (lyrics.onAir) void syncLiveLyrics();
					else void hideLiveLyrics();
				}}
				title={t('lyrics.toggleHint')}
			>
				{lyrics.onAir ? t('lyrics.shown') : t('lyrics.hidden')}
			</button>
		</div>
		<p
			class="mt-2 min-h-[2.5rem] whitespace-pre-wrap text-lg font-semibold leading-snug {live.current
				? 'border-l-2 border-primary bg-primary/10 px-2 py-1 text-fg'
				: 'text-muted'}"
		>
			{live.current || '—'}
		</p>
		{#if liveSession.activeId && lyrics.mode === 'timed' && lyrics.srtText}
			<p
				class="mt-1 text-[12px] {liveSession.subtitleStatus === 'synced'
					? 'text-success'
					: 'text-muted'}"
				role="status"
			>
				{liveSession.subtitleStatus === 'synced'
					? t('lyrics.websiteSynced')
					: liveSession.subtitleStatus === 'error'
						? t('lyrics.websiteRetrying')
						: liveSession.subtitleStatus === 'syncing'
							? t('lyrics.websiteUpdating')
							: t('lyrics.websiteWaiting')}
			</p>
		{/if}
		{#if liveSession.subtitleError}
			<p class="mt-1 break-words text-[12px] text-warning">{liveSession.subtitleError}</p>
		{/if}
		{#if live.next}
			<p class="mt-2 truncate text-[12px] text-muted">
				<span class="mr-1 font-semibold">{t('lyrics.upNext')}</span>
				{live.next}
			</p>
		{/if}
	</div>

	<!-- ── Load ───────────────────────────────────────────── -->
	<div class="flex flex-wrap items-center gap-2 border-b border-ink-700 px-3 py-2">
		<button class="studio-chip" onclick={() => fileInput?.click()}>{t('lyrics.open')}</button>
		{#if currentStudioSession()?.subtitle_srt_s3_key && liveSession.selectedId}
			<button
				class="studio-chip"
				disabled={liveSession.subtitleStatus === 'uploading'}
				onclick={() => void loadScheduledSubtitles(liveSession.selectedId!)}
				>{t('lyrics.useScheduled')}</button
			>
		{/if}
		<button class="studio-chip" onclick={() => (pasteOpen = !pasteOpen)}>{t('lyrics.paste')}</button
		>
		{#if lyrics.mode === 'manual' && lyrics.lines.length > 0}
			<button class="studio-chip" onclick={downloadSrt} title={t('lyrics.exportHint')}>
				{t('lyrics.exportSrt')}
			</button>
		{/if}
		{#if lyrics.fileName}
			<span class="ml-auto truncate text-[12px] text-muted">{lyrics.fileName}</span>
		{/if}
	</div>

	{#if pasteOpen}
		<div class="border-b border-ink-700 p-3">
			<textarea
				class="studio-input h-32 w-full resize-none font-mono text-xs"
				placeholder={t('lyrics.pastePlaceholder')}
				bind:value={pasteText}
			></textarea>
			<div class="mt-2 flex gap-2">
				<button class="studio-btn-primary" onclick={applyPaste}>{t('lyrics.load')}</button>
				<button class="studio-chip" onclick={() => (pasteOpen = false)}>{t('common.cancel')}</button
				>
			</div>
		</div>
	{/if}

	{#if notice}
		<p class="border-b border-ink-700 px-3 py-1.5 text-[12px] text-muted">{notice}</p>
	{/if}

	{#if lyrics.mode === 'timed'}
		<details class="border-b border-ink-700">
			<summary class="cursor-pointer px-3 py-2 text-[12px] text-muted hover:bg-fg/5">
				<span class="inline-flex max-w-[calc(100%-1.5rem)] align-middle items-center gap-2">
					<span class="min-w-0 truncate font-semibold text-fg/85" title={t('lyrics.referenceTitle')}
						>{t('lyrics.referenceTitle')}</span
					>
					<span
						class="max-w-[48%] shrink-0 truncate {referenceMatcher.status === 'error'
							? 'text-danger'
							: 'text-muted'}"
						title={referenceStatus}
					>
						{referenceMatcher.status === 'idle'
							? t('lyrics.referenceSetupNeeded')
							: referenceStatus}
					</span>
				</span>
			</summary>
			<div class="border-t border-ink-700 px-3 py-2">
				{#if referenceMatcher.fileName}
					<p class="mb-1 truncate text-[12px] text-muted" title={referenceMatcher.fileName}>
						{referenceMatcher.fileName}
					</p>
				{/if}
				<p
					class="text-[12px] leading-relaxed {referenceMatcher.status === 'error'
						? 'text-danger'
						: 'text-muted'}"
				>
					{referenceStatus}
				</p>
				{#if !referenceMatcher.fileName}
					<p class="mt-1 text-[12px] text-muted">{t('lyrics.referenceMissing')}</p>
				{:else if !referenceMatcher.sourceId}
					<p class="mt-1 text-[12px] text-muted">{t('lyrics.referenceSourceMissing')}</p>
				{/if}
				<div class="mt-2 flex flex-wrap gap-1.5">
					<button
						class="studio-chip"
						onclick={chooseReferenceAudio}
						disabled={referenceMatcher.status === 'loading'}
					>
						{t('lyrics.referenceAudio')}
					</button>
					{#if referenceMatcher.enabled}
						<button class="studio-chip" onclick={hideReferenceSubtitles}
							>{t('lyrics.referenceHide')}</button
						>
					{:else if referenceMatcher.fileName}
						<button class="studio-chip" onclick={resumeReferenceMatching}
							>{t('lyrics.referenceResume')}</button
						>
					{/if}
					<button
						class="studio-chip ml-auto"
						title={t('lyrics.referenceFallbackHint')}
						disabled={lyrics.cues.length === 0}
						onclick={sermonBeginsNow}
					>
						{t('lyrics.referenceFallback')}
					</button>
				</div>
			</div>
		</details>
	{/if}

	<!-- ── Transport ──────────────────────────────────────── -->
	{#if lyrics.mode === 'timed'}
		<div class="border-b border-ink-700 px-3 py-2.5">
			{#if lyrics.cues.length === 0}
				<p class="text-[12px] leading-relaxed text-muted">{t('lyrics.hintTimed')}</p>
			{:else if lyrics.anchorEpochMs === null}
				<button class="studio-btn-primary w-full" onclick={() => startTimed(0)}>
					{t('lyrics.start')}
				</button>
				<p class="mt-2 text-[12px] leading-relaxed text-muted">{t('lyrics.startHint')}</p>
			{:else}
				<div class="flex items-center justify-between">
					<span class="font-mono text-sm text-fg/80">{fmt(positionMs ?? 0)}</span>
					<span class="text-[12px] text-muted">
						{t('lyrics.offset', {
							value: `${lyrics.offsetMs > 0 ? '+' : ''}${(lyrics.offsetMs / 1000).toFixed(1)}`
						})}
					</span>
				</div>
				<div class="mt-2 flex flex-wrap items-center gap-1">
					<span class="text-[12px] text-muted">{t('lyrics.behind')}</span>
					{#each [-30000, -5000, -1000, 1000, 5000, 30000] as delta (delta)}
						<button class="studio-chip font-mono" onclick={() => adjust(delta)}>
							{delta > 0 ? '+' : '−'}{Math.abs(delta) / 1000}s
						</button>
					{/each}
					<span class="text-[12px] text-muted">{t('lyrics.ahead')}</span>
					<button class="studio-chip ml-auto" onclick={stopTimed}>{t('lyrics.stop')}</button>
				</div>
			{/if}
		</div>
	{:else}
		<div class="flex items-center gap-2 border-b border-ink-700 px-3 py-2.5">
			<button class="studio-chip" onclick={() => goTo(-1)} title={t('lyrics.clearHint')}>
				{t('lyrics.clear')}
			</button>
			<button class="studio-chip" onclick={() => goTo(Math.max(0, lyrics.index - 1))}>
				{t('lyrics.previous')}
			</button>
			<button class="studio-btn-primary flex-1" onclick={() => goTo(lyrics.index + 1)}>
				{t('lyrics.next')}
				<span class="ml-2 font-mono text-[12px]">{t('lyrics.spaceKey')}</span>
			</button>
			<span class="font-mono text-[12px] text-muted">
				{lyrics.index + 1}/{lyrics.lines.length}
			</span>
		</div>
	{/if}

	<!-- ── Line list ──────────────────────────────────────── -->
	<div bind:this={listEl} class="min-h-0 flex-1 overflow-y-auto">
		{#each rows as row (row.index)}
			<button
				data-index={row.index}
				aria-current={row.index === activeIndex ? 'true' : undefined}
				class="flex w-full items-start gap-3 border-b border-ink-800 px-3 py-2 text-left transition-colors hover:bg-primary/10 {row.index ===
				activeIndex
					? 'border-l-2 border-l-primary bg-primary/15'
					: ''}"
				onclick={() =>
					lyrics.mode === 'timed' ? startTimed(lyrics.cues[row.index].startMs) : goTo(row.index)}
				title={lyrics.mode === 'timed' ? t('lyrics.cueHintTimed') : t('lyrics.cueHintManual')}
			>
				<span class="w-12 shrink-0 pt-0.5 font-mono text-[12px] text-muted">{row.time}</span>
				<span
					class="min-w-0 flex-1 whitespace-pre-wrap text-[13px] leading-snug {row.index ===
					activeIndex
						? 'font-semibold text-fg'
						: 'text-fg/75'}">{row.text}</span
				>
			</button>
		{:else}
			<p class="px-3 py-6 text-center text-[12px] text-muted">{t('lyrics.emptyList')}</p>
		{/each}
	</div>
</div>
