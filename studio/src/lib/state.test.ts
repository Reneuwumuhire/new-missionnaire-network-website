import { describe, expect, it, vi } from 'vitest';
import {
	audioLayers,
	clearSceneSources,
	destinationPlatform,
	makeLayer,
	migrateDestination,
	persistableDestinations,
	referenceSourceLayer,
	reconnectWith,
	resetLayout,
	requiresYouTubeGoLive,
	stageableSettings,
	studio,
	uniqueById
} from './state.svelte';

it('clears one scene and its service assignments while preserving other scenes and microphones', () => {
	const source = makeLayer('video', 'Sermon', { locked: true });
	const other = makeLayer('image', 'Other scene');
	studio.scenes = [
		{ id: 'clear', name: 'Clear', layers: [source] },
		{ id: 'keep', name: 'Keep', layers: [other] }
	];
	studio.programSceneSnapshot = { id: 'clear', name: 'Clear', layers: [source] };
	studio.selectedLayerId = source.id;
	studio.service.sermonLayerId = source.id;
	studio.service.krefeldLayerId = other.id;
	const microphones = studio.audioSources;
	expect(clearSceneSources('clear')).toEqual([source.id]);
	expect(studio.scenes[0].layers).toEqual([]);
	expect(studio.programSceneSnapshot.layers).toEqual([]);
	expect(studio.scenes[1].layers[0].id).toBe(other.id);
	expect(studio.audioSources).toBe(microphones);
	expect(studio.selectedLayerId).toBeNull();
	expect(studio.service.sermonLayerId).toBeNull();
	expect(studio.service.krefeldLayerId).toBe(other.id);
	expect(clearSceneSources('missing')).toEqual([]);
});

it('uses an ordinary Krefeld window capture for sermon sync', () => {
	const window = makeLayer('screen', 'Krefeld');
	studio.scenes = [{ id: 'live', name: 'Live', layers: [window] }];
	studio.service.type = 'live';
	studio.service.krefeldLayerId = window.id;
	expect(referenceSourceLayer()?.id).toBe(window.id);
});

describe('which layers get a mixer strip', () => {
	const window = makeLayer('screen', 'Arc', { appId: 'company.thebrowser.Browser' });
	const camera = makeLayer('camera', 'Camera');

	function scenes() {
		studio.scenes = [
			{ id: 'a', name: 'A', layers: [window, camera] },
			{ id: 'b', name: 'B', layers: [] }
		];
		// Scene B is on air: it has no audio of its own.
		studio.activeSceneId = 'b';
		studio.programSceneId = 'b';
		studio.settings.studioMode = false;
	}

	it('carries a window capturing an application into a scene without audio', () => {
		scenes();
		window.visible = true;
		const ids = audioLayers().map((l) => l.id);
		expect(ids).toContain(window.id);
		// The camera's sound is the scene's, and stops with it.
		expect(ids).not.toContain(camera.id);
	});

	it('still answers to the eye icon', () => {
		scenes();
		window.visible = false;
		expect(audioLayers().map((l) => l.id)).not.toContain(window.id);
	});
});

describe('public destinations', () => {
	const youtube = {
		id: 'yt',
		name: 'YouTube',
		url: 'rtmp://a.rtmp.youtube.com/live2',
		key: 'key',
		enabled: true,
		hold: false
	};

	it('requires YouTube control only for an enabled public YouTube destination', () => {
		expect(requiresYouTubeGoLive([youtube])).toBe(true);
		expect(requiresYouTubeGoLive([{ ...youtube, enabled: false }])).toBe(false);
		expect(requiresYouTubeGoLive([youtube], true)).toBe(false);
	});

	it('keeps manual YouTube keys outside managed Go Live control', () => {
		const manual = { ...youtube, platform: 'youtube' as const, managed: false };
		expect(destinationPlatform(manual)).toBe('youtube');
		expect(requiresYouTubeGoLive([manual])).toBe(false);
	});

	it('never persists a managed ingest key', () => {
		const managed = { ...youtube, platform: 'youtube' as const, managed: true };
		expect(persistableDestinations([managed])[0]).toMatchObject({ key: '', enabled: false });
		expect(persistableDestinations([{ ...managed, managed: false }])[0].key).toBe('key');
	});

	it('migrates the old localhost Missionnaire default into a disabled managed destination', () => {
		expect(
			migrateDestination({
				...youtube,
				name: 'Missionnaire (app + radio)',
				url: 'rtmp://localhost:1935/live',
				key: 'obs',
				platform: 'missionnaire'
			})
		).toMatchObject({ managed: true, key: '', enabled: false });
	});

	it('preserves a legacy manual YouTube key during migration', () => {
		expect(migrateDestination(youtube)).toMatchObject({
			platform: 'youtube',
			managed: false,
			key: 'key',
			enabled: true
		});
	});
});

describe('a saved file that would take the app down', () => {
	it('keeps the first of each duplicated id, and drops the malformed', () => {
		// Svelte's keyed blocks throw on a duplicate key, and a throw during
		// render is a black window with nothing on the terminal — which is what
		// a self-test leaving its probe sources behind actually produced.
		const kept = uniqueById([
			{ id: 'mic', name: 'a' },
			{ id: 'mic', name: 'b' },
			{ name: 'no id' },
			{ id: 'app', name: 'c' }
		] as { id?: string; name: string }[]);
		expect(kept.map((item) => item.name)).toEqual(['a', 'c']);
	});
});

describe('what the settings dialog stages', () => {
	it('carries every setting except the layout', () => {
		// The splitters write the layout from outside the dialog; applying a copy
		// taken when it opened would undo whatever was dragged in the meantime.
		const staged = stageableSettings(studio.settings);
		expect(staged).not.toHaveProperty('layout');
		expect(staged.fps).toBe(studio.settings.fps);
		expect(staged.encoder).toBe(studio.settings.encoder);
	});
});

it('preserves old custom shortcuts and respects an intentionally empty shortcut list', async () => {
	const custom = { id: 'custom-slide', type: 'slide', durationMs: 725 };
	const saved = {
		scenes: [{ id: 'a', name: 'A', layers: [] }],
		settings: { quickTransitions: [custom] }
	};
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => (key === 'missionnaire-studio-v1' ? JSON.stringify(saved) : null)
	});
	try {
		vi.resetModules();
		const migrated = (await import('./state.svelte')).studio;
		expect(migrated.settings.quickTransitionShortcuts).toEqual([
			{ id: 'default-cut', type: 'cut', durationMs: 0 },
			{ id: 'default-fade', type: 'fade', durationMs: null },
			{ id: 'default-black', type: 'fadeToBlack', durationMs: null },
			custom
		]);

		Object.assign(saved.settings, { quickTransitionShortcuts: [] });
		vi.resetModules();
		const reloaded = (await import('./state.svelte')).studio;
		expect(reloaded.settings.quickTransitionShortcuts).toEqual([]);
	} finally {
		vi.unstubAllGlobals();
		vi.resetModules();
	}
});

describe('getting a lost source back', () => {
	it('sends a link to be resolved again, never to the file picker', () => {
		const link = makeLayer('video', 'song', { url: 'https://www.youtube.com/watch?v=x' });
		// The file picker would ask for something that was never on this machine.
		expect(reconnectWith(link)).toBe('link');
		expect(reconnectWith(makeLayer('video', 'clip'))).toBe('file');
		expect(reconnectWith(makeLayer('image', 'logo'))).toBe('file');
		expect(reconnectWith(makeLayer('camera', 'cam'))).toBe('camera');
		expect(reconnectWith(makeLayer('screen', 'win'))).toBe('screen');
	});
});

it('restores hidden panels and default sizes without changing broadcast settings', () => {
	const previous = studio.settings.layout;
	const mode = studio.settings.studioMode;
	studio.settings.layout = {
		...previous,
		lyricsVisible: false,
		docksVisible: false,
		lyricsWidth: 500
	};
	resetLayout();
	expect(studio.settings.layout.lyricsVisible).toBe(true);
	expect(studio.settings.layout.docksVisible).toBe(true);
	expect(studio.settings.layout.lyricsWidth).toBe(368);
	expect(studio.settings.studioMode).toBe(mode);
	studio.settings.layout = previous;
});

it('loads dual MP3 choices independently from the single audio and streaming rates', async () => {
	let stored = JSON.stringify({
		scenes: [{ id: 'a', name: 'A', layers: [] }],
		settings: { recordingAudioBitrateKbps: 128, audioBitrateKbps: 160 }
	});
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => (key === 'missionnaire-studio-v1' ? stored : null),
		setItem: (key: string, value: string) => {
			if (key === 'missionnaire-studio-v1') stored = value;
		}
	});
	async function load() {
		vi.resetModules();
		return import('./state.svelte');
	}
	try {
		const original = await load();
		const defaults = { recordingHqBitrateKbps: 320, recordingLqBitrateKbps: 96 };
		expect(original.studio.settings).toMatchObject(defaults);
		const draft = original.stageableSettings(original.studio.settings);
		draft.recordingHqBitrateKbps = 224;
		draft.recordingLqBitrateKbps = 32;
		expect(original.studio.settings).toMatchObject(defaults);
		Object.assign(original.studio.settings, draft);
		original.persist();
		const restored = await load();
		expect(restored.studio.settings).toMatchObject({
			recordingHqBitrateKbps: 224,
			recordingLqBitrateKbps: 32,
			recordingAudioBitrateKbps: 128,
			audioBitrateKbps: 160
		});
		restored.studio.settings.recordingLqBitrateKbps = 777;
		restored.persist();
		expect((await load()).studio.settings).toMatchObject({
			recordingHqBitrateKbps: 224,
			recordingLqBitrateKbps: 96
		});
	} finally {
		vi.unstubAllGlobals();
		vi.resetModules();
	}
});
