<script lang="ts">
	import Dock from './Dock.svelte';
	import { toggleProgramBlack } from '../lib/compositor';
	import { t } from '../lib/i18n.svelte';
	import { persist, studio } from '../lib/state.svelte';
</script>

<Dock id="transition" title={t('dock.sceneTransitions')}>
	<div class="space-y-2 p-2">
		<select
			class="studio-input h-8 w-full py-0 text-[12px]"
			aria-label={t('dock.sceneTransitions')}
			value={studio.settings.transitionType}
			onchange={(e) => {
				studio.settings.transitionType = (e.currentTarget as HTMLSelectElement)
					.value as typeof studio.settings.transitionType;
				persist();
			}}
		>
			<option value="fade">{t('transitions.fade')}</option>
			<option value="cut">{t('transitions.cut')}</option>
			<option value="fadeToBlack">{t('transitions.fadeToBlack')}</option>
		</select>

		<!-- Shown even for Cut, greyed rather than hidden: the chosen duration is
		     remembered, and a control that vanishes reads as a bug. -->
		<div>
			<label class="flex items-center justify-between gap-2 text-[12px] text-muted">
				{t('transitions.duration')}
				<span class="flex items-center gap-1">
					<input
						type="number"
						min="50"
						max="10000"
						step="50"
						class="studio-input h-8 min-w-0 w-20 text-right tabular-nums"
						disabled={studio.settings.transitionType === 'cut'}
						value={studio.settings.transitionMs}
						onchange={(event) => {
							const value = event.currentTarget.valueAsNumber;
							if (Number.isFinite(value))
								studio.settings.transitionMs = Math.min(10000, Math.max(50, value));
							event.currentTarget.value = String(studio.settings.transitionMs);
							persist();
						}}
					/>
					<span>ms</span>
				</span>
			</label>
		</div>
		<button
			class="studio-chip w-full justify-center"
			aria-pressed={studio.programBlack}
			onclick={() => toggleProgramBlack()}
		>
			{t(studio.programBlack ? 'transitions.fadeFromBlack' : 'transitions.fadeToBlack')}
		</button>
	</div>
</Dock>
