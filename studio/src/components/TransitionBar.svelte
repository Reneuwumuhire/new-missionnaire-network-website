<script lang="ts">
	import { cancelTBar, moveTBar, releaseTBar } from '../lib/compositor';
	import { t } from '../lib/i18n.svelte';
	import { studio } from '../lib/state.svelte';

	let dragging: number | null = null;
</script>

<svelte:window
	onpointerup={(event) => {
		if (dragging !== event.pointerId) return;
		dragging = null;
		releaseTBar();
	}}
	onpointercancel={(event) => {
		if (dragging !== event.pointerId) return;
		dragging = null;
		cancelTBar();
	}}
/>

<div class="border-t border-ink-700 pt-2">
	<input
		type="range"
		min="0"
		max="100"
		value={studio.tBarPosition}
		style:--played="{studio.tBarPosition}%"
		class="t-bar studio-scrub block h-6 cursor-ew-resize"
		aria-label={t('transitions.tBar')}
		title={t('transitions.tBarHint')}
		disabled={studio.programBlack}
		onpointerdown={(event) => {
			if (event.isPrimary && event.button === 0) dragging = event.pointerId;
		}}
		oninput={(event) => {
			moveTBar(event.currentTarget.valueAsNumber);
			event.currentTarget.value = String(studio.tBarPosition);
		}}
		onkeyup={() => {
			if (dragging === null) releaseTBar(0);
		}}
		onkeydown={(event) => {
			if (event.key === 'Escape') cancelTBar();
		}}
	/>
</div>

<style>
	.t-bar::-webkit-slider-runnable-track {
		height: 6px;
	}

	.t-bar::-webkit-slider-thumb {
		width: 10px;
		height: 20px;
		margin-top: -7px;
	}
</style>
