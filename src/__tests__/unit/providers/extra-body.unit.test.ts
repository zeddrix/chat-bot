import { describe, expect, it, vi } from 'vitest';
import { ProviderError } from '../../../lib/providers/errors.js';
import { openAICompatible } from '../../../lib/providers/openai-compatible.js';
import type {
	OpenAICompatibleOptions,
	ProviderEvent,
	ProviderRequest
} from '../../../lib/providers/types.js';

const PRIMARY = 'qwen3.8-27b-nvfp4';
const FALLBACK = 'llama-3.1-8b-instant';
const SENTINEL = 'EXTRA-BODY-SENTINEL-4417';
const THINKING_OFF = { chat_template_kwargs: { enable_thinking: false } };
const REQUEST: ProviderRequest = {
	system: 'You answer support questions.',
	messages: [{ role: 'user', content: 'Where are settings?' }]
};

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

function completion(text: string) {
	return { choices: [{ message: { role: 'assistant', content: text } }] };
}

function fakeFetch(script: (index: number) => Reply | 'network') {
	const bodies: Array<Record<string, unknown>> = [];
	const fn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
		bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
		const reply = script(bodies.length - 1);
		if (reply === 'network') throw new TypeError('fetch failed');
		return new Response(JSON.stringify(reply.body ?? null), {
			status: reply.status,
			headers: reply.headers
		});
	});
	return { fetch: fn as unknown as typeof fetch, bodies };
}

function provider(options: Partial<OpenAICompatibleOptions>) {
	return openAICompatible({
		name: 'zorin',
		baseUrl: 'https://llm.example.test/v1',
		models: [PRIMARY],
		...options
	});
}

describe('extraBody', () => {
	it('given extraBody, when generating, then its keys are merged into the request body and the provider keys are unchanged', async () => {
		const { fetch, bodies } = fakeFetch(() => ({ status: 200, body: completion('ok') }));
		const local = provider({ extraBody: THINKING_OFF, temperature: 0.4, maxTokens: 90, fetch });

		expect(await local.generate(REQUEST)).toMatchObject({ text: 'ok' });

		expect(bodies[0]).toStrictEqual({
			chat_template_kwargs: { enable_thinking: false },
			model: PRIMARY,
			messages: [{ role: 'system', content: REQUEST.system }, ...REQUEST.messages],
			temperature: 0.4,
			max_tokens: 90,
			stream: false
		});
	});

	it('given no extraBody or an empty one, when generating, then the body holds only the provider keys', async () => {
		for (const extraBody of [undefined, {}]) {
			const { fetch, bodies } = fakeFetch(() => ({ status: 200, body: completion('ok') }));
			await provider({ extraBody, fetch }).generate(REQUEST);
			expect(Object.keys(bodies[0]).sort()).toEqual([
				'max_tokens',
				'messages',
				'model',
				'stream',
				'temperature'
			]);
		}
	});

	it('given extraBody holds a key the provider always sets, when created, then it throws so it can never override model, messages, stream, temperature or max_tokens', () => {
		for (const key of ['model', 'messages', 'stream', 'temperature', 'max_tokens']) {
			expect(() => provider({ extraBody: { [key]: 'x' } }), key).toThrow(TypeError);
		}
		expect(() => provider({ extraBody: { tools: [], top_p: 0.9 } })).not.toThrow();
	});

	it('given extraBody that is not a plain JSON object, when created, then it throws', () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		const bad: unknown[] = [
			[],
			null,
			'text',
			42,
			new Date(),
			new Map(),
			{ run: () => 1 },
			{ nested: { deep: [() => 1] } },
			{ missing: undefined },
			{ count: Number.NaN },
			{ count: Number.POSITIVE_INFINITY },
			{ big: 10n },
			{ symbol: Symbol('x') },
			{ when: new Date() },
			cyclic
		];
		for (const extraBody of bad) {
			expect(
				() => provider({ extraBody: extraBody as Record<string, unknown> }),
				String(extraBody)
			).toThrow(TypeError);
		}
		expect(() =>
			provider({ extraBody: { a: [1, 'two', true, null, { b: 1.5 }], c: { d: [] } } })
		).not.toThrow();
	});

	it('given extraBody with an own __proto__ key, a nested one or an accessor property, when created, then it throws', () => {
		const withAccessor = {};
		Object.defineProperty(withAccessor, 'dynamic', { get: () => 1, enumerable: true });
		const nestedAccessor = { inner: withAccessor };
		const bad: unknown[] = [
			JSON.parse('{"__proto__": {"polluted": true}}'),
			JSON.parse('{"ok": {"__proto__": {"polluted": true}}}'),
			withAccessor,
			nestedAccessor
		];
		for (const extraBody of bad) {
			expect(() => provider({ extraBody: extraBody as Record<string, unknown> })).toThrow(
				TypeError
			);
		}
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	it('given extraBody keys the provider does not set, when created, then tools, n and stream_options are allowed as app policy and reach the request', async () => {
		const { fetch, bodies } = fakeFetch(() => ({ status: 200, body: completion('ok') }));
		const extra = { tools: [], n: 1, stream_options: { include_usage: true } };

		await provider({ extraBody: extra, fetch }).generate(REQUEST);

		expect(bodies[0]).toMatchObject(extra);
		expect(bodies[0].stream).toBe(false);
	});

	it('given several keys and models, when attempts retry, then every attempt carries the identical extraBody', async () => {
		const { fetch, bodies } = fakeFetch((index) =>
			index === 0
				? { status: 429, headers: { 'retry-after': '30' } }
				: index === 1
					? { status: 500 }
					: { status: 200, body: completion('ok') }
		);
		const local = provider({
			keys: ['gsk_a', 'gsk_b'],
			models: [PRIMARY, FALLBACK],
			extraBody: THINKING_OFF,
			fetch
		});

		expect(await local.generate(REQUEST)).toMatchObject({ text: 'ok', model: FALLBACK });

		expect(bodies.length).toBeGreaterThanOrEqual(3);
		for (const body of bodies) {
			expect(body.chat_template_kwargs).toStrictEqual({ enable_thinking: false });
		}
	});

	it('given the caller mutates the object after creation, when generating, then the request still carries the original values', async () => {
		const { fetch, bodies } = fakeFetch(() => ({ status: 200, body: completion('ok') }));
		const extra = { chat_template_kwargs: { enable_thinking: false } };
		const local = provider({ extraBody: extra, fetch });
		extra.chat_template_kwargs.enable_thinking = true;
		(extra as Record<string, unknown>).injected = 'late';

		await local.generate(REQUEST);

		expect(bodies[0].chat_template_kwargs).toStrictEqual({ enable_thinking: false });
		expect(bodies[0]).not.toHaveProperty('injected');
	});

	it('given extraBody values, when events are emitted and every attempt fails, then neither events nor errors contain them', async () => {
		const events: ProviderEvent[] = [];
		const { fetch } = fakeFetch((index) => (index === 0 ? 'network' : { status: 500 }));
		const local = provider({
			models: [PRIMARY, FALLBACK],
			extraBody: { note: SENTINEL, chat_template_kwargs: { enable_thinking: false } },
			fetch,
			onEvent: (event) => void events.push(event)
		});

		let error: unknown;
		try {
			await local.generate(REQUEST);
		} catch (caught) {
			error = caught;
		}

		expect(error).toBeInstanceOf(ProviderError);
		const failure = error as ProviderError;
		const serialized = JSON.stringify([events, failure.message, failure.code, failure.status]);
		expect(events.length).toBeGreaterThan(0);
		expect(serialized).not.toContain(SENTINEL);
		expect(serialized).not.toContain('enable_thinking');
		expect(JSON.stringify(Object.keys(events[0]))).not.toContain('body');
	});
});
