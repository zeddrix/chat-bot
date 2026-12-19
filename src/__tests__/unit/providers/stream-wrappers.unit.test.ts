import { describe, expect, it, vi } from 'vitest';
import type { GenerateInput } from '../../../lib/core/types.js';
import * as server from '../../../lib/server.js';
import type {
	ProviderStreamEvent as ServerStreamEvent,
	SseLimitCode,
	SseMessage,
	SseParser,
	SseParserOptions
} from '../../../lib/server.js';
import { chainProviders } from '../../../lib/providers/chain.js';
import { ProviderError } from '../../../lib/providers/errors.js';
import {
	generateWithProvider,
	generateWithProviderStream
} from '../../../lib/providers/generate.js';
import { withHealthCheck } from '../../../lib/providers/health.js';
import * as providers from '../../../lib/providers/index.js';
import { openAICompatible } from '../../../lib/providers/openai-compatible.js';
import type {
	ChatProvider,
	ProviderErrorCode,
	ProviderEvent,
	ProviderHealth,
	ProviderHealthVerdict,
	ProviderRequest,
	ProviderResult,
	ProviderStreamEvent
} from '../../../lib/providers/types.js';
import {
	DONE,
	collect,
	delta,
	fakeFetch,
	finishChunk,
	streamResponse,
	text
} from './stream-harness.js';

vi.setConfig({ testTimeout: 60_000 });

const REQUEST: ProviderRequest = { messages: [{ role: 'user', content: 'Where are settings?' }] };
const CTX = { userId: 'user-1', clientId: '192.0.2.1' };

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

function result(overrides: Partial<ProviderResult> = {}): ProviderResult {
	return { text: 'plain answer', provider: 'fake', model: 'm1', ...overrides };
}

function plain(
	name: string,
	reply: ProviderResult | Error = result({ provider: name })
): ChatProvider {
	return {
		name,
		generate: vi.fn(async () => {
			if (reply instanceof Error) throw reply;
			return reply;
		})
	};
}

function streaming(
	name: string,
	script: ReadonlyArray<ProviderStreamEvent | Error>,
	closed: { value: boolean } = { value: false }
): ChatProvider & { stream: ReturnType<typeof vi.fn>; requests: ProviderRequest[] } {
	const requests: ProviderRequest[] = [];
	const stream = vi.fn((request: ProviderRequest) => {
		requests.push(request);
		return (async function* () {
			try {
				for (const item of script) {
					if (item instanceof Error) throw item;
					yield item;
				}
			} finally {
				closed.value = true;
			}
		})();
	});
	return {
		name,
		generate: vi.fn(async () => result({ provider: name })),
		stream,
		requests
	};
}

function done(provider: string): ProviderStreamEvent {
	return { type: 'done', provider, model: 'm1' };
}

function failure(code: ProviderErrorCode, provider = 'x'): ProviderError {
	return new ProviderError(code, provider);
}

describe('generateWithProviderStream', () => {
	it('given a provider without stream, when iterated, then it falls back to one delta, usage and done from generate', async () => {
		const provider = plain(
			'fake',
			result({ text: 'Hello', inputTokens: 5, outputTokens: 2, keyIndex: 1 })
		);
		const events = await collect(generateWithProviderStream(provider)(input()));

		expect(events.events).toEqual([
			{ type: 'delta', text: 'Hello' },
			{ type: 'usage', inputTokens: 5, outputTokens: 2 },
			{ type: 'done', provider: 'fake', model: 'm1', keyIndex: 1 }
		]);
		expect(provider.generate).toHaveBeenCalledTimes(1);
	});

	it('given a fallback result with tool calls and one token count, when iterated, then tool_calls come before usage and absent fields stay absent', async () => {
		const provider = plain(
			'fake',
			result({
				text: '',
				toolCalls: [{ id: 'a', name: 'lookup', arguments: '{}' }],
				outputTokens: 4
			})
		);
		const { events } = await collect(generateWithProviderStream(provider)(input()));
		expect(events).toEqual([
			{ type: 'tool_calls', calls: [{ id: 'a', name: 'lookup', arguments: '{}' }] },
			{ type: 'usage', outputTokens: 4 },
			{ type: 'done', provider: 'fake', model: 'm1' }
		]);
		expect('inputTokens' in events[1]).toBe(false);
	});

	it('given a provider with stream, when iterated, then the stream is used and generate is not called', async () => {
		const provider = streaming('fake', [{ type: 'delta', text: 'a' }, done('fake')]);
		const { events } = await collect(generateWithProviderStream(provider)(input()));
		expect(events).toEqual([{ type: 'delta', text: 'a' }, done('fake')]);
		expect(provider.stream).toHaveBeenCalledTimes(1);
		expect(provider.generate).not.toHaveBeenCalled();
	});

	it('given system, maxTokens and a signal, when iterated, then the provider request is the same one generateWithProvider builds', async () => {
		const controller = new AbortController();
		const system = vi.fn(async () => 'Sys from fn');
		const options = { system, maxTokens: 77 };
		const generated = streaming('fake', [done('fake')]);
		const plainProvider = plain('fake');
		await generateWithProvider(plainProvider, options)(input({ signal: controller.signal }));
		await collect(
			generateWithProviderStream(generated, options)(input({ signal: controller.signal }))
		);

		const expected = (plainProvider.generate as ReturnType<typeof vi.fn>).mock.calls[0][0];
		expect(generated.requests[0]).toEqual(expected);
		expect(generated.requests[0].signal).toBe(controller.signal);
	});

	it('given no signal and no options, when iterated, then the request has only messages', async () => {
		const provider = streaming('fake', [done('fake')]);
		await collect(generateWithProviderStream(provider)(input()));
		expect(Object.keys(provider.requests[0])).toEqual(['messages']);
	});

	it('given a provider with forContext, when iterated, then the bound provider streams with the pipeline context', async () => {
		const bound = streaming('bound', [{ type: 'delta', text: 'ctx' }, done('bound')]);
		const forContext = vi.fn(() => bound);
		const provider: ChatProvider = { ...streaming('base', [done('base')]), forContext };
		const { events } = await collect(generateWithProviderStream(provider)(input()));
		expect(forContext).toHaveBeenCalledWith(CTX);
		expect(text(events)).toBe('ctx');
	});

	it('given the returned function, when it is called, then nothing runs until the first event is requested', async () => {
		const provider = streaming('fake', [done('fake')]);
		const iterable = generateWithProviderStream(provider)(input());
		await Promise.resolve();
		expect(provider.stream).not.toHaveBeenCalled();
		await collect(iterable);
		expect(provider.stream).toHaveBeenCalledTimes(1);
	});

	it('given a failing generate in the fallback, when iterated, then the ProviderError is thrown before any event', async () => {
		const provider = plain('fake', failure('UNAVAILABLE', 'fake'));
		const outcome = await collect(generateWithProviderStream(provider)(input()));
		expect(outcome.events).toEqual([]);
		expect(outcome.error?.code).toBe('UNAVAILABLE');
	});

	it('given a consumer that stops early, when it leaves the loop, then the provider stream is closed', async () => {
		const closed = { value: false };
		const provider = streaming(
			'fake',
			[{ type: 'delta', text: 'a' }, { type: 'delta', text: 'b' }, done('fake')],
			closed
		);
		for await (const item of generateWithProviderStream(provider)(input())) {
			expect(item).toEqual({ type: 'delta', text: 'a' });
			break;
		}
		expect(closed.value).toBe(true);
	});

	it('given generateWithProvider, when called as before, then it still returns text, tokens and requests only', async () => {
		const provider = plain(
			'fake',
			result({ inputTokens: 1, outputTokens: 2, requests: 3, keyIndex: 4 })
		);
		await expect(generateWithProvider(provider)(input())).resolves.toEqual({
			text: 'plain answer',
			inputTokens: 1,
			outputTokens: 2,
			requests: 3
		});
	});
});

describe('chainProviders stream', () => {
	it('given the first member fails before any event, when streamed, then the next member answers and only its events are seen', async () => {
		const first = streaming('a', [failure('UNAVAILABLE', 'a')]);
		const second = streaming('b', [{ type: 'delta', text: 'from b' }, done('b')]);
		const chain = chainProviders([first, second]);
		const { events, error } = await collect(chain.stream!(REQUEST));
		expect(error).toBeUndefined();
		expect(events).toEqual([{ type: 'delta', text: 'from b' }, done('b')]);
	});

	it('given the first member fails after yielding an event, when streamed, then the error is thrown and the next member is never started', async () => {
		const first = streaming('a', [{ type: 'delta', text: 'half' }, failure('UNAVAILABLE', 'a')]);
		const second = streaming('b', [done('b')]);
		const { events, error } = await collect(chainProviders([first, second]).stream!(REQUEST));
		expect(events).toEqual([{ type: 'delta', text: 'half' }]);
		expect(error?.code).toBe('UNAVAILABLE');
		expect(second.stream).not.toHaveBeenCalled();
	});

	it('given each error code before any event, when streamed, then BAD_REQUEST, REFUSED and ABORTED stop and the others fall through', async () => {
		const codes: ProviderErrorCode[] = [
			'RATE_LIMITED',
			'TIMEOUT',
			'UNAVAILABLE',
			'BAD_REQUEST',
			'UNAUTHORIZED',
			'REFUSED',
			'ABORTED',
			'SDK_MISSING',
			'SKIPPED'
		];
		for (const code of codes) {
			const first = streaming('a', [failure(code, 'a')]);
			const second = streaming('b', [done('b')]);
			const { events, error } = await collect(chainProviders([first, second]).stream!(REQUEST));
			const stops = code === 'BAD_REQUEST' || code === 'REFUSED' || code === 'ABORTED';
			expect(second.stream.mock.calls.length, code).toBe(stops ? 0 : 1);
			if (stops) expect(error?.code).toBe(code);
			else expect(events).toEqual([done('b')]);
		}
	});

	it('given members with and without stream, when streamed, then the one without falls back to a single delta and done', async () => {
		const chain = chainProviders([
			streaming('a', [failure('UNAVAILABLE', 'a')]),
			plain('b', result({ text: 'via generate', provider: 'b' }))
		]);
		const { events } = await collect(chain.stream!(REQUEST));
		expect(events).toEqual([
			{ type: 'delta', text: 'via generate' },
			{ type: 'done', provider: 'b', model: 'm1' }
		]);
	});

	it('given every member fails, when streamed, then the last real error is thrown and a skip never hides it', async () => {
		const chain = chainProviders([
			streaming('a', [failure('RATE_LIMITED', 'a')]),
			streaming('b', [failure('SKIPPED', 'b')])
		]);
		const { error } = await collect(chain.stream!(REQUEST));
		expect(error?.code).toBe('RATE_LIMITED');
		expect(error?.provider).toBe('a');

		const onlySkips = chainProviders([streaming('a', [failure('SKIPPED', 'a')])], { name: 'mine' });
		expect((await collect(onlySkips.stream!(REQUEST))).error?.code).toBe('SKIPPED');
	});

	it('given a member that throws a plain Error before any event, when it is the last, then the chain reports UNAVAILABLE with the cause', async () => {
		const boom = new Error('boom');
		const chain = chainProviders([streaming('a', [boom])], { name: 'mine' });
		const { error } = await collect(chain.stream!(REQUEST));
		expect(error?.code).toBe('UNAVAILABLE');
		expect(error?.provider).toBe('mine');
		expect(error?.cause).toBe(boom);
	});

	it('given a signal that aborts between members, when the next would start, then the chain throws ABORTED without starting it', async () => {
		const controller = new AbortController();
		const first: ChatProvider = {
			name: 'a',
			generate: vi.fn(),
			stream: async function* () {
				controller.abort();
				yield* [];
				throw failure('UNAVAILABLE', 'a');
			}
		};
		const second = streaming('b', [done('b')]);
		const { error } = await collect(
			chainProviders([first, second], { name: 'mine' }).stream!({
				...REQUEST,
				signal: controller.signal
			})
		);
		expect(error?.code).toBe('ABORTED');
		expect(second.stream).not.toHaveBeenCalled();
	});

	it('given a consumer that stops early, when it leaves the loop, then the active member is closed and no other member starts', async () => {
		const closed = { value: false };
		const first = streaming(
			'a',
			[
				{ type: 'delta', text: 'a' },
				{ type: 'delta', text: 'b' }
			],
			closed
		);
		const second = streaming('b', [done('b')]);
		for await (const item of chainProviders([first, second]).stream!(REQUEST)) {
			expect(item).toEqual({ type: 'delta', text: 'a' });
			break;
		}
		expect(closed.value).toBe(true);
		expect(second.stream).not.toHaveBeenCalled();
	});

	it('given a chain, when generate is used, then it behaves as before and the chain exposes both functions', async () => {
		const chain = chainProviders([plain('a', failure('UNAVAILABLE', 'a')), plain('b')]);
		await expect(chain.generate(REQUEST)).resolves.toMatchObject({ provider: 'b' });
		expect(typeof chain.stream).toBe('function');
	});

	it('given two real OpenAI compatible members, when the first answers 500 and the second streams, then the chain delivers the second stream', async () => {
		const bad = fakeFetch(() => new Response('{}', { status: 500 }));
		const good = fakeFetch(() => streamResponse([delta('ok'), finishChunk(), DONE]));
		const chain = chainProviders([
			openAICompatible({ name: 'one', fetch: bad.fetch }),
			openAICompatible({ name: 'two', fetch: good.fetch })
		]);
		const { events } = await collect(chain.stream!(REQUEST));
		expect(text(events)).toBe('ok');
		expect(events.at(-1)).toMatchObject({ type: 'done', provider: 'two' });
	});

	it('given a real member that breaks after the first delta, when streamed in a chain, then the second member is never called', async () => {
		const broken = fakeFetch(() => streamResponse([delta('half')], { end: 'error' }));
		const other = fakeFetch(() => streamResponse([delta('ok'), finishChunk(), DONE]));
		const chain = chainProviders([
			openAICompatible({ name: 'one', fetch: broken.fetch }),
			openAICompatible({ name: 'two', fetch: other.fetch })
		]);
		const { events, error } = await collect(chain.stream!(REQUEST));
		expect(text(events)).toBe('half');
		expect(error?.code).toBe('UNAVAILABLE');
		expect(other.calls).toHaveLength(0);
	});
});

describe('withHealthCheck stream', () => {
	function health(verdict: ProviderHealthVerdict) {
		const check = vi.fn<ProviderHealth['check']>(async () => verdict);
		const source: ProviderHealth = { check };
		return { source, check };
	}

	it('given a healthy provider, when streamed, then the events pass through and the check runs once', async () => {
		const provider = streaming('box', [{ type: 'delta', text: 'a' }, done('box')]);
		const { source, check } = health({ ok: true, cached: false });
		const wrapped = withHealthCheck(provider, source);
		const { events } = await collect(wrapped.stream!(REQUEST));
		expect(events).toEqual([{ type: 'delta', text: 'a' }, done('box')]);
		expect(check).toHaveBeenCalledTimes(1);
		expect(wrapped.name).toBe('box');
	});

	it('given a busy provider, when streamed, then it throws SKIPPED before any event, reports the same skipped event as generate and never calls the provider', async () => {
		const events: ProviderEvent[] = [];
		const provider = streaming('box', [done('box')]);
		const verdict: ProviderHealthVerdict = {
			ok: false,
			reason: 'busy',
			running: 3,
			waiting: 2,
			cached: true
		};
		const wrapped = withHealthCheck(provider, health(verdict).source, {
			onEvent: (item) => void events.push(item),
			now: () => 1
		});

		const streamed = await collect(wrapped.stream!(REQUEST));
		expect(streamed.events).toEqual([]);
		expect(streamed.error?.code).toBe('SKIPPED');
		expect(streamed.error?.category).toBe('busy');
		await expect(wrapped.generate(REQUEST)).rejects.toMatchObject({ code: 'SKIPPED' });
		expect(events).toHaveLength(2);
		expect(events[0]).toEqual(events[1]);
		expect(events[0]).toMatchObject({
			kind: 'skipped',
			reason: 'busy',
			running: 3,
			waiting: 2,
			cached: true
		});
		expect(provider.stream).not.toHaveBeenCalled();
		expect(provider.generate).not.toHaveBeenCalled();
	});

	it('given an unreachable verdict without a reason, when streamed, then the category is unreachable', async () => {
		const wrapped = withHealthCheck(plain('box'), health({ ok: false, cached: false }).source);
		const { error } = await collect(wrapped.stream!(REQUEST));
		expect(error?.category).toBe('unreachable');
	});

	it('given an already aborted signal, when streamed, then it throws ABORTED before the health check', async () => {
		const controller = new AbortController();
		controller.abort();
		const { source, check } = health({ ok: true, cached: false });
		const { error } = await collect(
			withHealthCheck(plain('box'), source).stream!({ ...REQUEST, signal: controller.signal })
		);
		expect(error?.code).toBe('ABORTED');
		expect(check).not.toHaveBeenCalled();
	});

	it('given a provider without stream, when streamed through the wrapper, then it falls back through generate and the check ran once', async () => {
		const provider = plain('box', result({ text: 'hi', provider: 'box' }));
		const { source, check } = health({ ok: true, cached: false });
		const { events } = await collect(withHealthCheck(provider, source).stream!(REQUEST));
		expect(events).toEqual([
			{ type: 'delta', text: 'hi' },
			{ type: 'done', provider: 'box', model: 'm1' }
		]);
		expect(check).toHaveBeenCalledTimes(1);
		expect(provider.generate).toHaveBeenCalledTimes(1);
	});

	it('given a busy local provider first in a chain, when streamed, then the chain continues with the next member without a visible error', async () => {
		const box = withHealthCheck(
			streaming('box', [done('box')]),
			health({ ok: false, reason: 'busy', cached: false }).source
		);
		const cloud = streaming('cloud', [{ type: 'delta', text: 'cloud' }, done('cloud')]);
		const { events, error } = await collect(chainProviders([box, cloud]).stream!(REQUEST));
		expect(error).toBeUndefined();
		expect(text(events)).toBe('cloud');
	});

	it('given generate on a wrapped provider, when called, then it still works as before', async () => {
		const provider = plain('box');
		const wrapped = withHealthCheck(provider, health({ ok: true, cached: false }).source);
		await expect(wrapped.generate(REQUEST)).resolves.toMatchObject({ text: 'plain answer' });
	});
});

describe('public exports and event shapes', () => {
	it('given the type exports of both entries, when used, then the stream event and SSE types resolve from providers and from server', () => {
		const fromProviders: ProviderStreamEvent = { type: 'delta', text: 'a' };
		const fromServer: ServerStreamEvent = fromProviders;
		const code: SseLimitCode = 'STREAM_TOO_LARGE';
		const options: SseParserOptions = { maxLineChars: 10, maxStreamBytes: 20 };
		const parser: SseParser = providers.createSseParser(options);
		const messages: SseMessage[] = parser.push(new TextEncoder().encode('data: x\n\n'));
		expect(fromServer.type).toBe('delta');
		expect(code).toBe('STREAM_TOO_LARGE');
		expect(messages).toEqual([{ data: 'x' }]);
		expect(new providers.SseLimitError(code).code).toBe(code);
	});

	it('given the providers entry and the server entry, when inspected, then both expose the same streaming exports', () => {
		for (const name of [
			'generateWithProviderStream',
			'createSseParser',
			'parseSse',
			'SseLimitError'
		]) {
			expect(typeof (providers as Record<string, unknown>)[name], name).toBe('function');
			expect((server as Record<string, unknown>)[name], name).toBe(
				(providers as Record<string, unknown>)[name]
			);
		}
	});

	it('given the four stream event kinds, when a consumer switches over them, then each is handled and the compiler proves it is exhaustive', () => {
		function label(item: ProviderStreamEvent): string {
			switch (item.type) {
				case 'delta':
					return `delta:${item.text}`;
				case 'tool_calls':
					return `tools:${item.calls.length}`;
				case 'usage':
					return `usage:${item.inputTokens ?? '-'}/${item.outputTokens ?? '-'}`;
				case 'done':
					return `done:${item.provider}/${item.model}/${item.keyIndex ?? '-'}`;
			}
		}
		const sample: ProviderStreamEvent[] = [
			{ type: 'delta', text: 'a' },
			{ type: 'tool_calls', calls: [{ id: 'x', name: 'n', arguments: '{}' }] },
			{ type: 'usage', inputTokens: 1 },
			{ type: 'done', provider: 'p', model: 'm', keyIndex: 2 }
		];
		expect(sample.map(label)).toEqual(['delta:a', 'tools:1', 'usage:1/-', 'done:p/m/2']);
	});
});
