import { describe, expect, it, vi } from 'vitest';
import {
	StageError,
	abortReason,
	capCodePoints,
	checkGenerated,
	codePointLength,
	createRun,
	createRunSettings,
	handleRequest,
	isPlainObject,
	malformed,
	modelRequests,
	raceAbort,
	readSignal,
	type PreparedRequest,
	type Run,
	type RunSettings
} from '../../../lib/core/run.js';
import { DEFAULT_MAX_MESSAGE_CHARS } from '../../../lib/core/pipeline.js';
import { streamRequest } from '../../../lib/core/stream.js';
import type {
	ChatPipelineConfig,
	ChatStreamDeltaEvent,
	ChatStreamDoneEvent,
	ChatStreamMetaEvent,
	ChatStreamSourcesEvent,
	ChatStreamToolEvent,
	GenerateInput,
	GenerateToolEvent
} from '../../../lib/core/types.js';
import {
	CTX,
	NOW,
	SECRET,
	collect,
	deferred,
	doneEvent,
	eventsOf,
	flush,
	textDelta,
	typesOf,
	type Deferred
} from './stream-harness.js';

function settingsFor(overrides: Partial<ChatPipelineConfig> = {}): RunSettings {
	return createRunSettings(
		{ generate: async () => ({ text: 'unused' }), now: () => NOW, ...overrides },
		1000
	);
}

async function prepared(run: Run): Promise<PreparedRequest> {
	const gate = await run.gates();
	if (!gate.ok) throw new Error(`expected the gates to pass, got ${gate.code}`);
	return gate;
}

describe('pipeline run helpers', () => {
	it.each([
		[1, 1],
		[2, 2],
		[100, 100],
		[0, 1],
		[101, 1],
		[-1, 1],
		[2.5, 1],
		[Number.NaN, 1],
		['3', 1],
		[undefined, 1],
		[null, 1]
	])(
		'given a model request count of %s, when it is read, then the charge is %s',
		(value, expected) => {
			expect(modelRequests(value)).toBe(expected);
		}
	);

	it('given code point lengths and caps, when text contains emoji, then they count as one and caps never split a pair', () => {
		const text = `a\u{1F600}b\u{1F600}c`;

		expect(codePointLength(text)).toBe(5);
		expect(codePointLength('')).toBe(0);
		expect(capCodePoints(text, 3)).toBe('a\u{1F600}b');
		expect(capCodePoints(text, 10)).toBe(text);
		expect(capCodePoints(text, 0)).toBe('');
	});

	it('given assorted values, when checked as plain objects, then only non array objects pass', () => {
		expect(isPlainObject({})).toBe(true);
		expect(isPlainObject({ a: 1 })).toBe(true);
		for (const value of [null, undefined, [], 'x', 5, () => 1]) {
			expect(isPlainObject(value)).toBe(false);
		}
	});

	it('given a real signal, a signal like object and other values, when read as a signal, then only signal shaped values are kept', () => {
		const real = new AbortController().signal;
		const like = {
			aborted: false,
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		};

		expect(readSignal(real)).toBe(real);
		expect(readSignal(like)).toBe(like);
		for (const value of [
			undefined,
			null,
			5,
			'x',
			{},
			{ aborted: true },
			{ aborted: 'no', addEventListener() {}, removeEventListener() {} }
		]) {
			expect(readSignal(value)).toBeUndefined();
		}
	});

	it('given a signal with and without a reason, when the abort reason is read, then it is the reason or an AbortError', () => {
		const reason = new Error('why');
		const controller = new AbortController();
		controller.abort(reason);
		const silent = { aborted: true, reason: undefined } as unknown as AbortSignal;

		expect(abortReason(controller.signal)).toBe(reason);
		expect(abortReason(silent)).toMatchObject({ name: 'AbortError' });
	});

	it('given work and a signal, when the signal aborts first, then the race rejects with the reason, the listener is gone and a late settle is consumed', async () => {
		const controller = new AbortController();
		const work = deferred<string>();
		const raced = raceAbort(work.promise, controller.signal);
		const reason = new Error('stop');

		controller.abort(reason);
		work.reject(new Error('late failure'));

		await expect(raced).rejects.toBe(reason);
		await flush(10);
	});

	it('given work that finishes first, when it resolves or rejects, then the race follows it and removes its listener', async () => {
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, 'removeEventListener');

		await expect(raceAbort(Promise.resolve('fine'), controller.signal)).resolves.toBe('fine');
		await expect(raceAbort(Promise.reject(new Error('bad')), controller.signal)).rejects.toThrow(
			'bad'
		);

		expect(remove).toHaveBeenCalledTimes(2);
	});

	it('given an already aborted signal, when work is raced, then it rejects at once', async () => {
		const controller = new AbortController();
		controller.abort(new Error('early'));

		await expect(raceAbort('value', controller.signal)).rejects.toThrow('early');
	});

	it('given a hook name, when malformed is called, then it throws a content free error naming the hook', () => {
		expect(() => malformed('generate')).toThrow('generate returned a malformed result');
	});

	it.each([
		[{ text: 'ok' }, true],
		[{ text: '', inputTokens: 1, outputTokens: 2, requests: 3 }, true],
		[{ text: 5 }, false],
		[{ text: 'x', inputTokens: 'many' }, false],
		[{ text: 'x', outputTokens: Number.NaN }, false],
		['text', false],
		[null, false],
		[[], false]
	])('given the generate result %j, when checked, then it is accepted: %s', (value, accepted) => {
		if (accepted) expect(checkGenerated(value)).toBe(value);
		else expect(() => checkGenerated(value)).toThrow();
	});

	it('given a stage error, when it is created, then it names the stage and keeps the cause', () => {
		const cause = new Error('hook');
		const error = new StageError('retrieve', cause);

		expect(error).toBeInstanceOf(Error);
		expect(error.stage).toBe('retrieve');
		expect(error.hookCause).toBe(cause);
		expect(error.message).toBe('chat pipeline stage retrieve failed');
	});

	it('given configs with and without a session, when run settings are created, then the history limits and the session cap are resolved', () => {
		const plain = settingsFor();
		const signed = settingsFor({
			session: { secret: SECRET },
			history: { maxTurns: 3, maxTurnChars: 50 }
		});
		const capped = settingsFor({ session: { secret: SECRET, maxAssistantChars: 77 } });

		expect(plain.maxMessageChars).toBe(DEFAULT_MAX_MESSAGE_CHARS);
		expect(typeof plain.config.generate).toBe('function');
		expect(plain.maxTurns).toBe(10);
		expect(plain.maxTurnChars).toBe(1000);
		expect(plain.sessionCap).toBeUndefined();
		expect(plain.now()).toBe(NOW);
		expect(signed.sessionCap).toBe(4000);
		expect(signed.maxTurns).toBe(3);
		expect(signed.maxTurnChars).toBe(50);
		expect(capped.sessionCap).toBe(77);
		expect(typeof settingsFor({ now: undefined }).now()).toBe('number');
	});
});

describe('pipeline run', () => {
	it('given a valid body, when the gates run, then the prepared request carries the sanitized message, history, documents and messages', async () => {
		const run = createRun(
			settingsFor({ retrieve: () => [{ id: 'a', content: 'doc' }] }),
			{ body: { message: '  hello  ', history: [{ role: 'user', content: 'before' }] } },
			CTX
		);

		const gate = await prepared(run);

		expect(gate.userMessage).toBe('hello');
		expect(gate.history).toStrictEqual([{ role: 'user', content: 'before' }]);
		expect(gate.documents).toStrictEqual([{ id: 'a', content: 'doc' }]);
		expect(gate.messages).toStrictEqual([
			{ role: 'user', content: 'before' },
			{ role: 'user', content: 'hello' }
		]);
		expect(gate.signer).toBeNull();
		expect(gate.nextSeq).toBe(0);
		expect(gate.lastSig).toBe('');
		expect(run.sessionToken()).toBeUndefined();
		expect(run.remaining()).toBeUndefined();
	});

	it('given a body that fails a gate, when the gates run, then the failure is returned and not thrown', async () => {
		const run = createRun(settingsFor(), { body: { message: 5 } }, CTX);

		const gate = await run.gates();

		expect(gate).toMatchObject({ ok: false, code: 'INVALID_MESSAGE', stage: 'parse' });
	});

	it('given a session and a limiter, when the gates run, then the token, the remaining count and a signer are available', async () => {
		const run = createRun(
			settingsFor({
				session: { secret: SECRET },
				limiters: [{ name: 'minute', consume: () => ({ allowed: true, remaining: 6 }) }]
			}),
			{ body: { message: 'hello' } },
			CTX
		);

		const gate = await prepared(run);

		expect(typeof run.sessionToken()).toBe('string');
		expect(run.remaining()).toBe(6);
		expect(gate.signer).not.toBeNull();
	});

	it('given a prepared request, when the generate input is built, then it has the messages, documents, context and a signal only when one was given', async () => {
		const controller = new AbortController();
		const withSignal = createRun(
			settingsFor(),
			{ body: { message: 'hi' } },
			CTX,
			controller.signal
		);
		const without = createRun(settingsFor(), { body: { message: 'hi' } }, CTX);

		const first = withSignal.generateInput(await prepared(withSignal));
		const second = without.generateInput(await prepared(without));

		expect(first.signal).toBe(controller.signal);
		expect('signal' in second).toBe(false);
		expect(second).toMatchObject({ userMessage: 'hi', ctx: CTX, history: [], documents: [] });
		expect('onToolEvent' in second).toBe(false);
	});

	it('given a filter, when a partial text is filtered, then the hook is called with partial true and without a filter the text is returned', async () => {
		const filterOutput = vi.fn(({ text }: { text: string }) => text.toUpperCase());
		const filtered = createRun(settingsFor({ filterOutput }), { body: { message: 'hi' } }, CTX);
		const plain = createRun(settingsFor(), { body: { message: 'hi' } }, CTX);

		const upper = await filtered.filterPartial(await prepared(filtered), 'abc');
		const same = await plain.filterPartial(await prepared(plain), 'abc');

		expect(upper).toBe('ABC');
		expect(same).toBe('abc');
		expect(filterOutput.mock.calls[0]?.[0]).toMatchObject({ text: 'abc', partial: true, ctx: CTX });
	});

	it('given a prepared request and a generated text, when finish runs, then the reply is filtered, capped and returned with the usual fields', async () => {
		const run = createRun(
			settingsFor({
				session: { secret: SECRET, maxAssistantChars: 5 },
				filterOutput: ({ text }) => text.replace('x', 'y')
			}),
			{ body: { message: 'hi' } },
			CTX
		);

		const result = await run.finish(await prepared(run), { text: 'xabcdefgh' });

		expect(result.reply).toBe('yabcd');
		expect(result.userMessage).toBe('hi');
		expect(result.turns).toHaveLength(2);
		expect(typeof result.sessionToken).toBe('string');
	});

	it('given a stage error and a plain error, when they are failed, then both become CHAT_UNAVAILABLE with the stage and the cause', async () => {
		const run = createRun(settingsFor(), { body: { message: 'hi' } }, CTX);
		const cause = new Error('inside');

		const staged = await run.fail(new StageError('output', cause));
		const plain = await run.fail(cause);

		expect(staged).toMatchObject({ ok: false, code: 'CHAT_UNAVAILABLE', stage: 'output' });
		expect(staged.cause).toBe(cause);
		expect(plain).toMatchObject({ ok: false, code: 'CHAT_UNAVAILABLE', stage: 'parse' });
		expect(plain.cause).toBe(cause);
	});

	it('given a stage and a signal that aborts, when the hook is slow, then the stage fails with the abort reason', async () => {
		const controller = new AbortController();
		const run = createRun(settingsFor(), { body: { message: 'hi' } }, CTX, controller.signal);
		const slow: Deferred<string> = deferred<string>();
		const reason = new Error('cancelled');

		const pending = run.stage('retrieve', () => slow.promise);
		controller.abort(reason);

		await expect(pending).rejects.toMatchObject({ stage: 'retrieve', hookCause: reason });
	});

	it('given handleRequest and a generate hook, when a request runs, then it answers like the pipeline handle method', async () => {
		const settings = settingsFor({
			generate: async (input: GenerateInput) => ({ text: `re ${input.userMessage}` })
		});

		const result = await handleRequest(settings, { body: { message: 'ping' } }, CTX);

		expect(result).toMatchObject({ ok: true, reply: 're ping' });
	});

	it('given handleRequest and a failing generate hook, when a request runs, then it returns the failure at generate', async () => {
		const settings = settingsFor({
			generate: async () => {
				throw new Error('model down');
			}
		});

		const result = await handleRequest(settings, { body: { message: 'ping' } }, CTX);

		expect(result).toMatchObject({ ok: false, code: 'CHAT_UNAVAILABLE', stage: 'generate' });
	});
});

describe('streamRequest', () => {
	it('given run settings with generateStream and a tool sink, when streamed directly, then the typed events come out in order', async () => {
		const settings = settingsFor({
			generateStream: (input) => {
				const report: ((event: GenerateToolEvent) => void) | undefined = input.onToolEvent;
				report?.({ kind: 'tool', tool: 'lookup', ok: true });
				return eventsOf(textDelta('hi'), doneEvent());
			},
			resolveSources: () => [{ marker: 1, id: 'a', title: 'A' }]
		});

		const events = await collect(streamRequest(settings, { body: { message: 'hello' } }, CTX));

		expect(typesOf(events)).toStrictEqual(['meta', 'tool', 'delta', 'sources', 'done']);
		const meta: ChatStreamMetaEvent = events[0] as ChatStreamMetaEvent;
		const tool: ChatStreamToolEvent = events[1] as ChatStreamToolEvent;
		const delta: ChatStreamDeltaEvent = events[2] as ChatStreamDeltaEvent;
		const sources: ChatStreamSourcesEvent = events[3] as ChatStreamSourcesEvent;
		const done: ChatStreamDoneEvent = events[4] as ChatStreamDoneEvent;
		expect(meta).toStrictEqual({ type: 'meta' });
		expect(tool).toStrictEqual({ type: 'tool', name: 'lookup', ok: true });
		expect(delta.text).toBe('hi');
		expect(sources.sources).toHaveLength(1);
		expect(done.reply).toBe('hi');
	});
});
