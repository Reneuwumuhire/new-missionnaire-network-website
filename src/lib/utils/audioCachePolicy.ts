export const AUDIO_CACHE_NAME = 'audio-cache-v1';
const MAX_AUDIO_CACHE_BYTES = 25 * 1024 * 1024;

/** Only finite, complete, unencoded audio bodies may be synthesized into Range responses. */
export function cacheableAudioLength(response: Response): number | null {
	const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
	if (!type || (!type.startsWith('audio/') && type !== 'application/octet-stream')) return null;
	const encoding = response.headers.get('content-encoding');
	if (encoding && encoding.toLowerCase() !== 'identity') return null;
	if (/no-store|private/i.test(response.headers.get('cache-control') ?? '')) return null;
	const length = Number(response.headers.get('content-length'));
	if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_AUDIO_CACHE_BYTES) return null;
	const range = response.headers.get('content-range');
	if (response.status === 200 && !range) return length;
	if (response.status === 206 && range) {
		const match = /^bytes 0-(\d+)\/(\d+)$/i.exec(range);
		if (match && Number(match[1]) === length - 1 && Number(match[2]) === length) return length;
	}
	return null;
}

export function validCachedAudio(response: Response): boolean {
	return response.status === 200 && cacheableAudioLength(response) !== null;
}

export async function sliceCachedToRange(
	response: Response,
	rangeHeader: string
): Promise<Response | null> {
	// Parse "bytes=START-END" / "bytes=START-" / "bytes=-SUFFIX".
	const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
	if (!match || (!match[1] && !match[2])) return null;
	const blob = await response.blob();
	const total = blob.size;
	if (total !== Number(response.headers.get('content-length')))
		throw new Error('Incomplete cached audio');

	let start: number;
	let end: number;
	if (match[1] === '' && match[2] !== '') {
		// Suffix range: last N bytes.
		const suffix = Number.parseInt(match[2], 10);
		start = Math.max(0, total - suffix);
		end = total - 1;
	} else {
		start = match[1] === '' ? 0 : Number.parseInt(match[1], 10);
		end = match[2] === '' ? total - 1 : Number.parseInt(match[2], 10);
	}

	if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
		return new Response(null, {
			status: 416,
			statusText: 'Range Not Satisfiable',
			headers: { 'Content-Range': `bytes */${total}` }
		});
	}

	end = Math.min(end, total - 1);
	const chunk = blob.slice(start, end + 1);
	const length = end - start + 1;

	return new Response(chunk, {
		status: 206,
		statusText: 'Partial Content',
		headers: copyResponseHeaders(response, {
			'Content-Range': `bytes ${start}-${end}/${total}`,
			'Content-Length': String(length),
			'Accept-Ranges': 'bytes'
		})
	});
}

export function copyResponseHeaders(
	response: Response,
	overrides: Record<string, string>
): Headers {
	const headers = new Headers();
	response.headers.forEach((value, key) => {
		const k = key.toLowerCase();
		// Drop length/range so callers can set fresh, accurate values.
		if (k === 'content-length' || k === 'content-range' || k === 'content-encoding') return;
		headers.set(key, value);
	});
	for (const [k, v] of Object.entries(overrides)) headers.set(k, v);
	if (!headers.has('Accept-Ranges')) headers.set('Accept-Ranges', 'bytes');
	return headers;
}
