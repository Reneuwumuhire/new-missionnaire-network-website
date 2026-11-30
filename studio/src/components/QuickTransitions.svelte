<script lang="ts">
	import { tick } from 'svelte';
	import Icon from './Icon.svelte';
	import { takeToProgram } from '../lib/compositor';
	import { t } from '../lib/i18n.svelte';
	import {
		QUICK_TRANSITION_TYPES,
		id,
		persist,
		studio,
		type TransitionType
	} from '../lib/state.svelte';

	let { canTake }: { canTake: boolean } = $props();
	let menu = $state<{ trigger: HTMLButtonElement; quickId: string | null; top: number } | null>(
		null
	);
	let section: HTMLElement;
	let editor = $state<HTMLDivElement>();
	let addButton: HTMLButtonElement;
	let quickList: HTMLDivElement;
	let duration = $state<number | undefined>(undefined);
	const editing = $derived(
		studio.settings.quickTransitionShortcuts.find(({ id }) => id === menu?.quickId)
	);

	async function toggleMenu(trigger: HTMLButtonElement, quickId: string | null = null) {
		if (menu?.trigger === trigger) {
			closeMenu();
			return;
		}
		const quick = studio.settings.quickTransitionShortcuts.find(({ id }) => id === quickId);
		duration = quick?.durationMs || studio.settings.transitionMs;
		const anchor = trigger.getBoundingClientRect();
		const top = (quick ? anchor.bottom + 4 : anchor.top) - section.getBoundingClientRect().top;
		menu = { trigger, quickId, top };
		await tick();
		if (menu?.trigger !== trigger || !editor) return;
		positionMenu();
		const first =
			editor.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ??
			editor.querySelector<HTMLButtonElement>('button');
		first?.focus({ preventScroll: true });
	}

	function positionMenu() {
		if (!menu || !editor) return;
		const anchor = menu.trigger.getBoundingClientRect();
		if (menu.quickId) {
			const list = quickList.getBoundingClientRect();
			if (anchor.bottom <= list.top || anchor.top >= list.bottom) {
				closeMenu(false);
				return;
			}
		}
		const below = menu.quickId ? anchor.bottom + 4 : anchor.top;
		const height = editor.offsetHeight;
		const top =
			below + height <= window.innerHeight - 8 ? below : Math.max(8, anchor.top - height - 4);
		menu.top = top - section.getBoundingClientRect().top;
	}

	function closeMenu(restoreFocus = true) {
		const trigger = menu?.trigger;
		if (editing && editing.type !== 'cut') updateTransition(editing.type);
		menu = null;
		if (restoreFocus) trigger?.focus({ preventScroll: true });
	}

	function transitionDuration(type: TransitionType) {
		if (type === 'cut') return 0;
		const value = duration ?? (editing?.durationMs || studio.settings.transitionMs);
		return Math.min(10000, Math.max(50, Math.round(value)));
	}

	function updateTransition(type: TransitionType) {
		if (!editing) return;
		const durationMs = transitionDuration(type);
		if (
			type === editing.type &&
			durationMs === (editing.durationMs ?? studio.settings.transitionMs)
		)
			return;
		editing.type = type;
		editing.durationMs = durationMs;
		persist();
	}

	async function addTransition(type: TransitionType) {
		studio.settings.quickTransitionShortcuts.push({
			id: id(),
			type,
			durationMs: transitionDuration(type)
		});
		persist();
		closeMenu();
		await tick();
		quickList?.scrollTo(0, quickList.scrollHeight);
	}

	function removeTransition(transitionId: string) {
		studio.settings.quickTransitionShortcuts = studio.settings.quickTransitionShortcuts.filter(
			(quick) => quick.id !== transitionId
		);
		persist();
		closeMenu(false);
		addButton.focus();
	}
</script>

<svelte:window
	onpointerdown={(event) => {
		if (
			menu &&
			event.target instanceof Node &&
			!editor?.contains(event.target) &&
			!menu.trigger.contains(event.target)
		)
			closeMenu(false);
	}}
	onkeydown={(event) => {
		if (menu && event.key === 'Escape' && !document.querySelector('dialog[open]')) closeMenu();
	}}
/>

<section
	bind:this={section}
	data-quick-transitions
	class="relative border-t border-ink-700 pt-2"
	aria-label={t('transitions.quick')}
>
	<div class="mb-1.5 flex items-center justify-between gap-2">
		<h2 class="text-[12px] font-medium text-muted">{t('transitions.quick')}</h2>
		<button
			bind:this={addButton}
			type="button"
			class="studio-chip grid h-7 w-8 place-items-center p-0"
			aria-label={t('transitions.addQuick')}
			aria-expanded={menu !== null && menu.quickId === null}
			title={t('transitions.addQuick')}
			onclick={(event) => toggleMenu(event.currentTarget)}
		>
			<Icon name="plus" size={14} />
		</button>
	</div>

	{#if menu}
		<div
			bind:this={editor}
			class="absolute z-30 w-36 border border-control bg-ink-850 p-1 shadow-lg {editing
				? 'left-0'
				: 'left-full ml-1'}"
			style:top="{menu.top}px"
		>
			{#if editing}
				{@const quickId = editing.id}
				<button type="button" class="quick-option" onclick={() => removeTransition(quickId)}>
					{t('common.remove')}
				</button>
				<div class="mx-1 my-1 border-t border-ink-600"></div>
			{/if}
			<div role="group" aria-label={t('transitions.type')}>
				{#each QUICK_TRANSITION_TYPES as type (type)}
					<button
						type="button"
						class="quick-option"
						aria-pressed={editing ? editing.type === type : undefined}
						onclick={() => (editing ? updateTransition(type) : addTransition(type))}
					>
						<span>{t(`transitions.${type}`)}</span>
						{#if editing?.type === type}
							<span class="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden="true"></span>
						{/if}
					</button>
				{/each}
			</div>
			<div class="mx-1 my-1 border-t border-ink-600"></div>
			<label class="flex items-center gap-1 bg-ink-950 px-2 text-[12px] text-muted">
				<span class="sr-only">{t('transitions.duration')}</span>
				<input
					type="number"
					min="50"
					max="10000"
					step="1"
					bind:value={duration}
					disabled={editing?.type === 'cut'}
					class="h-8 min-w-0 flex-1 bg-transparent text-fg tabular-nums disabled:opacity-50"
					onchange={(event) => {
						if (editing) updateTransition(editing.type);
						duration = transitionDuration(editing?.type ?? 'fade');
						event.currentTarget.value = String(duration);
					}}
					onkeydown={(event) => {
						if (event.key !== 'Enter' || !editing) return;
						event.preventDefault();
						updateTransition(editing.type);
					}}
				/>
				<span>ms</span>
			</label>
		</div>
	{/if}

	<div bind:this={quickList} class="max-h-40 space-y-1 overflow-y-auto" onscroll={positionMenu}>
		{#each studio.settings.quickTransitionShortcuts as quick (quick.id)}
			{@const black = quick.type === 'fadeToBlack'}
			{@const label = t(
				black && studio.programBlack ? 'transitions.fadeFromBlack' : `transitions.${quick.type}`
			)}
			{@const durationMs = quick.durationMs ?? studio.settings.transitionMs}
			{@const name = quick.type === 'cut' ? label : `${label} (${durationMs}ms)`}
			<div
				class="flex rounded-sm border text-[12px] font-medium {black && studio.programBlack
					? 'border-primary/60 bg-primary/15 text-accent'
					: 'border-transparent bg-ink-700 text-fg hover:border-control/60'}"
			>
				<button
					type="button"
					class="min-h-8 min-w-0 flex-1 truncate px-0.5 text-center tabular-nums hover:bg-fg/5 focus-visible:z-10 disabled:opacity-60"
					disabled={!canTake && !black}
					aria-pressed={black ? studio.programBlack : undefined}
					title={name}
					onclick={() => takeToProgram(studio.activeSceneId, durationMs, undefined, quick.type)}
				>
					{name}
				</button>
				<button
					type="button"
					class="grid w-6 shrink-0 place-items-center hover:bg-fg/10 focus-visible:z-10 aria-expanded:bg-fg/10"
					aria-label={t('transitions.editQuickNamed', { name })}
					aria-expanded={menu?.quickId === quick.id}
					title={t('transitions.editQuickNamed', { name })}
					onclick={(event) => toggleMenu(event.currentTarget, quick.id)}
				>
					<span
						class="border-x-[5px] border-t-[5px] border-x-transparent border-t-current"
						aria-hidden="true"
					></span>
				</button>
			</div>
		{/each}
	</div>
</section>

<style lang="postcss">
	.quick-option {
		@apply relative flex min-h-7 w-full items-center justify-between gap-2 px-2 py-1 text-left text-[12px] text-fg;
	}

	.quick-option:hover,
	.quick-option:focus-visible,
	.quick-option[aria-pressed='true'] {
		@apply bg-primary/15 text-accent;
	}
</style>
