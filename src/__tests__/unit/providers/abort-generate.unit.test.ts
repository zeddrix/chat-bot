import { describe, expect, it, vi } from 'vitest';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import type { ChatContext, GenerateInput } from '../../../lib/core/types.js';
import { createGroundedGenerate } from '../../../lib/grounding/generate.js';
import { anthropic } from '../../../lib/providers/anthropic.js';
import { chainProviders } from '../../../lib/providers/chain.js';
import { ProviderError } from '../../../lib/providers/errors.js';
import { generateWithProvider } from '../../../lib/providers/generate.js';
import { openAICompatible } from '../../../lib/providers/openai-compatible.js';
import type {
	AnthropicClientLike,
	ChatProvider,
	ProviderEvent,
	ProviderRequest
} from '../../../lib/providers/types.js';
import { withTools } from '../../../lib/tools/with-tools.js';
import type { ChatTool } from '../../../lib/tools/types.js';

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
const T0 = Date.UTC(2026, 11, 19, 17, 0, 0);
const WAIT = { timeout: 10_000 };
const ONE_LEFT = {
	'x-ratelimit-remaining-requests': '1',
	'x-ratelimit-reset-requests': '60s'
};

function input(overrides: Partial<GenerateInput> = {}): GenerateInput {
	return {
		messages: [{ role: 'user', content: 'Where are settings?' }],
		userMessage: 'Where are settings?',
		history: [],
		documents: [],
		ctx: CTX,
		...overrides
	};
}

function recorder(forContext = false) {
	const requests: ProviderRequest[] = [];
	const bound: ProviderRequest[] = [];
	const provider: ChatProvider = {
		name: 'fake',
		generate: vi.fn(async (request: ProviderRequest) => {
			requests.push(request);
			return { text: 'ok', provider: 'fake', model: 'm' };
		}),
		...(forContext
			? {
					forContext: () => ({
						name: 'fake',
						generate: async (request: ProviderRequest) => {
							bound.push(request);
							return { text: 'bound', provider: 'fake', model: 'm' };
						}
					})
				}
			: {})
	};
	return { provider, requests, bound };
}

function completion(text: string) {
	return {
		choices: [{ message: { role: 'assistant', content: text } }],
		usage: { prompt_tokens: 3, completion_tokens: 2 }
	};
}

function openAiFetch(script: Array<'hang' | { headers?: Record<string, string>; text: string }>) {
	const signals: Array<AbortSignal | null | undefined> = [];
	const queue = [...script];
	const fn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
		signals.push(init?.signal);
		const step = queue.shift();
		if (!step) throw new Error('script exhausted');
		if (step === 'hang') {
			return new Promise<Response>((_, reject) => {
				init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
			});
		}
		return new Response(JSON.stringify(completion(step.text)), {
			status: 200,
			headers: step.headers
		});
	});
	return { fetch: fn as unknown as typeof fetch, signals, calls: fn };
}

describe('generateWithProvider abort signal', () => {
	it('given no signal on the input, when it runs, then the provider request has no signal key and is exactly what it was before', async () => {
		const { provider, requests } = recorder();

		await generateWithProvider(provider, { system: 'S', maxTokens: 50 })(input());

		expect(requests[0]).toStrictEqual({
			messages: [{ role: 'user', content: 'Where are settings?' }],
			system: 'S',
			maxTokens: 50
		});
		expect('signal' in requests[0]).toBe(false);
	});

	it('given a signal on the input, when it runs, then the provider request carries that same signal', async () => {
		const { provider, requests } = recorder();
		const controller = new AbortController();

		await generateWithProvider(provider)(input({ signal: controller.signal }));

		expect(requests[0].signal).toBe(controller.signal);
	});

	it('given a provider that binds a context, when a signal is given, then the bound provider receives it', async () => {
		const { provider, requests, bound } = recorder(true);
		const controller = new AbortController();

		const result = await generateWithProvider(provider)(input({ signal: controller.signal }));

		expect(result.text).toBe('bound');
		expect(requests).toHaveLength(0);
		expect(bound[0].signal).toBe(controller.signal);
	});

	it('given the grounded generate, when a signal is given or absent, then the provider request has it or has no signal key', async () => {
		const { provider, requests } = recorder();
		const generate = createGroundedGenerate(provider);
		const controller = new AbortController();

		await generate(input({ signal: controller.signal }));
		await generate(input());

		expect(requests[0].signal).toBe(controller.signal);
		expect('signal' in requests[1]).toBe(false);
	});
});

describe('pipeline abort through real providers', () => {
	it('given an OpenAI-compatible call that hangs, when the request signal aborts, then the pipeline fails at generate, the fetch is cancelled, the lease is freed and nothing is retried', async () => {
		const { fetch, signals, calls } = openAiFetch([
			{ text: 'prime', headers: ONE_LEFT },
			'hang',
			{ text: 'after', headers: ONE_LEFT }
		]);
		const seen: ProviderEvent[] = [];
		const provider = openAICompatible({
			keys: ['gsk_a'],
			models: ['primary', 'fallback'],
			fetch,
			now: () => T0,
			onEvent: (event) => {
				seen.push(event);
			}
		});
		const pipeline = createChatPipeline({
			generate: generateWithProvider(provider),
			now: () => T0
		});
		const controller = new AbortController();

		await pipeline.handle({ body: { message: 'prime' } }, CTX);
		const pending = pipeline.handle({ body: { message: 'hang' }, signal: controller.signal }, CTX);
		await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(2), WAIT);
		controller.abort();
		const failure = await within(pending, 'pending');
		const after = await pipeline.handle({ body: { message: 'after' } }, CTX);

		expect(!failure.ok && [failure.code, failure.stage]).toStrictEqual([
			'CHAT_UNAVAILABLE',
			'generate'
		]);
		expect(signals[1]?.aborted).toBe(true);
		expect(calls).toHaveBeenCalledTimes(3);
		expect(after.ok && after.reply).toBe('after');
		expect(seen.filter((event) => event.outcome === 'aborted')).toHaveLength(1);
	});

	it('given an Anthropic call, when a signal is on the request, then the SDK call gets that same signal, and an abort rejection ends the request at generate', async () => {
		let release: (error: Error) => void = () => undefined;
		const create = vi.fn(
			(_params: Record<string, unknown>, options?: { signal?: AbortSignal }) =>
				new Promise<unknown>((_, reject) => {
					release = reject;
					options?.signal?.addEventListener('abort', () =>
						reject(Object.assign(new Error('aborted'), { name: 'APIUserAbortError' }))
					);
				})
		);
		const client: AnthropicClientLike = { beta: { messages: { create } } };
		const pipeline = createChatPipeline({
			generate: generateWithProvider(anthropic({ client, now: () => T0 })),
			now: () => T0
		});
		const controller = new AbortController();

		const pending = pipeline.handle({ body: { message: 'hello' }, signal: controller.signal }, CTX);
		await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1), WAIT);
		const options = create.mock.calls[0][1];
		controller.abort();
		const failure = await within(pending, 'pending');
		release(new Error('unused'));

		expect(options?.signal).toBe(controller.signal);
		expect(!failure.ok && [failure.code, failure.stage]).toStrictEqual([
			'CHAT_UNAVAILABLE',
			'generate'
		]);
	});

	it('given a chain whose first member is aborted mid call, when the signal aborts, then the second member is never tried', async () => {
		const second = vi.fn(async () => ({ text: 'two', provider: 'b', model: 'm' }));
		const first: ChatProvider = {
			name: 'a',
			generate: (request) =>
				new Promise((_, reject) => {
					request.signal?.addEventListener('abort', () =>
						reject(new ProviderError('ABORTED', 'a'))
					);
				})
		};
		const chain = chainProviders([first, { name: 'b', generate: second }]);
		const pipeline = createChatPipeline({ generate: generateWithProvider(chain), now: () => T0 });
		const controller = new AbortController();

		const pending = pipeline.handle({ body: { message: 'hello' }, signal: controller.signal }, CTX);
		await new Promise((resolve) => setTimeout(resolve, 20));
		controller.abort();
		const failure = await within(pending, 'pending');

		expect(!failure.ok && failure.stage).toBe('generate');
		expect(second).not.toHaveBeenCalled();
	});

	it('given a tool loop that is waiting on a tool, when the signal aborts, then the request fails at generate, the tool sees its signal abort and the model is not called again', async () => {
		let toolSignal: AbortSignal | undefined;
		let toolStarted: () => void = () => undefined;
		const started = new Promise<void>((resolve) => {
			toolStarted = resolve;
		});
		const tool: ChatTool = {
			name: 'find_song',
			description: 'Find a song.',
			readOnly: true,
			inputSchema: {
				type: 'object',
				properties: { query: { type: 'string' } },
				required: ['query']
			},
			execute: (_args, context) =>
				new Promise(() => {
					toolSignal = context.signal;
					toolStarted();
				})
		};
		const model = vi.fn(async () => ({
			text: '',
			provider: 'fake',
			model: 'm',
			toolCalls: [{ id: 'c1', name: 'find_song', arguments: '{"query":"seven"}' }]
		}));
		const provider = withTools({ name: 'fake', generate: model }, [tool]);
		const pipeline = createChatPipeline({
			generate: generateWithProvider(provider),
			now: () => T0
		});
		const controller = new AbortController();

		const pending = pipeline.handle(
			{ body: { message: 'song seven' }, signal: controller.signal },
			CTX
		);
		await started;
		controller.abort();
		const failure = await within(pending, 'pending');
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(!failure.ok && [failure.code, failure.stage]).toStrictEqual([
			'CHAT_UNAVAILABLE',
			'generate'
		]);
		expect(toolSignal?.aborted).toBe(true);
		expect(model).toHaveBeenCalledTimes(1);
	});
});
