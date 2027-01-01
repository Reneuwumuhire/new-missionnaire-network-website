<script lang="ts">
	import { onMount } from 'svelte';
	import { invoke } from '@tauri-apps/api/core';
	import { broadcast, isStreaming, mediaBusy, pickMimeType } from '../lib/broadcast.svelte';
	import NetworkHistory from './NetworkHistory.svelte';
	import DestinationsPanel from './DestinationsPanel.svelte';
	import Icon, { type IconName } from './Icon.svelte';
	import { LOCALES, THEMES, applyTheme, i18n, setLocale, t, theme } from '../lib/i18n.svelte';
	import {
		HQ_BITRATES_KBPS,
		LQ_BITRATES_KBPS,
		LQ_LIMIT_BYTES,
		persist,
		resetLayout,
		stageableSettings,
		studio,
		type Destination
	} from '../lib/state.svelte';
	import { appUpdate, checkForUpdate, downloadPercent, installUpdate } from '../lib/updater.svelte';

	let {
		onclose,
		onconfigure,
		initialPage = 'general'
	}: {
		onclose: () => void;
		onconfigure: () => void;
		initialPage?: 'general' | 'output' | 'about';
	} = $props();

	// Nothing here reaches the show until Apply, the way OBS's Settings window
	// works. Changing the resolution or the bitrate mid-service by mis-clicking
	// a chip is not something an operator should be able to do by accident.
	//
	// The layout is not staged: the splitters write to it from outside this
	// dialog, so applying a copy taken when it opened would undo whatever was
	// dragged in the meantime. Reset Layout stays an immediate action for the
	// same reason — it is a command, not a setting.
	let draft = $state({
		settings: stageableSettings(studio.settings),
		destinations: $state.snapshot(
			studio.destinations.filter((destination) => !destination.managed)
		) as Destination[],
		locale: i18n.locale
	});

	const dirty = $derived(
		JSON.stringify(draft.settings) !== JSON.stringify(stageableSettings(studio.settings)) ||
			JSON.stringify(draft.destinations) !==
				JSON.stringify(
					$state.snapshot(studio.destinations.filter((destination) => !destination.managed))
				) ||
			draft.locale !== i18n.locale
	);

	function apply() {
		Object.assign(studio.settings, $state.snapshot(draft.settings));
		studio.destinations = [
			...studio.destinations.filter((destination) => destination.managed),
			...($state.snapshot(draft.destinations) as Destination[])
		];
		if (draft.locale !== i18n.locale) setLocale(draft.locale);
		persist();
	}

	// Categories down the left, one page at a time — OBS's Settings window.
	// Destinations live under `Stream` here for the same reason they do there.
	type Page =
		'general' | 'stream' | 'output' | 'video' | 'layout' | 'advanced' | 'history' | 'about';
	const PAGES: { id: Page; label: () => string; icon: IconName }[] = [
		{ id: 'general', label: () => t('settings.general'), icon: 'gear' },
		{ id: 'stream', label: () => t('settings.stream'), icon: 'monitor' },
		{ id: 'output', label: () => t('settings.output'), icon: 'film' },
		{ id: 'video', label: () => t('settings.video'), icon: 'image' },
		{ id: 'layout', label: () => t('settings.layout'), icon: 'alignLeft' },
		{ id: 'advanced', label: () => t('settings.advanced'), icon: 'gear' },
		{ id: 'history', label: () => t('network.history'), icon: 'alignLeft' },
		{ id: 'about', label: () => t('settings.about'), icon: 'music' }
	];

	let page = $state<Page>('general');
	$effect(() => {
		page = initialPage;
	});

	interface FfmpegInfo {
		path: string;
		version: string;
		hardware_h264: boolean;
	}

	let ffmpeg = $state<FfmpegInfo | null>(null);
	let ffmpegError = $state<string | null>(null);
	let logsError = $state<string | null>(null);
	async function openLogsFolder() {
		logsError = null;
		try {
			await invoke('open_logs_folder');
		} catch (error) {
			logsError = String(error);
		}
	}
	const mime = pickMimeType();
	const updateBlocked = $derived(mediaBusy());
	const hqMbPerHour = $derived(Math.round((draft.settings.recordingHqBitrateKbps * 3600) / 8000));
	const lqMinutes = $derived(
		Math.floor((LQ_LIMIT_BYTES * 8) / (draft.settings.recordingLqBitrateKbps * 1000 * 60))
	);

	onMount(async () => {
		try {
			ffmpeg = await invoke<FfmpegInfo>('check_ffmpeg');
		} catch (err) {
			ffmpegError = String(err);
		}
	});

	const RESOLUTIONS: [number, number, string][] = [
		[854, 480, '480p'],
		[1280, 720, '720p'],
		[1920, 1080, '1080p']
	];

	// Bitrates that YouTube recommends and that a modest upstream can hold.
	const SUGGESTED: Record<string, number> = { '480p': 1800, '720p': 3500, '1080p': 6000 };

	function setResolution(width: number, height: number, label: string) {
		draft.settings.width = width;
		draft.settings.height = height;
		draft.settings.videoBitrateKbps = SUGGESTED[label];
	}

	const uploadMbps = $derived(
		Math.round(((draft.settings.videoBitrateKbps + draft.settings.audioBitrateKbps) * 1.3) / 100) /
			10
	);
</script>

<div class="flex min-h-[26rem]">
	<nav class="w-40 shrink-0 border-r border-ink-700 bg-ink-850 py-2">
		{#each PAGES as entry (entry.id)}
			<button
				class="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] transition-colors {page ===
				entry.id
					? 'bg-primary text-black'
					: 'text-muted hover:bg-fg/5 hover:text-fg'}"
				onclick={() => (page = entry.id)}
			>
				<Icon name={entry.icon} size={14} />
				{entry.label()}
			</button>
		{/each}
	</nav>

	<div class="min-w-0 flex-1">
		{#if page === 'stream'}
			<DestinationsPanel bind:destinations={draft.destinations} />
		{:else}
			<div class="space-y-5 p-4">
				{#if page === 'general'}
					<div class="grid grid-cols-2 gap-3">
						<label class="block"
							><span class="studio-label">Main site URL</span><input
								class="studio-input w-full"
								type="url"
								bind:value={draft.settings.mainSiteUrl}
							/></label
						>
						<label class="block"
							><span class="studio-label">Admin site URL</span><input
								class="studio-input w-full"
								type="url"
								bind:value={draft.settings.adminSiteUrl}
							/></label
						>
					</div>
					<label class="block">
						<span class="studio-label">{t('transitions.defaultDuration')}</span>
						<span class="flex items-center gap-2 text-[12px] text-muted">
							<input
								type="number"
								min="50"
								max="10000"
								class="studio-input h-8 w-24 text-right tabular-nums"
								value={draft.settings.transitionMs}
								onchange={(event) => {
									const value = event.currentTarget.valueAsNumber;
									if (Number.isFinite(value))
										draft.settings.transitionMs = Math.min(10000, Math.max(50, Math.round(value)));
									event.currentTarget.value = String(draft.settings.transitionMs);
								}}
							/>
							<span>ms</span>
						</span>
					</label>
					<div>
						<span class="studio-label">{t('settings.language')}</span>
						<div class="flex gap-1">
							{#each LOCALES as option (option.id)}
								<button
									class="studio-chip flex-1 {draft.locale === option.id
										? 'bg-primary/20 text-accent'
										: ''}"
									onclick={() => (draft.locale = option.id)}>{option.label}</button
								>
							{/each}
						</div>
					</div>

					<div>
						<span class="studio-label">{t('settings.theme')}</span>
						<!-- Applied on click rather than staged behind Apply, like the
						     layout above it: which theme suits the room is a question you
						     answer by looking, and nothing on air changes either way. -->
						<div class="flex gap-1">
							{#each THEMES as option (option.id)}
								<button
									class="studio-chip flex-1 {theme.current === option.id
										? 'bg-primary/20 text-accent'
										: ''}"
									aria-pressed={theme.current === option.id}
									onclick={() => applyTheme(option.id)}>{option.label()}</button
								>
							{/each}
						</div>
						<p class="mt-1.5 text-[12px] leading-relaxed text-muted">{t('settings.themeHint')}</p>
					</div>
				{/if}

				{#if page === 'output'}
					<div>
						<span class="studio-label">{t('settings.recording')}</span>
						<div class="flex gap-1">
							{#each ['off', 'local', 'cloud', 'both'] as mode}
								<button
									class="studio-chip flex-1 {draft.settings.recordingMode === mode
										? 'bg-primary/20 text-accent'
										: ''}"
									disabled={studio.service.type === 'live' && mode === 'off'}
									onclick={() =>
										(draft.settings.recordingMode = mode as typeof draft.settings.recordingMode)}
									>{t(`recording.${mode}` as never)}</button
								>
							{/each}
						</div>
						<p class="mt-1 text-[12px] text-muted">{t('settings.recordingHint')}</p>
					</div>
					{#if draft.settings.recordingMode === 'local' || draft.settings.recordingMode === 'both'}
						<label class="block">
							<span class="studio-label">{t('settings.recordingFormat')}</span>
							<select
								class="studio-input studio-select w-full"
								bind:value={draft.settings.recordingFormat}
							>
								<option value="audio">{t('settings.recordingAudio')}</option>
								<option value="dual">{t('settings.recordingPair')}</option>
								<option value="video">{t('settings.recordingVideo')}</option>
								<option value="both">{t('settings.recordingBoth')}</option>
							</select>
						</label>
						{#if draft.settings.recordingFormat === 'dual'}
							<div class="space-y-2">
								<div class="grid grid-cols-2 gap-3">
									<div>
										<label class="block">
											<span class="studio-label">{t('settings.hqQuality')}</span>
											<select
												class="studio-input studio-select w-full"
												bind:value={draft.settings.recordingHqBitrateKbps}
											>
												{#each HQ_BITRATES_KBPS as kbps}
													<option value={kbps}>{kbps} kb/s</option>
												{/each}
											</select>
										</label>
										<p class="mt-1 text-[12px] text-muted">
											{t('settings.hqSize', { mb: hqMbPerHour })}
										</p>
									</div>
									<div>
										<label class="block">
											<span class="studio-label">{t('settings.lqQuality')}</span>
											<select
												class="studio-input studio-select w-full"
												bind:value={draft.settings.recordingLqBitrateKbps}
											>
												{#each LQ_BITRATES_KBPS as kbps}
													<option value={kbps}>{kbps} kb/s</option>
												{/each}
											</select>
										</label>
										<p class="mt-1 text-[12px] text-muted">
											{t('settings.lqDuration', { minutes: lqMinutes })}
										</p>
									</div>
								</div>
								<p class="text-[12px] leading-relaxed text-muted">
									{t('settings.recordingPairHint')}
								</p>
							</div>
						{:else}
							<label class="block">
								<span class="studio-label">{t('settings.recordingAudioQuality')}</span>
								<select
									class="studio-input studio-select w-full"
									bind:value={draft.settings.recordingAudioBitrateKbps}
								>
									{#each [96, 128, 160, 192, 320] as kbps}
										<option value={kbps}>{kbps} kb/s</option>
									{/each}
								</select>
							</label>
							{#if draft.settings.recordingFormat !== 'audio'}
								<label class="block">
									<span class="studio-label">{t('settings.recordingVideoQuality')}</span>
									<select
										class="studio-input studio-select w-full"
										bind:value={draft.settings.recordingVideoBitrateKbps}
									>
										<option value={1500}>{t('settings.recordingCompact')} — 1.5 Mb/s</option>
										<option value={3500}>{t('settings.recordingStandard')} — 3.5 Mb/s</option>
										<option value={6000}>{t('settings.recordingHigh')} — 6 Mb/s</option>
									</select>
								</label>
							{/if}
							<p class="text-[12px] text-muted">{t('settings.recordingQualityHint')}</p>
						{/if}
					{/if}
					{#if draft.settings.recordingMode === 'cloud' || draft.settings.recordingMode === 'both'}
						<p
							class="border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-[12px] leading-relaxed text-success"
						>
							{t('settings.cloudRecordingManaged')}
						</p>
					{/if}

					{#if isStreaming()}
						<p
							class="border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] text-warning"
						>
							{t('settings.liveWarning')}
						</p>
					{/if}

					<label class="block">
						<span class="studio-label">
							{t('settings.videoBitrate', { kbps: draft.settings.videoBitrateKbps })}
						</span>
						<input
							type="range"
							min="800"
							max="9000"
							step="100"
							class="w-full accent-primary"
							value={draft.settings.videoBitrateKbps}
							oninput={(e) => {
								draft.settings.videoBitrateKbps = Number(
									(e.currentTarget as HTMLInputElement).value
								);
							}}
						/>
						<span class="text-[12px] text-muted">
							{t('settings.uploadHint', { mbps: uploadMbps })}
						</span>
					</label>

					<div>
						<span class="studio-label">{t('settings.audioBitrate')}</span>
						<div class="flex gap-1">
							{#each [96, 128, 160, 192] as kbps (kbps)}
								<button
									class="studio-chip flex-1 {draft.settings.audioBitrateKbps === kbps
										? 'bg-primary/20 text-accent'
										: ''}"
									onclick={() => {
										draft.settings.audioBitrateKbps = kbps;
									}}>{kbps}</button
								>
							{/each}
						</div>
					</div>

					<div>
						<span class="studio-label">{t('settings.encoder')}</span>
						<div class="flex gap-1">
							<button
								class="studio-chip flex-1 {draft.settings.encoder === 'hardware'
									? 'bg-primary/20 text-accent'
									: ''}"
								disabled={!ffmpeg?.hardware_h264}
								onclick={() => {
									draft.settings.encoder = 'hardware';
								}}>{t('settings.hardware')}</button
							>
							<button
								class="studio-chip flex-1 {draft.settings.encoder === 'software'
									? 'bg-primary/20 text-accent'
									: ''}"
								onclick={() => {
									draft.settings.encoder = 'software';
								}}>{t('settings.software')}</button
							>
						</div>
						<p class="mt-1 text-[12px] text-muted">
							{t(
								ffmpeg && !ffmpeg.hardware_h264
									? 'settings.hardwareUnavailable'
									: 'settings.encoderHint'
							)}
						</p>
					</div>
				{/if}

				{#if page === 'video'}
					<div>
						<span class="studio-label">{t('settings.resolution')}</span>
						<div class="flex gap-1">
							{#each RESOLUTIONS as [width, height, label] (label)}
								<button
									class="studio-chip flex-1 {draft.settings.width === width
										? 'bg-primary/20 text-accent'
										: ''}"
									onclick={() => setResolution(width, height, label)}>{label}</button
								>
							{/each}
						</div>
					</div>

					<div>
						<span class="studio-label">{t('settings.fps')}</span>
						<div class="flex gap-1">
							{#each [24, 25, 30, 60] as fps (fps)}
								<button
									class="studio-chip flex-1 {draft.settings.fps === fps
										? 'bg-primary/20 text-accent'
										: ''}"
									onclick={() => {
										draft.settings.fps = fps;
									}}>{fps}</button
								>
							{/each}
						</div>
					</div>
				{/if}

				{#if page === 'video'}
					<label class="flex items-start gap-2 border-t border-ink-700 pt-4 text-[13px] text-fg/75">
						<input
							type="checkbox"
							class="mt-0.5 accent-primary"
							checked={draft.settings.barsWhenNoSource}
							onchange={(e) => {
								draft.settings.barsWhenNoSource = (e.currentTarget as HTMLInputElement).checked;
							}}
						/>
						<span>
							{t('settings.testPattern')}
							<span class="mt-0.5 block text-[12px] leading-relaxed text-muted">
								{t('settings.testPatternHint')}
							</span>
						</span>
					</label>
				{/if}

				{#if page === 'layout'}
					<div>
						<span class="studio-label">{t('settings.layout')}</span>
						<button class="studio-chip" onclick={resetLayout}>{t('settings.resetLayout')}</button>
						<p class="mt-1 text-[12px] leading-relaxed text-muted">{t('settings.layoutHint')}</p>
					</div>
				{/if}

				{#if page === 'advanced'}
					<div>
						<span class="studio-label">{t('settings.developerConfiguration')}</span>
						<p class="mb-3 text-[12px] leading-relaxed text-muted">
							{t('settings.developerConfigurationHint')}
						</p>
						<button class="studio-chip" onclick={onconfigure}>Import configuration (.env)</button>
					</div>
				{/if}

				{#if page === 'history'}
					<NetworkHistory />
				{/if}
				{#if page === 'about'}
					<div class="border border-ink-700 bg-ink-850 p-3">
						<div class="flex items-start justify-between gap-4">
							<div class="min-w-0">
								<span class="studio-label">Missionnaire Studio</span>
								<p class="font-mono text-[12px] text-muted">
									{t('update.currentVersion', { version: appUpdate.currentVersion || '—' })}
								</p>
								{#if appUpdate.phase === 'checking'}
									<p class="mt-1 text-[12px] text-muted">{t('update.checking')}</p>
								{:else if appUpdate.phase === 'current'}
									<p class="mt-1 text-[12px] text-success">{t('update.current')}</p>
								{:else if appUpdate.phase === 'available'}
									<p class="mt-1 text-[12px] text-accent">
										{t('update.available', { version: appUpdate.availableVersion ?? '' })}
									</p>
								{:else if appUpdate.phase === 'downloading'}
									<p class="mt-1 text-[12px] text-accent">
										{t('update.downloading', { percent: downloadPercent() })}
									</p>
								{:else if appUpdate.phase === 'installing'}
									<p class="mt-1 text-[12px] text-accent">{t('update.installing')}</p>
								{:else if appUpdate.phase === 'restarting'}
									<p class="mt-1 text-[12px] text-accent">{t('update.restarting')}</p>
								{:else if appUpdate.phase === 'error'}
									<p class="mt-1 break-words text-[12px] text-danger">
										{t('update.error', { message: appUpdate.error ?? '' })}
									</p>
								{/if}
								{#if updateBlocked && appUpdate.phase === 'available'}
									<p class="mt-1 text-[12px] text-warning">{t('update.blocked')}</p>
								{/if}
							</div>
							{#if appUpdate.phase === 'available'}
								<button
									class="studio-chip shrink-0 border-primary/50 bg-primary/20 text-accent"
									disabled={updateBlocked}
									onclick={() => void installUpdate()}>{t('update.installRestart')}</button
								>
							{:else}
								<button
									class="studio-chip shrink-0"
									disabled={['checking', 'downloading', 'installing', 'restarting'].includes(
										appUpdate.phase
									)}
									onclick={() => void checkForUpdate()}>{t('update.check')}</button
								>
							{/if}
						</div>
						{#if appUpdate.phase === 'downloading'}
							<div class="mt-2 h-1 overflow-hidden rounded-full bg-fg/10">
								<div class="h-full bg-primary" style="width: {downloadPercent()}%"></div>
							</div>
						{/if}
					</div>

					<div class="space-y-1.5 font-mono text-[12px]">
						<span class="studio-label font-body">{t('settings.system')}</span>
						{#if ffmpegError}
							<p class="text-danger">{ffmpegError}</p>
						{:else if ffmpeg}
							<p class="text-muted">{ffmpeg.version}</p>
							<p class="text-muted">{ffmpeg.path}</p>
							<p class="text-muted">
								{t('settings.hardwareEncoding', {
									state: ffmpeg.hardware_h264 ? t('settings.available') : t('settings.unavailable')
								})}
							</p>
						{:else}
							<p class="text-muted">{t('settings.checking')}</p>
						{/if}
						<p class="text-muted">
							{t('settings.capture', { mime: mime ?? t('settings.unavailable') })}
						</p>
					</div>
				{/if}
				{#if page === 'history' || page === 'about'}
					<div class="border-t border-ink-700 pt-4">
						<button class="studio-chip" onclick={() => void openLogsFolder()}>
							{t('settings.openLogs')}
						</button>
						<p class="mt-2 text-muted">{t('settings.logsHint')}</p>
						{#if logsError}<p class="mt-2 text-danger">{logsError}</p>{/if}
					</div>
				{/if}
				{#if page === 'about'}
					{#if broadcast.command.length > 0}
						<details class="border-t border-ink-700 pt-4">
							<summary class="cursor-pointer text-[12px] text-muted">
								{t('settings.ffmpegCommand')}
							</summary>
							<pre
								class="mt-2 overflow-x-auto whitespace-pre-wrap break-all bg-ink-950 p-2 font-mono text-[12px] text-muted">{broadcast.command.join(
									' '
								)}</pre>
						</details>
					{/if}

					{#if broadcast.log.length > 0}
						<details class="border-t border-ink-700 pt-4">
							<summary class="cursor-pointer text-[12px] text-muted">
								{t('settings.ffmpegLog', { count: broadcast.log.length })}
							</summary>
							<pre
								class="mt-2 max-h-52 overflow-y-auto whitespace-pre-wrap break-all bg-ink-950 p-2 font-mono text-[12px] text-muted">{broadcast.log
									.slice(-40)
									.join('\n')}</pre>
						</details>
					{/if}
				{/if}
			</div>
		{/if}
	</div>
</div>

<!-- OBS's Cancel / Apply / OK, and for the same reason: an operator who
     mis-clicks a resolution chip during a service has not changed anything
     until they say so. Closing the dialog any other way — Escape, the cross,
     a click outside — discards, which is what Cancel means. -->
<footer
	class="sticky bottom-0 z-10 flex shrink-0 items-center gap-2 border-t border-ink-700 bg-ink-850 px-4 py-3"
>
	<span class="min-w-0 flex-1 truncate text-[12px] {dirty ? 'text-warning' : 'text-muted'}">
		{dirty ? t('settings.unsaved') : t('settings.saved')}
	</span>
	<button class="studio-chip px-3" onclick={onclose}>{t('common.cancel')}</button>
	<button class="studio-chip px-3" disabled={!dirty} onclick={apply}>{t('settings.apply')}</button>
	<button
		class="studio-chip bg-primary/20 px-3 text-accent"
		onclick={() => {
			apply();
			onclose();
		}}>{t('settings.save')}</button
	>
</footer>
