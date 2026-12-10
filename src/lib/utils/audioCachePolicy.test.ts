import { describe, expect, it } from 'vitest';
import { cacheableAudioLength, validCachedAudio, sliceCachedToRange } from './audioCachePolicy';

function audio(status = 200, extra: Record<string, string> = {}) {
	return new Response('12345', {
		status,
		headers: { 'content-type': 'audio/mpeg', 'content-length': '5', ...extra }
	});
}

describe('audio cache validation', () => {
	it('preserves valid offline audio and full-file range responses', () => {
		expect(validCachedAudio(audio())).toBe(true);
		expect(cacheableAudioLength(audio(206, { 'content-range': 'bytes 0-4/5' }))).toBe(5);
		expect(validCachedAudio(audio(206, { 'content-range': 'bytes 0-4/5' }))).toBe(false);
	});
	it.each<Record<string, string>>([
		{ 'content-type': 'text/html' },
		{ 'content-length': '0' },
		{ 'content-length': 'NaN' },
		{ 'content-length': '26214401' },
		{ 'content-encoding': 'gzip' },
		{ 'cache-control': 'no-store' },
		{ 'content-range': 'bytes 0-4/10' }
	])('rejects invalid cached responses: %j', (headers) => {
		expect(validCachedAudio(audio(200, headers))).toBe(false);
	});
	it('does not cache partial seeks or unbounded audio streams', () => {
		expect(cacheableAudioLength(audio(206, { 'content-range': 'bytes 5-9/10' }))).toBeNull();
		expect(
			cacheableAudioLength(new Response('stream', { headers: { 'content-type': 'audio/mpeg' } }))
		).toBeNull();
	});
});

describe('offline audio ranges', () => {
	it.each([
		['bytes=0-1', '12', 'bytes 0-1/5'],
		['bytes=2-', '345', 'bytes 2-4/5'],
		['bytes=-2', '45', 'bytes 3-4/5']
	])('serves correct bytes for %s', async (range, body, contentRange) => {
		const response = await sliceCachedToRange(audio(), range);
		expect(response?.status).toBe(206);
		expect(response?.headers.get('content-range')).toBe(contentRange);
		expect(await response?.text()).toBe(body);
	});
	it('detects truncated bodies', async () => {
		await expect(
			sliceCachedToRange(audio(200, { 'content-length': '10' }), 'bytes=0-')
		).rejects.toThrow('Incomplete');
	});
	it('does not fabricate a response for unsupported ranges', async () => {
		expect(await sliceCachedToRange(audio(), 'bytes=0-1,4-5')).toBeNull();
	});
});
