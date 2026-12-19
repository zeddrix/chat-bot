import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import type { ChatContext, GenerateInput } from '../../../lib/core/types.js';
import { createBm25Retriever } from '../../../lib/retrieval/bm25.js';
import { createRetrieveHook } from '../../../lib/retrieval/pipeline.js';
import type { RetrievalHit, Retriever } from '../../../lib/retrieval/types.js';

function within<T>(promise: Promise<T>, label: string): Promise<T> {
	let done = false;
	const guard = new Promise<never>((_, reject) => {
		const spin = (turns: number) => {
			if (done) return;
			if (turns === 0) reject(new Error(`${label} never settled`));
			else setImmediate(() => spin(turns - 1));
		};
		spin(2000);
	});
	return Promise.race([promise, guard]).finally(() => {
		done = true;
	});
}

vi.setConfig({ testTimeout: 30_000 });

const CTX: ChatContext = { userId: 'user-1', clientId: '192.0.2.1' };
const NOW = Date.UTC(2026, 11, 19, 16, 0, 0);

function hit(id: string, text: string): RetrievalHit {
	return {
		id,
		documentId: id.split('#')[0] ?? id,
		title: 'Doc',
		headings: [],
		text,
		score: 2
	};
}

function stub(hits: RetrievalHit[]) {
	const retrieve = vi.fn<Retriever['retrieve']>(async () => hits);
	const retriever: Retriever = { name: 'stub', retrieve };
	return { retriever, retrieve };
}

describe('createRetrieveHook abort signal', () => {
	it('given no signal, when called, then the retriever options are exactly what they were before: {} or only the limit', async () => {
		const plain = stub([hit('a#0', 'text')]);
		const limited = stub([hit('a#0', 'text')]);

		await createRetrieveHook(plain.retriever)({ query: 'cancel', history: [], ctx: CTX });
		await createRetrieveHook(limited.retriever, { limit: 3 })({
			query: 'cancel',
			history: [],
			ctx: CTX
		});

		expect(plain.retrieve.mock.calls[0][1]).toStrictEqual({});
		expect(limited.retrieve.mock.calls[0][1]).toStrictEqual({ limit: 3 });
	});

	it('given a live signal, when called, then the retriever receives the same signal beside the limit and the documents come back', async () => {
		const { retriever, retrieve } = stub([hit('a#0', 'text')]);
		const controller = new AbortController();

		const documents = await createRetrieveHook(retriever, { limit: 2 })({
			query: 'cancel',
			history: [],
			ctx: CTX,
			signal: controller.signal
		});

		expect(retrieve.mock.calls[0][1]).toStrictEqual({ limit: 2, signal: controller.signal });
		expect(documents.map((doc) => doc.id)).toStrictEqual(['a#0']);
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
	});

	it('given an already aborted signal, when called, then it rejects with the reason before the query hook or the retriever run, even for an empty query', async () => {
		const { retriever, retrieve } = stub([hit('a#0', 'text')]);
		const query = vi.fn((input: { query: string }) => input.query);
		const reason = new Error('gone');
		const controller = new AbortController();
		controller.abort(reason);
		const hook = createRetrieveHook(retriever, { query });

		await expect(
			hook({ query: 'cancel', history: [], ctx: CTX, signal: controller.signal })
		).rejects.toBe(reason);
		await expect(
			hook({ query: '   ', history: [], ctx: CTX, signal: controller.signal })
		).rejects.toBe(reason);

		expect(query).not.toHaveBeenCalled();
		expect(retrieve).not.toHaveBeenCalled();
	});

	it('given an aborted signal with the default reason, when called, then it rejects with an AbortError', async () => {
		const { retriever } = stub([]);
		const controller = new AbortController();
		controller.abort();

		await expect(
			createRetrieveHook(retriever)({
				query: 'cancel',
				history: [],
				ctx: CTX,
				signal: controller.signal
			})
		).rejects.toMatchObject({ name: 'AbortError' });
	});

	it('given a retriever that ignores the signal and answers after the abort, when it returns, then the hook rejects instead of handing back documents', async () => {
		const controller = new AbortController();
		const reason = new Error('late');
		const retriever: Retriever = {
			name: 'slow',
			retrieve: async () => {
				controller.abort(reason);
				return [hit('a#0', 'text')];
			}
		};

		await expect(
			createRetrieveHook(retriever)({
				query: 'cancel',
				history: [],
				ctx: CTX,
				signal: controller.signal
			})
		).rejects.toBe(reason);
	});

	it('given a signal and the built-in BM25 retriever, when it is not aborted, then ranking is unchanged, and after an abort the retriever rejects', async () => {
		const retriever = createBm25Retriever([
			{
				id: 'billing#0',
				documentId: 'billing',
				title: 'Billing',
				headings: [],
				text: 'cancel your plan in billing settings'
			}
		]);
		const hook = createRetrieveHook(retriever);
		const controller = new AbortController();

		const live = await hook({
			query: 'cancel plan',
			history: [],
			ctx: CTX,
			signal: controller.signal
		});
		controller.abort();

		expect(live.map((doc) => doc.id)).toStrictEqual(['billing#0']);
		await expect(
			hook({ query: 'cancel plan', history: [], ctx: CTX, signal: controller.signal })
		).rejects.toMatchObject({ name: 'AbortError' });
	});

	it('given a hook in the pipeline, when the request signal aborts during retrieval, then the request fails at retrieve and nothing is generated', async () => {
		let pendingStarted: () => void = () => undefined;
		const started = new Promise<void>((resolve) => {
			pendingStarted = resolve;
		});
		const seen: Array<AbortSignal | undefined> = [];
		const retriever: Retriever = {
			name: 'hang',
			retrieve: (_query, options) =>
				new Promise<RetrievalHit[]>((_, reject) => {
					seen.push(options?.signal);
					options?.signal?.addEventListener('abort', () => reject(options.signal?.reason));
					pendingStarted();
				})
		};
		const generate = vi.fn(async (input: GenerateInput) => ({ text: input.userMessage }));
		const pipeline = createChatPipeline({
			generate,
			retrieve: createRetrieveHook(retriever),
			now: () => NOW
		});
		const controller = new AbortController();

		const pending = pipeline.handle(
			{ body: { message: 'how do I cancel' }, signal: controller.signal },
			CTX
		);
		await started;
		controller.abort();
		const result = await within(pending, 'pending');

		expect(seen).toStrictEqual([controller.signal]);
		expect(!result.ok && [result.code, result.stage]).toStrictEqual([
			'CHAT_UNAVAILABLE',
			'retrieve'
		]);
		expect(generate).not.toHaveBeenCalled();
	});
});
