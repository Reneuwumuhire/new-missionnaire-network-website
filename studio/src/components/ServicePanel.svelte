<script lang="ts">
	import { onMount } from 'svelte';
	import { broadcast } from '../lib/broadcast.svelte';
	import { loadSrt, lyrics } from '../lib/lyrics.svelte';
	import {
		listDevices,
		watchDevices,
		openLocalMedia,
		mediaVersion,
		type DeviceOption,
		type RegisteredLocalMedia
	} from '../lib/media.svelte';
	import Modal from './Modal.svelte';
	import {
		pickServiceFile,
		serviceFileError,
		subtitleContentError,
		audioUrlError
	} from '../lib/service-files';
	import { invoke } from '@tauri-apps/api/core';
	import type { Mixer } from '../lib/mixer';
	import { recording } from '../lib/recording.svelte';
	import {
		applyRouting,
		bindPreparedQueue,
		correctLiveTiming,
		endLiveSermon,
		liveReady,
		preparedReady,
		resetService,
		retryLiveRecording,
		selectServiceType,
		serviceRuntime,
		startLiveSermon,
		startPreparedProgramme,
		takeKrefeldLive
	} from '../lib/service-workflow.svelte';
	import { liveSession, prepareLiveSubtitles, syncLiveLyrics } from '../lib/live-session.svelte';
	import {
		activeScene,
		addAudioInput,
		makeLayer,
		persist,
		studio,
		type ServicePhase
	} from '../lib/state.svelte';

	let { mixer, setupOpen = $bindable(false) }: { mixer: Mixer | null; setupOpen?: boolean } =
		$props();
	let outputs = $state<DeviceOption[]>([]);
	let inputs = $state<DeviceOption[]>([]);
	let refreshing = $state(false);
	let fileError = $state('');
	let validatingFile = $state(false);
	let pickingFile = $state(false);
	let headphoneError = $state('');

	async function refreshDevices() {
		refreshing = true;
		try {
			[outputs, inputs] = await Promise.all([
				listDevices('audiooutput'),
				listDevices('audioinput')
			]);
		} finally {
			refreshing = false;
		}
	}
	onMount(() => watchDevices(refreshDevices));
	$effect(() => {
		if (setupOpen) void refreshDevices();
	});
	const outputAvailable = $derived(
		outputs.some((device) => device.deviceId === studio.settings.interpreterOutputDeviceId)
	);

	$effect(() => {
		const output = studio.settings.interpreterOutputDeviceId;
		if (mixer && output && outputAvailable) {
			void mixer.setReferenceOutput(output).then((ok) => {
				headphoneError = ok
					? ''
					: 'Could not route audio to these headphones. Reconnect them and select again.';
			});
		}
	});

	async function setHeadphones(deviceId: string) {
		const ok = await mixer?.setReferenceOutput(deviceId);
		headphoneError = ok
			? ''
			: 'Could not select this output. Check your headphones and system sound settings.';
		if (ok) studio.settings.interpreterOutputDeviceId = deviceId;
		persist();
	}

	type PreparedRole = 'openingLayerId' | 'sermonLayerId' | 'closingLayerId';
	async function chooseFile(role: PreparedRole | 'subtitle') {
		if (pickingFile) return;
		pickingFile = true;
		fileError = '';
		try {
			if (role === 'subtitle') {
				const file = await pickServiceFile('subtitle');
				if (file) await assignSubtitle(file);
			} else {
				const file = await invoke<RegisteredLocalMedia | null>('pick_local_media', {
					kind: 'audio'
				});
				if (file) await assignFile(role, file);
			}
		} catch (error) {
			fileError = String(error);
		} finally {
			pickingFile = false;
		}
	}
	const phaseNames: Record<ServicePhase, string> = {
		ready: 'Ready',
		opening: 'Opening music',
		sermon: 'Sermon',
		closing: 'Closing music / waiting',
		complete: 'Programme complete'
	};

	async function assignFile(role: PreparedRole, file: RegisteredLocalMedia) {
		fileError = serviceFileError(file, 'audio') ?? '';
		if (fileError) return;
		validatingFile = true;
		try {
			fileError =
				(await audioUrlError(
					`localmedia://localhost/media?id=${encodeURIComponent(file.token)}`
				)) ?? '';
		} catch {
			fileError = 'Could not read this audio file. Please try again.';
		} finally {
			validatingFile = false;
		}
		if (fileError) return;
		let layer = studio.scenes
			.flatMap((scene) => scene.layers)
			.find(({ id }) => id === studio.service[role]);
		if (!layer) {
			layer = makeLayer('video', file.name, {
				audioOnly: true,
				muted: true,
				fileName: file.name,
				filePath: file.path
			});
			activeScene().layers = [layer, ...activeScene().layers];
			studio.service[role] = layer.id;
		} else {
			layer.fileName = file.name;
			layer.filePath = file.path;
			layer.name = file.name;
		}
		openLocalMedia(layer, file.token);
		applyRouting();
		persist();
		bindPreparedQueue();
	}

	async function assignSubtitle(file: File) {
		fileError = serviceFileError(file, 'subtitle') ?? '';
		if (fileError) return;
		let text: string;
		try {
			text = await file.text();
		} catch {
			fileError = 'Could not read this file. Please try again.';
			return;
		}
		fileError = subtitleContentError(text) ?? '';
		if (fileError) return;
		loadSrt(text, file.name);
		studio.service.subtitleFileName = file.name;
		lyrics.onAir = false;
		serviceRuntime.error = null;
		persist();
		// Upload while service setup is still open, rather than leaving captions
		// visible only in Studio if the public side cannot receive them.
		if (!(await prepareLiveSubtitles())) {
			fileError = liveSession.error || 'Could not upload these subtitles.';
			return;
		}
		if (liveSession.activeId && !(await syncLiveLyrics()))
			fileError = liveSession.error || 'Could not attach these subtitles to the live session.';
	}

	function setKrefeld(id: string) {
		studio.service.krefeldLayerId = id || null;
		applyRouting();
		persist();
	}

	function setInterpreter(id: string) {
		if (id.startsWith('device:')) {
			const device = inputs.find((input) => input.deviceId === id.slice(7));
			if (!device) return;
			const source =
				studio.audioSources.find(
					(source) => source.kind === 'input' && source.deviceId === device.deviceId
				) ?? addAudioInput();
			source.deviceId = device.deviceId;
			source.name = device.label;
			id = source.id;
		}
		for (const source of studio.audioSources) {
			if (source.serviceRole === 'interpreter') source.serviceRole = undefined;
			if (source.id === id) source.serviceRole = 'interpreter';
		}
		applyRouting();
		persist();
	}

	const mediaLayers = $derived(
		studio.scenes
			.flatMap((scene) => scene.layers)
			.filter((layer) => ['screen', 'video'].includes(layer.kind) && !layer.audioOnly)
	);
	const interpreterId = $derived(
		studio.audioSources.find((source) => source.serviceRole === 'interpreter')?.id ?? ''
	);
	const missing = $derived.by(() => {
		void mediaVersion.n;
		const required = studio.service.type === 'prepared' ? preparedReady() : liveReady();
		if (validatingFile) required.push('audio file validation');
		if (
			studio.service.type === 'live' &&
			studio.settings.interpreterOutputDeviceId &&
			!outputs.some((device) => device.deviceId === studio.settings.interpreterOutputDeviceId)
		)
			required.push('reconnect interpreter headphones');
		if (studio.service.type === 'live' && headphoneError) required.push('working headphone output');
		return required;
	});
	const editable = $derived(
		['ready', 'complete'].includes(studio.service.phase) && !serviceRuntime.busy && !validatingFile
	);
	function fileName(role: PreparedRole) {
		return (
			studio.scenes
				.flatMap((scene) => scene.layers)
				.find((layer) => layer.id === studio.service[role])?.fileName ?? ''
		);
	}
	const outputMs = () => broadcast.stats?.out_time_ms ?? 0;
	const sermonSeconds = $derived(
		studio.service.sermonStartedAt === null
			? 0
			: Math.max(
					0,
					Math.round(
						((studio.service.sermonEndedAt ?? outputMs()) - studio.service.sermonStartedAt) / 1000
					)
				)
	);

	$effect(() => {
		void studio.service.openingLayerId;
		void studio.service.sermonLayerId;
		void studio.service.closingLayerId;
		bindPreparedQueue();
	});
</script>

<section class="min-w-0 flex-1 basis-[400px]" aria-label="Service workflow">
	<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
		<div class="flex min-w-0 flex-wrap items-center gap-2">
			<h2 class="text-[14px] font-semibold leading-tight text-fg">
				{studio.service.type === 'prepared' ? 'Pre-recorded Kinyarwanda' : 'Live from Krefeld'}
			</h2>
			<span
				class="rounded-full px-2 py-0.5 text-[12px] font-medium {studio.service.phase === 'ready' &&
				missing.length
					? 'bg-amber-400/10 text-warning'
					: 'bg-ink-700 text-fg/80'}"
			>
				{studio.service.phase === 'ready' && missing.length
					? 'Setup needed'
					: phaseNames[studio.service.phase]}
			</span>
		</div>
		<div class="flex flex-wrap items-center gap-2">
			<button
				class="studio-chip min-h-8 px-3 {studio.service.phase === 'ready' && missing.length
					? 'border-primary/60 bg-primary/10 text-accent'
					: ''}"
				onclick={() => (setupOpen = true)}>{editable ? 'Set up service' : 'View setup'}</button
			>
			{#if studio.service.type === 'prepared'}
				<button
					class="studio-btn-primary min-h-8 px-3 text-[12px] disabled:opacity-35"
					disabled={serviceRuntime.busy || studio.service.phase !== 'ready' || missing.length > 0}
					onclick={() => void startPreparedProgramme()}>Start programme</button
				>
			{:else if studio.service.phase === 'ready'}
				<button
					class="studio-btn-primary min-h-8 px-3 text-[12px] disabled:opacity-35"
					disabled={missing.length > 0 || serviceRuntime.busy}
					onclick={() => void takeKrefeldLive()}>Take Krefeld live</button
				>
			{:else if studio.service.phase === 'opening'}
				<button
					class="bg-primary px-3 py-2 text-[12px] font-semibold text-black"
					disabled={serviceRuntime.busy}
					onclick={() => void startLiveSermon(outputMs())}>Start sermon</button
				>
			{:else if studio.service.phase === 'sermon'}
				<button
					class="bg-red-700 px-3 py-2 text-[12px] font-semibold text-white"
					disabled={serviceRuntime.busy}
					onclick={() => void endLiveSermon(outputMs())}>End sermon</button
				>
			{:else}
				<span class="max-w-56 text-[12px] text-muted"
					>Sermon ended — recording {serviceRuntime.recordingStatus}; Krefeld continues</span
				>
			{/if}
			{#if studio.service.phase !== 'ready'}<button class="studio-chip" onclick={resetService}
					>Reset</button
				>{/if}
		</div>
	</div>
	{#if missing.length && studio.service.phase === 'ready'}
		<p class="mt-2 text-[12px] leading-snug text-muted">
			<span class="font-medium text-warning">Required</span> · {missing.join(' · ')}
		</p>
	{/if}
	{#if setupOpen}
		<Modal title="Service setup" onclose={() => (setupOpen = false)}>
			<div class="space-y-5 p-5">
				<p class="text-xs leading-relaxed text-muted">
					Choose your service type, then prepare the sources below. Your selections are saved
					automatically.
				</p>
				<div class="flex flex-wrap items-center gap-2">
					<span class="text-[12px] font-semibold uppercase tracking-wider text-muted">Service</span>
					<button
						class="studio-chip {studio.service.type === 'prepared'
							? 'border-primary/50 bg-primary/15 text-accent'
							: ''}"
						disabled={!editable}
						aria-pressed={studio.service.type === 'prepared'}
						onclick={() => selectServiceType('prepared')}>Pre-recorded Kinyarwanda</button
					>
					<button
						class="studio-chip {studio.service.type === 'live'
							? 'border-primary/50 bg-primary/15 text-accent'
							: ''}"
						disabled={!editable}
						aria-pressed={studio.service.type === 'live'}
						onclick={() => selectServiceType('live')}>Live from Krefeld</button
					>
					<span class="ml-auto text-[12px] text-muted">{phaseNames[studio.service.phase]}</span>
					{#if studio.service.type === 'prepared'}
						<span class="text-[12px] text-muted">Existing sermon file · no recording</span>
					{:else}
						<span
							class="text-[12px] {serviceRuntime.recordingStatus === 'failed'
								? 'text-danger'
								: 'text-muted'}"
						>
							{serviceRuntime.recordingStatus === 'idle'
								? 'Live recording ready'
								: serviceRuntime.recordingStatus}
						</span>
					{/if}
				</div>

				<fieldset
					disabled={!editable || pickingFile}
					class="grid gap-4 disabled:opacity-60 sm:grid-cols-2"
				>
					<legend class="mb-3 text-xs font-semibold text-fg/80"
						>{studio.service.type === 'prepared'
							? 'Programme audio'
							: 'Sources & audio routing'}</legend
					>
					{#if studio.service.type === 'prepared'}
						{#each [['Opening music', 'openingLayerId'], ['Kinyarwanda recording', 'sermonLayerId'], ['Closing music', 'closingLayerId']] as item}
							<label class="min-w-0 rounded-lg border border-ink-700 bg-ink-850 p-3">
								<span class="block text-xs font-medium text-fg/80">{item[0]}</span>
								<span
									class="mt-1 block truncate text-[12px] text-muted"
									title={fileName(item[1] as PreparedRole)}
									>{fileName(item[1] as PreparedRole) || 'Choose an audio file'}</span
								>
								<button
									type="button"
									class="studio-chip mt-3 rounded px-3 py-2"
									aria-label={`Choose ${item[0]}`}
									onclick={() => void chooseFile(item[1] as PreparedRole)}>Choose audio…</button
								>
							</label>
						{/each}
						<label class="min-w-0"
							><span class="studio-label">Images only — sound excluded</span>
							<select
								class="studio-input studio-select h-10 w-full"
								value={studio.service.krefeldLayerId ?? ''}
								onchange={(event) => setKrefeld(event.currentTarget.value)}
							>
								<option value="">Prepared title card</option>
								{#each mediaLayers as layer (layer.id)}<option value={layer.id}>{layer.name}</option
									>{/each}
							</select></label
						>
					{:else}
						<label class="min-w-0"
							><span class="studio-label">Continuous Krefeld live</span>
							<select
								class="studio-input studio-select h-10 w-full"
								value={studio.service.krefeldLayerId ?? ''}
								onchange={(e) => setKrefeld(e.currentTarget.value)}
							>
								<option value="">Choose source</option>
								{#each mediaLayers as layer (layer.id)}<option value={layer.id}>{layer.name}</option
									>{/each}
							</select>
						</label>
						<label class="min-w-0"
							><span class="studio-label">Interpreter</span>
							<select
								class="studio-input studio-select h-10 w-full"
								value={interpreterId}
								onchange={(e) => setInterpreter(e.currentTarget.value)}
							>
								<option value="">Choose microphone</option>
								{#each studio.audioSources.filter((source) => source.kind === 'input') as source (source.id)}<option
										value={source.id}>{source.name}</option
									>{/each}
								<optgroup label="Available microphones">
									{#each inputs.filter((device) => !studio.audioSources.some((source) => source.kind === 'input' && source.deviceId === device.deviceId)) as input (input.deviceId)}
										<option value={`device:${input.deviceId}`}>{input.label}</option>
									{/each}
								</optgroup>
							</select>
						</label>
						<label class="min-w-0"
							><span class="studio-label">Subtitle timing language</span><input
								class="studio-input h-8 w-full"
								bind:value={studio.service.subtitleTimingLanguage}
								onblur={persist}
								placeholder="French"
							/></label
						>
						<label class="min-w-0"
							><span class="studio-label">Interpreter headphones</span>
							<select
								class="studio-input studio-select h-10 w-full"
								value={studio.settings.interpreterOutputDeviceId}
								onchange={(event) => void setHeadphones(event.currentTarget.value)}
							>
								<option value="">Choose headphones</option>
								{#if studio.settings.interpreterOutputDeviceId && !outputAvailable}<option
										value={studio.settings.interpreterOutputDeviceId}
										>Selected headphones — disconnected</option
									>{/if}
								{#each outputs as output (output.deviceId)}<option value={output.deviceId}
										>{output.label}</option
									>{/each}
							</select></label
						>
						<div class="flex items-center justify-between gap-3 sm:col-span-2">
							<p class="text-[12px] text-muted">
								Connect Bluetooth headphones in system settings. Devices refresh automatically.
							</p>
							<button
								type="button"
								class="studio-chip shrink-0 rounded px-3 py-2"
								disabled={refreshing}
								onclick={() => void refreshDevices()}
								>{refreshing ? 'Refreshing…' : 'Refresh devices'}</button
							>
						</div>
					{/if}

					<label class="min-w-0 rounded-lg border border-ink-700 bg-ink-850 p-3 sm:col-span-2">
						<span class="block truncate text-xs font-medium text-fg/80"
							>Sermon subtitles {studio.service.subtitleFileName
								? `· ${studio.service.subtitleFileName}`
								: ''}</span
						>
						<button
							type="button"
							class="studio-chip mt-3 rounded px-3 py-2"
							onclick={() => void chooseFile('subtitle')}>Choose subtitles (.srt)…</button
						>
						<span class="mt-2 block text-[12px] text-muted"
							>SubRip (.srt) with timed sermon captions.</span
						>
					</label>
				</fieldset>
				{#if studio.service.type === 'prepared'}<p class="text-[12px] text-muted">
						Supported audio: MP3, WAV, M4A, AAC, AIFF and FLAC. Video is selected separately as an
						image source.
					</p>{/if}
				{#if fileError}<p
						role="alert"
						class="rounded border border-red-400/30 bg-red-400/10 p-3 text-xs text-danger"
					>
						{fileError}
					</p>{/if}
				{#if lyrics.srtText && liveSession.subtitleStatus !== 'idle'}<p
						role="status"
						class="text-xs {liveSession.subtitleStatus === 'error'
							? 'text-danger'
							: 'text-success'}"
					>
						{liveSession.subtitleStatus === 'uploading'
							? 'Uploading subtitles…'
							: liveSession.subtitleStatus === 'uploaded'
								? 'Subtitles uploaded — they will attach when this live starts.'
								: liveSession.subtitleStatus === 'attached'
									? 'Subtitles attached to the live — waiting for the sermon.'
									: liveSession.subtitleStatus === 'syncing'
										? 'Synchronizing website subtitles…'
										: liveSession.subtitleStatus === 'synced'
											? 'Subtitles are synced for listeners.'
											: liveSession.subtitleError || 'Subtitle synchronization failed.'}
					</p>{/if}
				{#if validatingFile}<p role="status" class="text-xs text-muted">
						Checking audio file…
					</p>{/if}
				{#if headphoneError}<p role="alert" class="text-xs text-danger">{headphoneError}</p>{/if}
				<div class="flex items-center justify-between gap-4 border-t border-ink-700 pt-4">
					<p class="text-[12px] {missing.length ? 'text-warning' : 'text-success'}">
						{missing.length
							? `Still needed: ${missing.join(', ')}`
							: 'Everything is ready for this service.'}
					</p>
					<button
						class="shrink-0 rounded bg-primary px-5 py-2 text-xs font-semibold text-black"
						onclick={() => (setupOpen = false)}>Done</button
					>
				</div>
			</div>
		</Modal>
	{/if}

	{#if studio.service.type === 'live' && studio.service.phase === 'sermon'}
		<div class="mt-2 flex items-center gap-2 text-[12px] text-muted">
			<span
				>Recording sermon · {Math.floor(sermonSeconds / 60)}:{String(sermonSeconds % 60).padStart(
					2,
					'0'
				)}</span
			>
			<button class="studio-chip" onclick={() => correctLiveTiming(-250)}>−0.25s</button>
			<button class="studio-chip" onclick={() => correctLiveTiming(250)}>+0.25s</button>
		</div>
	{/if}
	{#if liveSession.sessions.some((session) => session._id === liveSession.selectedId && session.is_test)}
		<p class="mt-2 border-l-2 border-primary/50 pl-2 text-[12px] text-muted">
			<span class="font-semibold text-fg/90">Private rehearsal.</span>
			{studio.service.type === 'prepared'
				? 'Play the opening, check captions over the sermon, then play the closing.'
				: 'Listen to source audio in headphones, test the interpreter mic, check the caption clock, then verify the sermon marker.'}
		</p>
	{/if}
	{#if serviceRuntime.error}<p class="mt-1 text-[12px] text-danger">{serviceRuntime.error}</p>{/if}
	{#if serviceRuntime.recordingStatus === 'failed' && studio.service.phase === 'sermon'}
		<button
			class="studio-chip mt-1 border-red-400/50 text-danger"
			onclick={() => void retryLiveRecording()}>Retry recording</button
		>
	{/if}
	{#if serviceRuntime.recordingStatus === 'saved' && recording.savedId}
		<a
			class="ml-2 text-[12px] text-accent underline"
			href={recording.serviceId
				? `${studio.settings.adminSiteUrl}/recordings?service=${encodeURIComponent(recording.serviceId)}#service-details`
				: `${studio.settings.adminSiteUrl}/recordings?recording=${encodeURIComponent(recording.savedId)}#recording-library`}
			target="_blank"
			rel="noreferrer">{recording.serviceId ? 'Open service in Admin' : 'Open saved recording'}</a
		>
	{/if}
	{#if headphoneError}<p class="mt-1 text-[12px] text-danger">{headphoneError}</p>{/if}
</section>
