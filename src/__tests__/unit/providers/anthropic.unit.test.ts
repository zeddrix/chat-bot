import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_ANTHROPIC_MODEL, anthropic } from '../../../lib/providers/anthropic.js';
import { ProviderError } from '../../../lib/providers/errors.js';
import type {
	AnthropicClientLike,
	ProviderEvent,
	ProviderRequest
} from '../../../lib/providers/types.js';

const T0 = Date.UTC(2026, 11, 19, 10, 0, 0);
const REQUEST: ProviderRequest = {
	system: 'Fixed support prompt.',
	messages: [
		{ role: 'user', content: 'Can I pay by card?' },
		{ role: 'assistant', content: 'Yes.' },
		{ role: 'user', content: 'Which cards?' }
	]
};

function message(overrides: Record<string, unknown> = {}) {
	return {
		id: 'msg_1',
		type: 'message',
		role: 'assistant',
		model: 'claude-opus-5-5',
		content: [{ type: 'text', text: 'Visa and Mastercard.' }],
		stop_reason: 'end_turn',
		stop_details: null,
		usage: { input_tokens: 120, output_tokens: 9 },
		...overrides
	};
}

function fakeClient(reply: unknown | (() => unknown)) {
	const create = vi.fn<(params: Record<string, unknown>, options?: unknown) => Promise<unknown>>(
		async () => (typeof reply === 'function' ? (reply as () => unknown)() : reply)
	);
	const client: AnthropicClientLike = { beta: { messages: { create } } };
	return { client, create };
}

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(ProviderError);
		return error as ProviderError;
	}
	throw new Error('expected the provider to reject');
}

function apiError(status: number, headers?: Record<string, string> | Headers, name = 'APIError') {
	return Object.assign(new Error(`status ${status}`), { status, headers, name });
}

describe('anthropic request shape', () => {
	it('given defaults, when generating, then it calls Opus 5.5 with low effort, default fallbacks, a cached system prompt and no temperature or tools', async () => {
		const { client, create } = fakeClient(message());
		const provider = anthropic({ client, now: () => T0 });

		const result = await provider.generate(REQUEST);

		expect(DEFAULT_ANTHROPIC_MODEL).toBe('claude-opus-5-5');
		expect(provider.name).toBe('anthropic');
		expect(create).toHaveBeenCalledTimes(1);
		const [params, options] = create.mock.calls[0];
		expect(params).toStrictEqual({
			model: 'claude-opus-5-5',
			max_tokens: 1024,
			output_config: { effort: 'low' },
			betas: ['server-side-fallback-2026-07-01'],
			fallbacks: 'default',
			system: [
				{ type: 'text', text: 'Fixed support prompt.', cache_control: { type: 'ephemeral' } }
			],
			messages: REQUEST.messages
		});
		for (const banned of ['temperature', 'top_p', 'top_k', 'thinking', 'tool_choice', 'tools']) {
			expect(params, banned).not.toHaveProperty(banned);
		}
		expect(options).toStrictEqual({ timeout: 30000 });
		expect(result).toStrictEqual({
			text: 'Visa and Mastercard.',
			provider: 'anthropic',
			model: 'claude-opus-5-5',
			inputTokens: 120,
			outputTokens: 9
		});
	});

	it('given a custom model, effort, max tokens, timeout, no fallbacks, no caching and no system prompt, when generating, then the request follows them', async () => {
		const { client, create } = fakeClient(message({ model: 'claude-sonnet-5-5' }));
		const provider = anthropic({
			client,
			model: 'claude-sonnet-5-5',
			effort: 'medium',
			maxTokens: 400,
			timeoutMs: 9000,
			fallbacks: null,
			cacheSystem: false
		});
		const signal = new AbortController().signal;

		await provider.generate({ ...REQUEST, maxTokens: 200, signal });
		await provider.generate({ messages: [{ role: 'user', content: 'hi' }] });

		const [first, firstOptions] = create.mock.calls[0];
		expect(first).toStrictEqual({
			model: 'claude-sonnet-5-5',
			max_tokens: 200,
			output_config: { effort: 'medium' },
			system: [{ type: 'text', text: 'Fixed support prompt.' }],
			messages: REQUEST.messages
		});
		expect(firstOptions).toStrictEqual({ timeout: 9000, signal });
		expect(create.mock.calls[1][0]).toStrictEqual({
			model: 'claude-sonnet-5-5',
			max_tokens: 400,
			output_config: { effort: 'medium' },
			messages: [{ role: 'user', content: 'hi' }]
		});
	});

	it('given tools, when generating, then they are sent with tool_choice auto and never a forced choice', async () => {
		const { client, create } = fakeClient(message());
		const tool = {
			name: 'lookup_song',
			description: 'Find a song by number.',
			input_schema: { type: 'object', properties: {}, additionalProperties: false },
			strict: true
		};
		const provider = anthropic({
			client,
			tools: [tool],
			fallbacks: [{ model: 'claude-opus-4-8' }]
		});

		await provider.generate(REQUEST);

		const [params] = create.mock.calls[0];
		expect(params).toMatchObject({
			tools: [tool],
			tool_choice: { type: 'auto' },
			betas: ['server-side-fallback-2026-07-01'],
			fallbacks: [{ model: 'claude-opus-4-8' }]
		});
	});

	it('given bad options, when created, then it throws', () => {
		expect(() => anthropic({ model: '' })).toThrow(TypeError);
		expect(() => anthropic({ maxTokens: 0 })).toThrow(TypeError);
		expect(() => anthropic({ timeoutMs: -1 })).toThrow(TypeError);
	});
});

describe('anthropic responses', () => {
	it('given a response served by a fallback model, when generating, then only text blocks form the reply and the serving model is reported', async () => {
		const { client } = fakeClient(
			message({
				model: 'claude-opus-4-8',
				content: [
					{
						type: 'fallback',
						from: { model: 'claude-opus-5-5' },
						to: { model: 'claude-opus-4-8' }
					},
					{ type: 'thinking', thinking: '' },
					{ type: 'text', text: 'Part one. ' },
					{ type: 'text', text: 'Part two.' }
				],
				usage: { input_tokens: 50, output_tokens: 4, iterations: [{ type: 'fallback_message' }] }
			})
		);
		const events: ProviderEvent[] = [];
		const provider = anthropic({ client, onEvent: (e) => void events.push(e) });

		const result = await provider.generate(REQUEST);

		expect(result).toMatchObject({ text: 'Part one. Part two.', model: 'claude-opus-4-8' });
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			kind: 'attempt',
			provider: 'anthropic',
			model: 'claude-opus-5-5',
			outcome: 'ok',
			servedBy: 'claude-opus-4-8',
			inputTokens: 50,
			outputTokens: 4
		});
	});

	it('given a refusal, when generating, then it fails REFUSED with the category and a content-free event', async () => {
		const { client } = fakeClient(
			message({
				content: [],
				stop_reason: 'refusal',
				stop_details: { type: 'refusal', category: 'cyber', explanation: 'Which cards? declined' }
			})
		);
		const events: ProviderEvent[] = [];
		const provider = anthropic({ client, onEvent: (e) => void events.push(e) });

		const error = await rejection(provider.generate(REQUEST));

		expect(error).toMatchObject({ code: 'REFUSED', provider: 'anthropic', category: 'cyber' });
		expect(events.map((e) => [e.outcome, e.category])).toEqual([['refused', 'cyber']]);
		expect(JSON.stringify(events)).not.toContain('Which cards');
		expect(error.message).not.toContain('Which cards');
	});

	it('given an empty reply, when generating, then it fails UNAVAILABLE', async () => {
		const { client } = fakeClient(message({ content: [{ type: 'text', text: '' }] }));
		expect(await rejection(anthropic({ client }).generate(REQUEST))).toMatchObject({
			code: 'UNAVAILABLE'
		});
	});

	it('given SDK errors, when generating, then rate limits, rejected keys, bad requests, timeouts, aborts and outages map to typed codes', async () => {
		const cases: Array<[unknown, Record<string, unknown>]> = [
			[
				apiError(429, new Headers({ 'retry-after': '7' })),
				{ code: 'RATE_LIMITED', retryAfterMs: 7000, status: 429 }
			],
			[apiError(429, { 'retry-after': '2' }), { code: 'RATE_LIMITED', retryAfterMs: 2000 }],
			[apiError(401), { code: 'UNAUTHORIZED', status: 401 }],
			[apiError(400), { code: 'BAD_REQUEST', status: 400 }],
			[apiError(529), { code: 'UNAVAILABLE', status: 529 }],
			[Object.assign(new Error('t'), { name: 'APIConnectionTimeoutError' }), { code: 'TIMEOUT' }],
			[Object.assign(new Error('a'), { name: 'APIUserAbortError' }), { code: 'ABORTED' }],
			[new Error('socket hang up'), { code: 'UNAVAILABLE' }],
			['thrown string', { code: 'UNAVAILABLE' }]
		];
		for (const [thrown, expected] of cases) {
			const { client } = fakeClient(() => {
				throw thrown;
			});
			const events: ProviderEvent[] = [];
			const error = await rejection(
				anthropic({ client, onEvent: (e) => void events.push(e) }).generate(REQUEST)
			);
			expect(error, JSON.stringify(expected)).toMatchObject({ provider: 'anthropic', ...expected });
			expect(error.cause).toBe(thrown);
			expect(events).toHaveLength(1);
		}
	});
});

describe('anthropic lazy SDK loading', () => {
	it('given no client, when created, then the SDK is not loaded until the first generate and concurrent calls share one client built with the api key', async () => {
		const create = vi.fn(async () => message());
		const constructed: unknown[] = [];
		class FakeAnthropic {
			beta = { messages: { create } };
			constructor(options: unknown) {
				constructed.push(options);
			}
		}
		const loadSdk = vi.fn(async () => ({ default: FakeAnthropic }));
		const provider = anthropic({ apiKey: 'sk-ant-test', loadSdk });

		expect(loadSdk).not.toHaveBeenCalled();
		await Promise.all([provider.generate(REQUEST), provider.generate(REQUEST)]);
		await provider.generate(REQUEST);

		expect(loadSdk).toHaveBeenCalledTimes(1);
		expect(constructed).toEqual([{ apiKey: 'sk-ant-test' }]);
		expect(create).toHaveBeenCalledTimes(3);
	});

	it('given the SDK is missing or malformed, when generating, then it fails SDK_MISSING and a later call tries to load it again', async () => {
		const loadSdk = vi
			.fn<() => Promise<unknown>>()
			.mockRejectedValueOnce(new Error("Cannot find package '@anthropic-ai/sdk'"))
			.mockResolvedValueOnce({ default: 'not a constructor' })
			.mockResolvedValueOnce({
				default: class {
					beta = { messages: { create: async () => message() } };
				}
			});
		const provider = anthropic({ loadSdk });

		expect(await rejection(provider.generate(REQUEST))).toMatchObject({ code: 'SDK_MISSING' });
		expect(await rejection(provider.generate(REQUEST))).toMatchObject({ code: 'SDK_MISSING' });
		expect(await provider.generate(REQUEST)).toMatchObject({ text: 'Visa and Mastercard.' });
		expect(loadSdk).toHaveBeenCalledTimes(3);
	});
});
