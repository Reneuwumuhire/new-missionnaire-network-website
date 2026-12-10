import { expect, it, vi } from 'vitest';
import { load } from './+page.server';
import type { PageServerLoad } from './$types';

function loadCatalog(query: string, isDataRequest = false) {
	const fetch = vi.fn(async () => Response.json({ data: [], total: 0 }));
	const url = new URL(`/predications${query}`, 'https://example.com');
	return {
		fetch,
		result: load({ fetch, isDataRequest, url } as unknown as Parameters<PageServerLoad>[0])
	};
}

it.each(['', '?page=1', '?author=Retransmissions'])(
	'loads retransmissions for the catalog URL %j',
	async (query) => {
		const { fetch, result } = loadCatalog(query);
		await expect(result).resolves.toMatchObject({
			author: 'Retransmissions',
			filterType: 'retransmission'
		});
		expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/retransmissions\?/));
		expect(fetch).not.toHaveBeenCalledWith(expect.stringMatching(/^\/api\/sermons\?/));
	}
);

it.each(['?author=William%20Marrion%20Branham&language=english', '?language=english'])(
	'loads the Branham catalog for the English-sermon link %j',
	async (query) => {
		const { fetch, result } = loadCatalog(query);
		await expect(result).resolves.toMatchObject({ filterType: 'sermon', language: 'english' });
		expect(fetch).toHaveBeenCalledWith(
			expect.stringMatching(/^\/api\/sermons\?.*language=english/)
		);
	}
);

it('selects retransmissions during client navigation before its list loads', async () => {
	const { fetch, result } = loadCatalog('?page=1', true);
	await expect(result).resolves.toMatchObject({ filterType: 'retransmission', deferred: true });
	expect(fetch).not.toHaveBeenCalled();
});
