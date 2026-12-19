import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBm25Retriever } from '../../../lib/retrieval/bm25.js';
import type { Chunk } from '../../../lib/retrieval/types.js';

const CHUNKS: Chunk[] = [
	{ id: 'a#0', documentId: 'a', title: 'A', headings: ['H'], text: 'alpha text' },
	{ id: 'b#0', documentId: 'b', title: 'B', headings: [], text: 'beta text' }
];

const HEX = /^[0-9a-f]{64}$/;

function digestSpy() {
	return vi.spyOn(globalThis.crypto.subtle, 'digest');
}

function deferred<T>() {
	let resolve: (value: T) => void = () => undefined;
	let reject: (reason: unknown) => void = () => undefined;
	const promise = new Promise<T>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	return { promise, resolve, reject };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('bm25 version memo after a failed hash', () => {
	it('given a first hash that fails, when version is called again, then the failure was not kept and the digest matches a fresh retriever', async () => {
		const failure = new Error('digest unavailable');
		const spy = digestSpy().mockRejectedValueOnce(failure);
		const retriever = createBm25Retriever(CHUNKS);

		await expect(retriever.version()).rejects.toBe(failure);
		const later = await retriever.version();

		expect(later).toMatch(HEX);
		expect(later).toBe(await createBm25Retriever(CHUNKS).version());
		expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
	});

	it('given a hash that succeeded after a failure, when version is called again, then the digest is kept and not hashed again', async () => {
		const spy = digestSpy().mockRejectedValueOnce(new Error('digest unavailable'));
		const retriever = createBm25Retriever(CHUNKS);
		await expect(retriever.version()).rejects.toThrow('digest unavailable');
		const first = await retriever.version();
		const callsAfterSuccess = spy.mock.calls.length;

		const second = await retriever.version();
		const third = await retriever.version();

		expect(second).toBe(first);
		expect(third).toBe(first);
		expect(spy.mock.calls.length).toBe(callsAfterSuccess);
	});

	it('given several callers during one failing hash, when it rejects, then they share that one attempt and all see its rejection', async () => {
		const gate = deferred<ArrayBuffer>();
		const spy = digestSpy().mockImplementationOnce(() => gate.promise);
		const retriever = createBm25Retriever(CHUNKS);
		const failure = new Error('digest unavailable');

		const settled = Promise.allSettled([
			retriever.version(),
			retriever.version(),
			retriever.version()
		]);
		expect(spy).toHaveBeenCalledTimes(1);
		gate.reject(failure);
		const results = await settled;

		expect(spy).toHaveBeenCalledTimes(1);
		expect(results.map((result) => result.status)).toStrictEqual([
			'rejected',
			'rejected',
			'rejected'
		]);
		for (const result of results) {
			expect((result as PromiseRejectedResult).reason).toBe(failure);
		}
	});

	it('given callers after a failed attempt, when two call at once, then they share one fresh attempt that succeeds and is kept', async () => {
		const spy = digestSpy().mockRejectedValueOnce(new Error('digest unavailable'));
		const retriever = createBm25Retriever(CHUNKS);
		await expect(retriever.version()).rejects.toThrow('digest unavailable');
		const callsBefore = spy.mock.calls.length;

		const [one, two] = await Promise.all([retriever.version(), retriever.version()]);

		expect(one).toMatch(HEX);
		expect(two).toBe(one);
		expect(spy.mock.calls.length).toBe(callsBefore + 1);
		expect(await retriever.version()).toBe(one);
		expect(spy.mock.calls.length).toBe(callsBefore + 1);
	});

	it('given a caller that retries inside its own rejection handler, when the first attempt rejects, then the retry already starts a fresh attempt', async () => {
		const spy = digestSpy().mockRejectedValueOnce(new Error('digest unavailable'));
		const retriever = createBm25Retriever(CHUNKS);

		const recovered = await retriever.version().catch(() => retriever.version());

		expect(recovered).toMatch(HEX);
		expect(spy.mock.calls.length).toBe(2);
	});

	it('given two failures in a row, when version is called each time, then every failure propagates and only the later success is kept', async () => {
		const first = new Error('first');
		const second = new Error('second');
		const spy = digestSpy().mockRejectedValueOnce(first).mockRejectedValueOnce(second);
		const retriever = createBm25Retriever(CHUNKS);

		await expect(retriever.version()).rejects.toBe(first);
		await expect(retriever.version()).rejects.toBe(second);
		const kept = await retriever.version();

		expect(kept).toMatch(HEX);
		expect(spy.mock.calls.length).toBe(3);
		expect(await retriever.version()).toBe(kept);
		expect(spy.mock.calls.length).toBe(3);
	});

	it('given retrievers over the same chunks, when one fails its first hash, then another retriever and retrieval are unaffected', async () => {
		digestSpy().mockRejectedValueOnce(new Error('digest unavailable'));
		const failing = createBm25Retriever(CHUNKS);
		const healthy = createBm25Retriever(CHUNKS);

		await expect(failing.version()).rejects.toThrow('digest unavailable');

		expect(await healthy.version()).toMatch(HEX);
		expect((await failing.retrieve('alpha')).map((hit) => hit.id)).toStrictEqual(['a#0']);
	});
});
