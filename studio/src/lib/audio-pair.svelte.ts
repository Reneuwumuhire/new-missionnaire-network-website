import { invoke } from '@tauri-apps/api/core';
import observerUrl from './reference-observer-worklet.js?url&no-inline';
import { t } from './i18n.svelte';
import { MIX_RATE } from './mixer';
import { studio } from './state.svelte';

interface SavedCopy {
	path: string;
	lqKbps: number;
}

export const audioExport = $state({
	pending: 0,
	saved: null as (SavedCopy & { hqKbps: number; requestedLqKbps: number }) | null,
	error: null as string | null
});

// A new recording can start while an earlier LQ file is still encoding.
// Track every pending export for shutdown, but only show the latest result.
let latestExport = 0;
export function resetAudioExport() {
	audioExport.saved = audioExport.error = null;
	return ++latestExport;
}

export interface AudioPair {
	path: string;
	stop: () => Promise<void>;
}

/** Tap the Program mix before the webview's lossy Opus/AAC encoder. The silent
 * output keeps the worklet running even when local monitoring is disabled. */
export async function startAudioPair(
	master: AudioNode | undefined,
	title: string | undefined,
	onFailure: () => void
): Promise<AudioPair> {
	if (!master || master.context.sampleRate !== MIX_RATE || !master.context.audioWorklet)
		throw new Error(t('recording.pairUnavailable'));
	// Freeze both choices before the first await. Settings can change during
	// capture or while an earlier sharing copy is finishing.
	const { recordingHqBitrateKbps: hqKbps, recordingLqBitrateKbps: lqKbps } = studio.settings;
	const source = master;
	const ctx = source.context;
	await ctx.audioWorklet.addModule(observerUrl);
	const tap = new AudioWorkletNode(ctx, 'reference-observer', {
		channelCount: 2,
		channelCountMode: 'explicit',
		outputChannelCount: [2]
	});
	const { id, path } = await invoke<{ id: number; path: string }>('start_audio_pair', {
		title,
		hqKbps,
		lqKbps
	});
	resetAudioExport();
	let queued = Promise.resolve();
	let pending = 0;
	let failed = false;
	let stopping: Promise<void> | undefined;
	let generation: number;
	function stop() {
		if (!stopping) {
			generation = resetAudioExport();
			stopping = Promise.resolve().then(finish);
		}
		return stopping;
	}
	let flushed!: () => void;
	const tail = new Promise<void>((resolve) => (flushed = resolve));
	function fail() {
		if (failed) return;
		failed = true;
		flushed();
		void stop();
		if (generation === latestExport) audioExport.error = t('recording.pairIncomplete');
		onFailure();
	}
	tap.onprocessorerror = fail;
	tap.port.onmessage = ({ data }: MessageEvent<Float32Array | null>) => {
		if (!data) return flushed();
		if (failed) return;
		if (pending >= 40) return fail();
		pending++;
		queued = queued
			.then(() => {
				if (failed) return;
				return invoke<void>(
					'push_audio_pair',
					new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
					{
						headers: { 'x-studio-run-id': String(id) }
					}
				);
			})
			.catch(fail)
			.finally(() => {
				pending--;
			});
	};
	try {
		source.connect(tap);
		tap.connect(ctx.destination);
	} catch (error) {
		failed = true;
		await stop();
		throw error;
	}

	async function finish() {
		audioExport.pending++;
		if (!failed) {
			const timeout = setTimeout(fail, 2_000);
			try {
				tap.port.postMessage('finish');
				await tail;
			} catch {
				fail();
			} finally {
				clearTimeout(timeout);
			}
		}
		// The Web Audio graph may already have been disconnected. Always close
		// the native input so Studio can finish the HQ MP3 and release the exit guard.
		try {
			source.disconnect(tap);
		} catch {
			/* disconnected */
		}
		try {
			tap.disconnect();
		} catch {
			/* disconnected */
		}
		tap.port.close();
		await queued;

		// A long LQ export must never delay closing a public session or flushing RTMP.
		void invoke<SavedCopy | null>('finish_audio_pair', { id, complete: !failed })
			.then((copy) => {
				if (generation !== latestExport || failed) return;
				if (copy) audioExport.saved = { ...copy, hqKbps, requestedLqKbps: lqKbps };
				else audioExport.error = t('recording.pairHqOnly');
			})
			.catch(() => {
				if (generation === latestExport) audioExport.error = t('recording.pairIncomplete');
			})
			.finally(() => {
				audioExport.pending--;
			});
	}
	return { path, stop };
}
