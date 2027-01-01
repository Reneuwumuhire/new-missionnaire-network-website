<script lang="ts">
	import { onMount } from 'svelte';
	import { invoke } from '@tauri-apps/api/core';
	import { i18n, t } from '../lib/i18n.svelte';
	import Icon from './Icon.svelte';

	interface NetworkEvent {
		time: string;
		group: 'main' | 'held';
		output: number;
		kind:
			| 'connected'
			| 'congested'
			| 'resumed'
			| 'overflow'
			| 'eof'
			| 'io'
			| 'stall'
			| 'auth'
			| 'other';
		reconnectMs: number | null;
	}
	interface History {
		date: string | null;
		dates: string[];
		events: NetworkEvent[];
		truncated: boolean;
	}

	let history = $state.raw<History | undefined>();
	let output = $state('');
	let busy = $state(false);
	let failed = $state(false);
	const key = (event: NetworkEvent) => `${event.group}-${event.output}`;
	const label = (event: NetworkEvent) => t(`network.${event.group}`, { number: event.output });
	const formatter = $derived(new Intl.NumberFormat(i18n.locale, { maximumFractionDigits: 2 }));
	const seconds = (ms: number) => `${formatter.format(ms / 1000)} s`;
	const outputs = $derived(new Map(history?.events.map((event) => [key(event), label(event)])));
	const events = $derived(
		(history?.events ?? []).filter((event) => !output || key(event) === output)
	);
	const recoveries = $derived(
		events.flatMap((event) => (event.reconnectMs === null ? [] : [event.reconnectMs]))
	);
	const metrics = $derived([
		[
			t('network.errors'),
			events.filter((event) => !['resumed', 'connected', 'congested'].includes(event.kind)).length
		],
		[t('network.overflows'), events.filter((event) => event.kind === 'overflow').length],
		[t('network.resumes'), recoveries.length],
		[t('network.longest'), recoveries.length ? seconds(Math.max(...recoveries)) : '—']
	]);

	async function load(date?: string | null) {
		busy = true;
		failed = false;
		try {
			const next = await invoke<History>('network_history', { date: date ?? null });
			if (next.date !== history?.date || !next.events.some((event) => key(event) === output))
				output = '';
			history = next;
		} catch {
			failed = true;
		} finally {
			busy = false;
		}
	}
	onMount(() => {
		void load();
	});
</script>

<section aria-label={t('network.history')} aria-busy={busy} class="space-y-3 text-[12px]">
	<div class="flex items-center gap-2">
		<select
			class="studio-input studio-select flex-1"
			aria-label={t('network.date')}
			disabled={busy || !history?.dates.length}
			value={history?.date ?? ''}
			onchange={(e) => void load(e.currentTarget.value)}
		>
			{#each history?.dates ?? [] as day}<option value={day}>{day}</option>{/each}
		</select>
		<select
			class="studio-input studio-select flex-1"
			aria-label={t('network.output')}
			bind:value={output}
			disabled={!outputs.size || busy}
		>
			<option value="">{t('network.all')}</option>
			{#each outputs as [id, name]}<option value={id}>{name}</option>{/each}
		</select>
		<button
			class="studio-chip flex items-center gap-1.5"
			disabled={busy}
			onclick={() => void load(history?.date)}
		>
			<Icon name="refresh" size={13} />
			{t('network.refresh')}
		</button>
	</div>

	{#if failed}
		<p role="alert" class="text-danger">{t('network.failed')}</p>
	{:else if !history}
		<p role="status" class="text-muted">{t('settings.checking')}</p>
	{:else}
		{#if history.truncated}<p class="text-warning">{t('network.truncated')}</p>{/if}
		{#if events.length}
			<dl class="grid grid-cols-4 border-y border-ink-700 py-2">
				{#each metrics as [name, value]}
					<div>
						<dt class="text-muted">{name}</dt>
						<dd class="text-base font-medium tabular-nums">{value}</dd>
					</div>
				{/each}
			</dl>
			<div class="max-h-64 overflow-y-auto border border-ink-700">
				<table class="w-full text-left tabular-nums">
					<thead class="sticky top-0 bg-ink-850 text-muted">
						<tr>
							<th class="p-2">{t('network.time')}</th>
							<th>{t('network.output')}</th>
							<th>{t('network.event')}</th>
							<th class="pr-2 text-right">{t('network.duration')}</th>
						</tr>
					</thead>
					<tbody>
						{#each events as event}
							<tr class="border-t border-ink-700">
								<td class="py-1.5 pl-2 text-muted">{event.time}</td>
								<td>{label(event)}</td>
								<td
									class={event.kind === 'resumed' || event.kind === 'connected'
										? 'text-success'
										: 'text-warning'}>{t(`network.${event.kind}`)}</td
								>
								<td class="pr-2 text-right"
									>{event.reconnectMs === null ? '—' : seconds(event.reconnectMs)}</td
								>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			<p class="leading-relaxed text-muted">{t('network.hint')}</p>
		{:else}
			<p role="status" class="py-8 text-center text-muted">{t('network.empty')}</p>
		{/if}
	{/if}
</section>
