// The program canvas. This canvas IS the broadcast: captureStream() on it is
// what MediaRecorder encodes, so anything drawn here reaches both the app and
// YouTube. Switching scenes only changes what the next frame draws, which is
// why a scene change never interrupts the encoder or the RTMP connections.

import { drawColorBars, shouldShowBars } from './bars';
import { drawBox, toPixels, type Rect } from './geom';
import { handleForLayer, pinHandle, releaseUnusedPins } from './media.svelte';
import { lyrics, onAirLines } from './lyrics.svelte';
import {
	activeScene,
	onAirSceneId,
	persist,
	programScene,
	snapshotScene,
	studio,
	type Layer,
	type Scene,
	type TextStyle,
	type TransitionType
} from './state.svelte';

// Re-exported so callers driving a take do not need two imports to do it right.
export { onAirSceneId };
import { DEFAULT_TEXT_STYLE } from './state.svelte';

export interface TransitionPlan {
	fromSceneId: string;
	durationMs: number;
	type: TransitionType;
}

export interface Transition extends TransitionPlan {
	startedAt: number;
	fromScene?: Scene;
}

let transition: Transition | null = null;
let manualScene: Scene | null = null;
let blackFade = { from: 0, startedAt: 0, duration: 0 };

export function programBlackOpacity(now = performance.now()) {
	const target = Number(studio.programBlack);
	if (blackFade.duration <= 0) return target;
	const progress = Math.min(1, Math.max(0, (now - blackFade.startedAt) / blackFade.duration));
	return blackFade.from + (target - blackFade.from) * progress;
}

function fadeBlackTo(black: boolean, duration: number) {
	const now = performance.now();
	blackFade = { from: programBlackOpacity(now), startedAt: now, duration };
	studio.programBlack = black;
}

export function toggleProgramBlack(duration = studio.settings.transitionMs) {
	cancelTBar();
	fadeBlackTo(!studio.programBlack, duration);
}
let frames = 0;
const MEDIA_KINDS: Layer['kind'][] = ['camera', 'screen', 'image', 'video'];

/** Diagnostics: frames painted on the broadcast canvas. */
export const frameCount = () => frames;

let previewThrottled = false;

/** Save compositing work on the editor canvas only. Program feeds the
 * broadcast and recording and must keep its configured frame rate. */
export function setPreviewThrottled(enabled: boolean) {
	previewThrottled = enabled;
}

const pinnedIds = (scene?: Scene | null) => scene?.layers.map((layer) => layer.mediaHandleId) ?? [];

/** Freeze both serialisable layer settings and the live media generation. */
export function snapshotForProgram(
	scene: Scene,
	pin: (layerId: string) => string | undefined = pinHandle
): Scene {
	const snapshot = snapshotScene(scene, true);
	for (const layer of snapshot.layers) {
		if (MEDIA_KINDS.includes(layer.kind)) layer.mediaHandleId = pin(layer.id) ?? null;
	}
	return snapshot;
}

export function moveTBar(position: number) {
	if (!studio.settings.studioMode || transition || studio.programBlack || programBlackOpacity() > 0)
		return;
	if (position > 0 && !manualScene) manualScene = snapshotForProgram(activeScene());
	studio.tBarPosition = position;
}

export function cancelTBar() {
	if (!manualScene) return;
	manualScene = null;
	studio.tBarPosition = 0;
	releaseUnusedPins(pinnedIds(studio.programSceneSnapshot));
}

export function releaseTBar(snap = 10) {
	if (!manualScene) return;
	if (studio.tBarPosition >= 100 - snap) {
		studio.programSceneId = manualScene.id;
		studio.programSceneSnapshot = manualScene;
		persist();
	} else if (studio.tBarPosition > snap) return;
	cancelTBar();
}

/** Whether a scene change should animate, and for how long. Null means cut.
 *  Pure, so the decision can be tested without a canvas. */
export function transitionPlan(
	from: string,
	to: string,
	type: TransitionType,
	durationMs: number
): TransitionPlan | null {
	if ((type !== 'fade' && type !== 'slide') || durationMs <= 0) return null;
	// Re-taking the scene already on air is a no-op.
	if (from === to) return null;
	return { fromSceneId: from, durationMs, type };
}

/** Put a scene on air, fading from whatever was there. This is the only way
 *  the program scene should ever change — it is what the encoder is reading.
 *  Returns the plan it made, which is what makes the behaviour testable. */
export function takeToProgram(
	sceneId: string,
	durationMs = studio.settings.transitionMs,
	from = onAirSceneId(),
	/** Quick-transition override: take with this instead of the configured one. */
	type: TransitionType = studio.settings.transitionType,
	{ preserveBlack = false } = {}
): TransitionPlan | null {
	if (type === 'fadeToBlack' && durationMs > 0) {
		toggleProgramBlack(durationMs);
		return null;
	}
	const source = studio.scenes.find((scene) => scene.id === sceneId);
	if (!source) return null;
	cancelTBar();
	const reveal = !preserveBlack && (studio.programBlack || programBlackOpacity() > 0);
	if (reveal) fadeBlackTo(false, type === 'fade' ? durationMs : 0);
	const frozenFrom =
		!reveal && studio.settings.studioMode ? snapshotScene(programScene()) : undefined;
	// Re-taking an edited scene in Studio Mode can fade even when both snapshots share an ID.
	// When leaving black, reveal the new scene directly so the old scene cannot flash through.
	const plan = reveal
		? null
		: transitionPlan(
				from,
				studio.settings.studioMode && from === sceneId ? `${sceneId}:preview` : sceneId,
				type,
				durationMs
			);
	studio.programSceneId = sceneId;
	studio.programSceneSnapshot = studio.settings.studioMode ? snapshotForProgram(source) : null;
	transition = plan ? { ...plan, startedAt: performance.now(), fromScene: frozenFrom } : null;
	releaseUnusedPins(
		plan
			? [...pinnedIds(frozenFrom), ...pinnedIds(studio.programSceneSnapshot)]
			: pinnedIds(studio.programSceneSnapshot)
	);
	persist();
	return plan;
}

export function setStudioMode(enabled: boolean) {
	if (studio.settings.studioMode === enabled) return;
	cancelTBar();
	studio.programSceneId = studio.activeSceneId;
	studio.programSceneSnapshot = enabled ? snapshotForProgram(activeScene()) : null;
	studio.settings.studioMode = enabled;
	transition = null;
	releaseUnusedPins(pinnedIds(studio.programSceneSnapshot));
	persist();
}

/** Select a scene for editing. Outside Studio Mode that also puts it on air —
 *  which is exactly how OBS behaves with Studio Mode off. */
export function selectScene(sceneId: string) {
	// Read what is on air BEFORE moving the edit selection: outside Studio Mode
	// the on-air scene IS the edit scene, so assigning first would make the
	// transition think it was already showing the new scene and cut instead.
	const from = onAirSceneId();
	const outgoing = activeScene();
	if (outgoing.id !== sceneId) {
		cancelTBar();
		// A recording in Preview otherwise keeps running while its scene is
		// hidden. It can finish before the operator comes back to resume it.
		// Preserve any element still in Program, including a pinned snapshot.
		const onAirElements = new Set(
			studio.settings.studioMode
				? programScene().layers.map((layer) => handleForLayer(layer)?.el)
				: []
		);
		for (const layer of outgoing.layers) {
			if (layer.kind !== 'video') continue;
			const element = handleForLayer(layer)?.el;
			if (element && !onAirElements.has(element) && element instanceof HTMLVideoElement) {
				element.pause();
			}
		}
	}
	studio.activeSceneId = sceneId;
	studio.selectedLayerId = null;
	if (!studio.settings.studioMode) {
		const type = studio.settings.transitionType;
		takeToProgram(
			sceneId,
			studio.settings.transitionMs,
			from,
			type === 'fadeToBlack' ? 'fade' : type
		);
	} else persist();
}

const FONTS = {
	body: "'Outfit', system-ui, -apple-system, sans-serif",
	display: "'Cormorant Garamond', Georgia, serif"
};

function wrap(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
	const out: string[] = [];
	// Respect the operator's own line breaks first — a lyric sheet's line
	// endings are a deliberate choice, not an accident of width.
	for (const paragraph of text.split('\n')) {
		const words = paragraph.split(/\s+/).filter(Boolean);
		if (words.length === 0) {
			out.push('');
			continue;
		}
		let line = words[0];
		for (let i = 1; i < words.length; i++) {
			const candidate = `${line} ${words[i]}`;
			if (ctx.measureText(candidate).width <= maxWidth) {
				line = candidate;
			} else {
				out.push(line);
				line = words[i];
			}
		}
		out.push(line);
	}
	return out;
}

interface TextBlock {
	text: string;
	alpha: number;
	scale: number;
}

function drawTextBlocks(
	ctx: CanvasRenderingContext2D,
	blocks: TextBlock[],
	box: Rect,
	style: TextStyle,
	lineBackground = false
) {
	const visible = blocks.filter((b) => b.text.trim().length > 0);
	if (visible.length === 0) return;

	const basePx = style.size * ctx.canvas.height;
	const padding = basePx * 0.45;
	const innerWidth = Math.max(10, box.w - padding * 2);
	const lineSpacing = style.lineHeight + (lineBackground ? 0.14 : 0);

	// Lay out first, then paint: the background box has to be sized to the
	// wrapped text, and the text has to be positioned inside that box.
	const laid = visible.map((block) => {
		const px = basePx * block.scale;
		ctx.font = `${style.weight} ${px}px ${FONTS[style.font]}`;
		const content = style.uppercase ? block.text.toUpperCase() : block.text;
		const lines = wrap(ctx, content, innerWidth);
		return { ...block, px, lines, height: lines.length * px * lineSpacing };
	});

	const verticalPadding = lineBackground ? 0 : padding;
	const totalHeight = laid.reduce((sum, b) => sum + b.height, 0) + verticalPadding * 2;
	let top: number;
	if (style.valign === 'top') top = box.y;
	else if (style.valign === 'middle') top = box.y + (box.h - totalHeight) / 2;
	else top = box.y + box.h - totalHeight - (lineBackground ? basePx * 0.35 : 0);

	if (!lineBackground && style.background !== 'transparent') {
		ctx.fillStyle = style.background;
		ctx.fillRect(box.x, top, box.w, totalHeight);
	}

	const x =
		style.align === 'left'
			? box.x + padding
			: style.align === 'right'
				? box.x + box.w - padding
				: box.x + box.w / 2;
	ctx.textAlign = style.align;
	ctx.textBaseline = 'top';

	let y = top + verticalPadding;
	const layerAlpha = ctx.globalAlpha;
	for (const block of laid) {
		ctx.font = `${style.weight} ${block.px}px ${FONTS[style.font]}`;
		const lineHeight = block.px * lineSpacing;
		for (const line of block.lines) {
			if (lineBackground && line && style.background !== 'transparent') {
				const width = Math.min(ctx.measureText(line).width, innerWidth);
				const inset = block.px * 0.4;
				const left =
					style.align === 'left' ? x : style.align === 'right' ? x - width : x - width / 2;
				ctx.globalAlpha = layerAlpha;
				ctx.fillStyle = style.background;
				ctx.fillRect(left - inset, y, width + inset * 2, lineHeight);
			}
			ctx.globalAlpha = lineBackground ? layerAlpha * block.alpha : block.alpha;
			if (style.shadow) {
				// A stage is bright and a projector wall is not; the shadow is what
				// keeps white text readable over both.
				ctx.shadowColor = 'rgba(0,0,0,0.85)';
				ctx.shadowBlur = block.px * 0.18;
				ctx.shadowOffsetY = block.px * 0.04;
			}
			ctx.fillStyle = style.color;
			if (lineBackground) ctx.fillText(line, x, y + (lineHeight - block.px) / 2, innerWidth);
			else ctx.fillText(line, x, y);
			ctx.shadowColor = 'transparent';
			ctx.shadowBlur = 0;
			ctx.shadowOffsetY = 0;
			y += lineHeight;
		}
	}
	ctx.globalAlpha = 1;
}

/** Did this layer actually put pixels on the canvas? */
function drawLayer(
	ctx: CanvasRenderingContext2D,
	layer: Layer,
	nowMs: number,
	frozen: boolean
): boolean {
	if (!layer.visible) return false;
	const box = toPixels(layer.rect, ctx.canvas.width, ctx.canvas.height);
	ctx.globalAlpha = layer.opacity;

	if (layer.kind === 'color') {
		ctx.fillStyle = layer.color ?? '#000000';
		ctx.fillRect(box.x, box.y, box.w, box.h);
		ctx.globalAlpha = 1;
		return true;
	}

	if (layer.kind === 'text' || layer.kind === 'lyrics') {
		const style = layer.style ?? DEFAULT_TEXT_STYLE;
		let wrote = false;
		if (layer.kind === 'text') {
			wrote = Boolean(layer.text?.trim());
			drawTextBlocks(ctx, [{ text: layer.text ?? '', alpha: 1, scale: 1 }], box, style);
		} else {
			const { current, next } = onAirLines(nowMs, frozen);
			wrote = Boolean(current.trim());
			if (wrote) {
				drawTextBlocks(
					ctx,
					[
						{ text: current, alpha: 1, scale: 1 },
						{
							text: lyrics.mode === 'manual' && layer.showNext ? next : '',
							alpha: 0.55,
							scale: 0.72
						}
					],
					box,
					style.background === DEFAULT_TEXT_STYLE.background
						? { ...style, background: 'rgba(0,0,0,0.82)' }
						: style,
					true
				);
			}
		}
		ctx.globalAlpha = 1;
		return wrote;
	}

	const handle = handleForLayer(layer);
	const el = handle?.el;
	if (!el || (handle?.nativeCaptureId && !handle.nativeFrameReady)) {
		ctx.globalAlpha = 1;
		return false;
	}
	const srcW =
		el instanceof HTMLVideoElement
			? el.videoWidth
			: el instanceof HTMLCanvasElement
				? el.width
				: el.naturalWidth;
	const srcH =
		el instanceof HTMLVideoElement
			? el.videoHeight
			: el instanceof HTMLCanvasElement
				? el.height
				: el.naturalHeight;
	// A camera that has not delivered its first frame reports 0×0; drawing it
	// throws in some engines and draws garbage in others.
	if (!srcW || !srcH) {
		ctx.globalAlpha = 1;
		return false;
	}
	const d = drawBox(srcW, srcH, box, layer.fit);
	let drawn = false;
	try {
		ctx.drawImage(el, d.sx, d.sy, d.sw, d.sh, d.dx, d.dy, d.dw, d.dh);
		drawn = true;
	} catch {
		// Source went away between the check and the draw — skip this frame.
	}
	ctx.globalAlpha = 1;
	return drawn;
}

/** Paint a scene, then stand colour bars in its place if it turns out to have
 *  a video source that produced nothing. Every path that shows a scene goes
 *  through here, so the preview, the program and both halves of a transition
 *  all fall back the same way. */
function drawScene(ctx: CanvasRenderingContext2D, source: string | Scene, nowMs: number) {
	const scene = typeof source === 'string' ? studio.scenes.find((s) => s.id === source) : source;
	if (!scene) return;
	const frozen = typeof source !== 'string';

	let painted = false;
	let mediaLayers = 0;
	let mediaDrawn = 0;
	// Index 0 is the top layer (OBS order), so paint back to front.
	for (let i = scene.layers.length - 1; i >= 0; i--) {
		const layer = scene.layers[i];
		// An audio-only media source has no picture to fail at, so it must not
		// count as a video source that produced nothing — otherwise playing a
		// recording puts colour bars over the whole service.
		const isMedia = layer.visible && MEDIA_KINDS.includes(layer.kind) && !layer.audioOnly;
		if (isMedia) mediaLayers++;
		const drew = drawLayer(ctx, layer, nowMs, frozen);
		if (drew) painted = true;
		if (isMedia && drew) mediaDrawn++;
	}

	if (shouldShowBars(mediaLayers, mediaDrawn, painted, studio.settings.barsWhenNoSource)) {
		drawColorBars(ctx);
	}
}

/** Scratch canvas for cross-fades. The incoming scene has to be composited
 *  whole before it is faded in: drawing its layers straight onto the program
 *  canvas at a reduced alpha does not work, because every layer sets its own
 *  globalAlpha and wipes the transition's. It also looks wrong — you would see
 *  each layer of the new scene through the others instead of one picture
 *  dissolving into another. */
let scratch: HTMLCanvasElement | null = null;

function scratchContext(width: number, height: number): CanvasRenderingContext2D | null {
	if (!scratch) scratch = document.createElement('canvas');
	if (scratch.width !== width || scratch.height !== height) {
		scratch.width = width;
		scratch.height = height;
	}
	const context = scratch.getContext('2d');
	// Transparent, not black: filling black first would dip the fade through
	// a dark frame instead of dissolving cleanly.
	context?.clearRect(0, 0, width, height);
	return context;
}

/** Paint `sceneId` into `ctx`. `withTransition` is true only for the program
 *  canvas — the edit preview shows its scene outright, so the operator sees
 *  what they are building rather than a fade they did not ask for. */
export function renderFrame(
	ctx: CanvasRenderingContext2D,
	sceneId: string,
	withTransition: boolean,
	nowMs = Date.now()
) {
	const black = withTransition ? programBlackOpacity() : 0;
	ctx.save();
	ctx.fillStyle = '#000000';
	ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
	const animation = withTransition ? transition : null;
	const manual = withTransition ? manualScene : null;
	const progress = animation
		? (performance.now() - animation.startedAt) / animation.durationMs
		: manual
			? studio.tBarPosition / 100
			: 1;
	if (animation && progress >= 1) {
		transition = null;
		releaseUnusedPins(pinnedIds(studio.programSceneSnapshot));
	}
	if (black < 1) {
		const currentScene = withTransition && studio.settings.studioMode ? programScene() : sceneId;
		const outgoing = manual ? currentScene : (animation?.fromScene ?? animation?.fromSceneId);
		const scene =
			manual || (animation && progress < 1)
				? scratchContext(ctx.canvas.width, ctx.canvas.height)
				: null;
		if (scene && outgoing) {
			const { width, height } = ctx.canvas;
			if (manual || animation?.type === 'slide') {
				// Complete pictures fill the frame even when a scene has transparent areas.
				scene.fillStyle = '#000000';
				scene.fillRect(0, 0, width, height);
			}
			drawScene(scene, manual ?? currentScene, nowMs);
			if (animation?.type === 'slide') {
				const offset = Math.round(progress * width);
				ctx.save();
				ctx.translate(-offset, 0);
				drawScene(ctx, outgoing, nowMs);
				ctx.restore();
				ctx.drawImage(scene.canvas, width - offset, 0);
			} else {
				drawScene(ctx, outgoing, nowMs);
				ctx.globalAlpha = progress;
				ctx.drawImage(scene.canvas, 0, 0);
			}
		} else {
			drawScene(ctx, currentScene, nowMs);
		}
		if (black > 0) {
			ctx.fillStyle = '#000000';
			ctx.globalAlpha = black;
			ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
		}
	}
	ctx.restore();
}

/** Drives renderFrame at the configured fps. Returns a stop function.
 *
 *  WebKit stops requestAnimationFrame outright once the page is hidden, so the
 *  loop falls back to a timer. Studio disables WebKit's hidden-page timer
 *  throttling when the macOS webview supports it. Covering the window does
 *  not count as hidden, because occlusion detection is disabled at startup. */
export function startRenderLoop(
	canvas: HTMLCanvasElement,
	sceneId: () => string,
	withTransition: boolean,
	fps: () => number
): () => void {
	const ctx = canvas.getContext('2d', { alpha: false });
	if (!ctx) throw new Error('Canvas 2D indisponible');
	let stopped = false;
	let rafId = 0;
	let timerId: ReturnType<typeof setTimeout> | undefined;
	let last = 0;

	function frameInterval() {
		const requested = fps();
		const rate = !withTransition && previewThrottled ? Math.min(5, requested) : requested;
		return 1000 / Math.max(1, rate);
	}

	const tick = (now: number) => {
		if (stopped) return;
		const interval = frameInterval();
		const elapsed = now - last + 1;
		if (elapsed >= interval) {
			// Use the same 1 ms tolerance to advance the schedule so an early
			// display tick consumes its frame instead of rendering it twice.
			last += Math.floor(elapsed / interval) * interval;
			renderFrame(ctx, sceneId(), withTransition);
			if (withTransition) frames++;
		}
		schedule();
	};

	function schedule() {
		if (stopped) return;
		if (document.visibilityState === 'hidden') {
			timerId = setTimeout(() => tick(performance.now()), frameInterval());
		} else {
			rafId = requestAnimationFrame(tick);
		}
	}

	schedule();
	const onVisibility = () => {
		cancelAnimationFrame(rafId);
		clearTimeout(timerId);
		schedule();
	};
	document.addEventListener('visibilitychange', onVisibility);

	return () => {
		stopped = true;
		cancelAnimationFrame(rafId);
		clearTimeout(timerId);
		document.removeEventListener('visibilitychange', onVisibility);
	};
}
