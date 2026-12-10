/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />

import { version } from '$app/env';
import { assets, immutable } from '$app/manifest';
import { pushNotificationContent } from '$lib/push-notification-content';
import {
	AUDIO_CACHE_NAME,
	validCachedAudio,
	cacheableAudioLength,
	sliceCachedToRange,
	copyResponseHeaders
} from '$lib/utils/audioCachePolicy';

const sw = self as unknown as ServiceWorkerGlobalScope;

// ── App shell cache (versioned) ───────────────────────────────────
// Bumped on every deploy via the SvelteKit-injected `version` token.
// Old shells are deleted in `activate` so users always run the latest
// HTML/CSS/JS even when the network is unreachable.
const APP_SHELL_CACHE = `app-shell-${version}`;

// ── Audio cache (version-independent, NEW name kept stable) ───────
// Stable cache for audio files so cached tracks survive deploys —
// users don't lose their offline music every time the app updates.
const AUDIO_EXTENSIONS = ['.mp3', '.ogg', '.wav', '.flac', '.aac', '.m4a'];

// Pages whose audio playback should never populate the cache. Matches
// /predications and /predications/[slug] — sermons originate there.
const NO_CACHE_REFERRER_PREFIXES = ['/predications'];

function isFromNoCachePage(request: Request): boolean {
	const referrer = request.referrer;
	if (!referrer) return false;
	try {
		const refUrl = new URL(referrer);
		return NO_CACHE_REFERRER_PREFIXES.some((prefix) => refUrl.pathname.startsWith(prefix));
	} catch {
		return false;
	}
}

// ── YouTube thumbnails cache (version-independent) ────────────────
const YT_THUMB_CACHE = 'yt-thumbnails';

// ── Offline fallback page ─────────────────────────────────────────
// Pre-cached during install. Served when both the network and the
// app-shell cache miss for navigation requests.
const OFFLINE_URL = '/offline.html';

function isAudioRequest(url: URL): boolean {
	const path = url.pathname.toLowerCase();
	return AUDIO_EXTENSIONS.some((ext) => path.endsWith(ext));
}

// ── Critical app shell (always pre-cached on install) ─────────────
// Audio is deliberately excluded: /static currently contains a 33 MB
// MP3, and downloading it while iOS is launching/installing the PWA can
// exhaust WebKit's page process. Audio keeps its own on-demand cache.
const APP_SHELL_ASSETS = [
	...immutable.map(({ path }) => path),
	...assets
		.map(({ path }) => path)
		.filter((asset) => !isAudioRequest(new URL(asset, sw.location.origin))),
	OFFLINE_URL,
	'/'
];

// Manifest paths are relative to the site root; request URL pathnames
// include a leading slash. Keep this list separate from navigations so
// the home page still gets refreshed in the background.
const CACHE_FIRST_ASSET_PATHS = new Set(
	[...immutable, ...assets].map(({ path }) => new URL(path, sw.location.origin).pathname)
);

// ── Install ───────────────────────────────────────────────────────
// Pre-cache the app shell so the first paint after install works
// fully offline. We DO NOT auto-skipWaiting here — that's handled
// conditionally in the `message` handler so updates show a banner
// instead of forcing a silent reload.
sw.addEventListener('install', (event) => {
	event.waitUntil(
		(async () => {
			const cache = await caches.open(APP_SHELL_CACHE).catch(() => null);
			// Cache one asset at a time. iOS runs the service worker beside
			// the page in a memory-constrained WebKit process, so a burst of
			// simultaneous fetch + CacheStorage writes can crash the launch.
			// Individual failures stay best-effort and don't abort install.
			for (const asset of cache ? APP_SHELL_ASSETS : []) {
				try {
					const response = await fetch(asset, { cache: 'reload' });
					if (response.ok && !/no-store|private/i.test(response.headers.get('cache-control') ?? ''))
						await cache?.put(asset, response);
				} catch {
					/* skip individual failures — best-effort pre-cache */
				}
			}

			// First-install fast path: when there's no previously active
			// worker, the user has never had a cached shell — take
			// control immediately so subsequent navigations hit the cache
			// without a manual reload. Updates (when an old SW is still
			// active) take the message-driven path: banner → user click
			// → SKIP_WAITING message → controllerchange → reload.
			if (!sw.registration.active) {
				await sw.skipWaiting();
			}
		})()
	);
});

// ── Activate ──────────────────────────────────────────────────────
// Delete previous versions of the app shell; preserve unrelated caches
// and migrate the independently versioned audio library in place.
sw.addEventListener('activate', (event) => {
	event.waitUntil(
		(async () => {
			const keys = await caches.keys().catch(() => []);
			await Promise.all(
				keys.map((key) => {
					if (key === APP_SHELL_CACHE) return undefined;
					if (key === AUDIO_CACHE_NAME) return undefined;
					if (key === YT_THUMB_CACHE) return undefined;
					if (key.startsWith('app-shell-')) return caches.delete(key).catch(() => {});
					return undefined;
				})
			);
			// Migrate in place: discard invalid legacy entries without deleting
			// the listener's entire offline library.
			try {
				const audio = await caches.open(AUDIO_CACHE_NAME);
				for (const key of await audio.keys()) {
					const cached = await audio.match(key);
					if (!cached || !validCachedAudio(cached)) await audio.delete(key);
				}
			} catch {
				// Storage is optional, including during upgrades.
			}
			await sw.clients.claim();

			// Tell every controlled client which version is now active.
			// The layout uses this to decide whether to show the update
			// banner: if the client was already running, the version it
			// booted with no longer matches the controller and we want
			// the user to reload to pick up the new bundle.
			const clientList = await sw.clients.matchAll({ includeUncontrolled: true });
			for (const client of clientList) {
				client.postMessage({ type: 'SW_ACTIVATED', version });
			}
		})()
	);
});

// ── Message handler — controlled update flow ─────────────────────
// The page sends `{type: 'SKIP_WAITING'}` after the listener clicks
// "Reload" on the update banner. We swap the waiting SW into active
// state; the layout listens for `controllerchange` and reloads.
sw.addEventListener('message', (event) => {
	if (!event.data) return;
	if (event.data.type === 'SKIP_WAITING') {
		sw.skipWaiting();
	}
	if (event.data.type === 'GET_VERSION' && event.source) {
		(event.source as Client).postMessage({
			type: 'VERSION',
			version,
			requestId: event.data.requestId
		});
	}
});

// ── Push Notifications ────────────────────────────────────────────

function ackNotification(action: string, tag: string) {
	fetch('/api/notifications/ack', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ action, tag, timestamp: Date.now() })
	}).catch(() => {
		// Best-effort tracking — don't block user interaction
	});
}

sw.addEventListener('push', (event) => {
	if (!event.data) return;

	try {
		const payload = event.data.json() as {
			title: string;
			body: string;
			url?: string;
			icon?: string;
			image?: string;
			tag?: string;
			event?: string;
			scheduledAtIso?: string;
			scheduledTitle?: string;
			broadcastTitle?: string;
			broadcastDescription?: string;
		};

		// Server-chosen tag first (lets go-live/end pushes for the same
		// broadcast replace each other); URL keeps older payloads grouped.
		const tag = payload.tag || payload.url || 'missionnaire-notification';

		event.waitUntil(
			(async () => {
				let locale: 'fr' | 'en' = 'fr';
				try {
					const response = await fetch('/api/notifications/locale', { credentials: 'same-origin' });
					if (response.ok && (await response.json()).locale === 'en') locale = 'en';
				} catch {
					// Offline pushes retain the French server copy.
				}
				const content = pushNotificationContent(payload, locale);
				const options: NotificationOptions & {
					renotify?: boolean;
					image?: string;
					actions?: { action: string; title: string; icon?: string }[];
				} = {
					body: content.body,
					icon: payload.icon || '/favicon.png',
					badge: '/favicon.png',
					data: { url: payload.url || '/' },
					tag,
					renotify: true,
					actions: [
						{ action: 'open', title: content.open },
						{ action: 'dismiss', title: content.dismiss }
					]
				};
				if (payload.image) options.image = payload.image;

				// Show the OS notification.
				await sw.registration.showNotification(content.title, options);
				ackNotification('received', tag);

				// AND broadcast the same payload to every open tab so the in-app UI
				// (live banner, radio player, etc.) reacts immediately without any
				// network request. Tabs that aren't subscribed to RADIO_PUSH ignore
				// this message. Same-browser cross-tab consistency is handled by
				// each tab forwarding onto a BroadcastChannel.
				try {
					const clientList = await sw.clients.matchAll({
						type: 'window',
						includeUncontrolled: true
					});
					for (const client of clientList) {
						client.postMessage({ type: 'RADIO_PUSH', payload });
					}
				} catch (broadcastErr) {
					console.error('[SW] Push client-broadcast failed:', broadcastErr);
				}
			})()
		);
	} catch (e) {
		console.error('[SW] Error handling push event:', e);
	}
});

sw.addEventListener('notificationclick', (event) => {
	event.notification.close();

	const url = (event.notification.data?.url as string) || '/';
	const tag = event.notification.tag || 'unknown';
	const action = event.action || 'click';

	// Track that the user interacted with the notification
	ackNotification(action === 'dismiss' ? 'dismissed' : 'clicked', tag);

	// "dismiss" action — just close, don't navigate
	if (action === 'dismiss') return;

	event.waitUntil(
		sw.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
			// Focus an existing tab already on the target URL
			for (const client of clients) {
				if (new URL(client.url).pathname === url && 'focus' in client) {
					return client.focus();
				}
			}
			// Focus any existing tab on the same origin and navigate it
			for (const client of clients) {
				if (new URL(client.url).origin === sw.location.origin && 'focus' in client) {
					return client
						.focus()
						.then((c) => ('navigate' in c ? c.navigate(url) : sw.clients.openWindow(url)));
				}
			}
			// Otherwise open a new window
			return sw.clients.openWindow(url);
		})
	);
});

// ── Fetch / Cache strategies ──────────────────────────────────────
// Three clearly-separated lanes:
//   1. Audio  → AUDIO_CACHE_NAME, cache-first with Range slicing
//   2. Data   → /api/* — network-only (never cached, always fresh)
//   3. Shell  → APP_SHELL_CACHE — cache-first for build/static assets,
//              network-first for navigations, network-first
//              with cache fallback for everything else same-origin
// Cross-origin everything else (except YouTube thumbs) is left alone.

sw.addEventListener('fetch', (event) => {
	if (event.request.method !== 'GET') return;

	const url = new URL(event.request.url);

	// Lane 2: Data / API — never cache, always hit the network.
	// Crawler files also shouldn't be cached.
	if (url.pathname.startsWith('/api/') || url.pathname.endsWith('/__data.json')) return;
	// Live playlists and segments must always come from the live origin.
	if (url.pathname.startsWith('/hls/') || url.pathname.endsWith('.m3u8')) return;
	if (event.request.cache === 'no-store') return;
	// Search snippets follow current publication state, never a cached page.
	if (url.pathname === '/recherche' || url.pathname.startsWith('/recherche/')) return;
	if (url.pathname.startsWith('/lecture/')) return;
	if (url.pathname === '/robots.txt' || url.pathname === '/sitemap.xml') return;

	// Lane 1: Audio — cache-first with Range support. Lives in its own
	// versioned cache so deploys don't wipe the listener's library.
	if (isAudioRequest(url) || event.request.destination === 'audio') {
		// Live/extensionless streams must never be stored as finite files.
		if (
			!isAudioRequest(url) ||
			(url.origin !== sw.location.origin && event.request.mode === 'no-cors')
		)
			return;
		event.respondWith(handleAudioFetch(event));
		return;
	}

	// YouTube thumbnails — cache-first, separate cache.
	if (url.hostname === 'i.ytimg.com') {
		event.respondWith(handleThumbnailFetch(event.request));
		return;
	}

	// Don't intercept other cross-origin requests (fonts.googleapis,
	// analytics, etc.) — let the browser handle them normally.
	if (url.origin !== sw.location.origin) return;

	// Lane 3: App shell.
	event.respondWith(handleAppShellFetch(event, url));
});

async function handleThumbnailFetch(request: Request): Promise<Response> {
	const cache = await caches.open(YT_THUMB_CACHE);
	const cached = await cache.match(request);
	if (cached) return cached;
	try {
		const response = await fetch(request);
		if (response.ok) cache.put(request, response.clone());
		return response;
	} catch {
		return new Response('', { status: 504 });
	}
}

async function handleAppShellFetch(event: FetchEvent, url: URL): Promise<Response> {
	const request = event.request;
	// Storage can be unavailable (quota, private browsing, WebKit eviction).
	// In that case the site must behave like a normal network-only website.
	const cache = await caches.open(APP_SHELL_CACHE).catch(() => null);
	if (!cache) return fetch(request);
	const match = (key: Request | string) => cache.match(key).catch(() => undefined);
	const remember = (response: Response) => {
		if (
			response.status === 200 &&
			!/no-store|private/i.test(response.headers.get('cache-control') ?? '')
		) {
			event.waitUntil(cache.put(request, response.clone()).catch(() => {}));
		}
	};

	// Only immutable build chunks and static assets are cache-first.
	if (request.mode !== 'navigate' && CACHE_FIRST_ASSET_PATHS.has(url.pathname)) {
		const cached = await match(request);
		if (cached) return cached;
		try {
			const response = await fetch(request);
			remember(response);
			return response;
		} catch {
			return (await match(url.pathname)) ?? new Response('', { status: 504 });
		}
	}

	// Network first: cached pages must not hide a new deployment, live
	// status or updated media URL. Fall back only when the network fails.
	try {
		const response = await fetch(request, request.mode === 'navigate' ? { cache: 'no-cache' } : {});
		remember(response);
		return response;
	} catch {
		const cached = await match(request);
		if (cached) return cached;
		return request.mode === 'navigate' ? offlineResponse(cache) : new Response('', { status: 504 });
	}
}

async function offlineResponse(cache: Cache): Promise<Response> {
	const offline = await cache.match(OFFLINE_URL);
	if (offline) return offline;
	const cachedIndex = await cache.match('/');
	if (cachedIndex) return cachedIndex;
	return new Response(
		'<!DOCTYPE html><meta charset="utf-8"><title>Hors ligne</title><body style="font-family:system-ui;background:#FAF8F3;color:#292524;padding:48px;text-align:center"><h1>Hors ligne</h1><p>Aucune connexion. Réessayez dans un instant.</p></body>',
		{
			status: 503,
			headers: { 'Content-Type': 'text/html; charset=utf-8' }
		}
	);
}

// ── Audio cache-first helpers (unchanged) ────────────────────────
// Cache key strips method/body/Range so every variant of "play this
// track" — full GET, byte-range probe, seek-to-the-end probe — hits
// the same cached entry.
function buildAudioCacheKey(request: Request): Request {
	return new Request(request.url, { method: 'GET' });
}

async function handleAudioFetch(event: FetchEvent): Promise<Response> {
	const request = event.request;
	const cacheKey = buildAudioCacheKey(request);
	const rangeHeader = request.headers.get('range');
	const cache = await caches.open(AUDIO_CACHE_NAME).catch(() => null);
	if (cache) {
		try {
			const cached = await cache.match(cacheKey);
			if (cached) {
				if (validCachedAudio(cached)) {
					if (!rangeHeader) return cached;
					const partial = await sliceCachedToRange(cached, rangeHeader);
					if (partial) return partial;
				} else {
					await cache.delete(cacheKey);
				}
			}
		} catch {
			// An unreadable cached body should not block playback.
			await cache.delete(cacheKey).catch(() => {});
		}
	}

	// Bypass the HTTP cache as well on a cache miss/recovery. Preserve the
	// original URL, credentials and Range header (signed URLs must stay intact).
	let response: Response;
	try {
		response = await fetch(request, { cache: 'reload' });
	} catch {
		return new Response('Offline', { status: 503, statusText: 'Offline' });
	}
	const length = cacheableAudioLength(response);
	if (cache && length !== null && !isFromNoCachePage(request)) {
		event.waitUntil(captureAudio(cache, cacheKey, response.clone(), length));
	}
	return response;
}

/** Store only verified, bounded complete bodies. Never start a second full
 * download to satisfy a partial seek; that competes with current playback. */
async function captureAudio(cache: Cache, key: Request, response: Response, length: number) {
	try {
		const blob = await response.blob();
		if (blob.size !== length) return;
		const headers = copyResponseHeaders(response, { 'Content-Length': String(length) });
		await cache.put(key, new Response(blob, { status: 200, headers }));
	} catch {
		// Quota, interrupted transfer or invalid response: leave it uncached.
	}
}
