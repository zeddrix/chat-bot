import { get } from 'svelte/store';
import { describe, expect, it, vi } from 'vitest';
import { createStreamChatStore } from '$lib/stream/store.js';
import type { StreamChatConfig, StreamChatStore } from '$lib/stream/types.js';
import {
	ENDPOINT,
	NOW,
	assertConsistent,
	bodyOfChunks,
	controlledBody,
	doneData,
	errorData,
	fetchMock,
	firstWithError,
	frame,
	jsonResponse,
	record,
	sentBody,
	sentSignal,
	sseResponse,
	tick
} from './harness.js';
import type { FetchMock } from './harness.js';

interface Built {
	store: StreamChatStore;
	fetcher: FetchMock;
}

function build(config: Partial<StreamChatConfig> = {}): Built {
	const fetcher = fetchMock();
	let counter = 0;
	const store = createStreamChatStore({
		apiEndpoint: ENDPOINT,
		fetch: fetcher,
		now: () => NOW,
		createId: () => `id-${++counter}`,
		...config
	});
	return { store, fetcher };
}

function stream(...frames: string[]): Response {
	return sseResponse(bodyOfChunks(frames));
}

const TURNS = (seq: number, user: string, assistant: string) => [
	{ role: 'user', content: user, seq, prev: seq === 0 ? '' : `sig-${seq - 1}`, sig: `sig-${seq}` },
	{ role: 'assistant', content: assistant, seq: seq + 1, prev: `sig-${seq}`, sig: `sig-${seq + 1}` }
];

const GATE_TABLE: Array<[string, Record<string, unknown>, string]> = [
	['HUMAN_CHECK_REQUIRED', {}, 'human-check'],
	['HUMAN_CHECK_FAILED', {}, 'human-check'],
	['ACCESS_DENIED', { reason: 'banned' }, 'access'],
	['RATE_LIMITED', {}, 'rate-limit'],
	['BUDGET_EXHAUSTED', {}, 'budget'],
	['FLAGGED', {}, 'flagged'],
	['CHAT_UNAVAILABLE', {}, 'unavailable'],
	['INVALID_BODY', {}, 'invalid'],
	['INVALID_MESSAGE', {}, 'invalid'],
	['EMPTY_MESSAGE', {}, 'invalid'],
	['MESSAGE_TOO_LONG', {}, 'invalid'],
	['INVALID_HISTORY', {}, 'invalid']
];

describe('createStreamChatStore state and requests', () => {
	it('given a new store, when its state is read, then it is closed, idle, empty and carries no error, gate, counter or announcement', () => {
		const { store } = build();

		expect(get(store)).toStrictEqual({
			isOpen: false,
			messages: [],
			phase: 'idle',
			isLoading: false,
			error: null,
			gate: null,
			remaining: null,
			announcement: '',
			canRetry: false,
			hasSession: false
		});
	});

	it('given a store, when open, close and toggle are called, then only isOpen changes', () => {
		const { store } = build();

		store.open();
		expect(get(store).isOpen).toBe(true);
		store.close();
		expect(get(store).isOpen).toBe(false);
		store.toggle();
		expect(get(store).isOpen).toBe(true);
		expect(get(store).messages).toStrictEqual([]);
	});

	it('given a blank message, when sendMessage is called, then nothing is added and no request is made', async () => {
		const { store, fetcher } = build();

		await store.sendMessage('  \n ');
		await store.sendMessage('');

		expect(get(store).messages).toStrictEqual([]);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it('given a message, when it is sent, then one POST asks for an event stream with the trimmed message, an empty history and an abort signal', async () => {
		const { store, fetcher } = build({ headers: { 'x-csrf': 'abc' } });
		fetcher.mockResolvedValueOnce(stream(frame('done', doneData())));

		await store.sendMessage('  Hello  ');

		expect(fetcher).toHaveBeenCalledTimes(1);
		const [url, init] = fetcher.mock.calls[0];
		expect(url).toBe(ENDPOINT);
		expect(init?.method).toBe('POST');
		expect(init?.headers).toStrictEqual({
			'Content-Type': 'application/json',
			Accept: 'text/event-stream',
			'x-csrf': 'abc'
		});
		expect(sentBody(fetcher)).toStrictEqual({ message: 'Hello', history: [] });
		expect(sentSignal(fetcher).aborted).toBe(false);
	});

	it('given a pending request, when a message is sent, then the user message shows and the phase is connecting until the first event', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));

		const sending = store.sendMessage('Hello');

		const connecting = get(store);
		expect(connecting.phase).toBe('connecting');
		expect(connecting.isLoading).toBe(true);
		expect(connecting.messages.map((m) => [m.id, m.role, m.content])).toStrictEqual([
			['id-1', 'user', 'Hello']
		]);
		expect(connecting.messages[0].timestamp).toStrictEqual(new Date(NOW));
		source.push(frame('done', doneData()));
		await sending;
		expect(get(store).phase).toBe('idle');
	});
});

describe('createStreamChatStore streaming', () => {
	it('given meta, deltas, a tool, sources and done, when they arrive, then each snapshot shows its piece and done replaces the streamed text with the authoritative message', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));
		const recorder = record(store);

		const sending = store.sendMessage('Hello');
		source.push(frame('meta', { sessionToken: 'tok', remaining: 4 }));
		await tick();
		const afterMeta = get(store);
		expect(afterMeta.phase).toBe('streaming');
		expect(afterMeta.remaining).toBe(4);
		expect(afterMeta.hasSession).toBe(true);
		expect(afterMeta.messages.at(-1)).toMatchObject({
			role: 'assistant',
			content: '',
			streaming: true
		});

		source.push(frame('delta', { text: 'Hel' }) + frame('delta', { text: 'lo wor' }));
		await tick();
		expect(get(store).messages.at(-1)?.content).toBe('Hello wor');

		source.push(frame('tool', { name: 'lookup', ok: true }));
		source.push(frame('tool', { name: 'fetch', ok: false, code: 'TIMEOUT' }));
		await tick();
		expect(get(store).messages.at(-1)?.tools).toStrictEqual([
			{ name: 'lookup', ok: true },
			{ name: 'fetch', ok: false, code: 'TIMEOUT' }
		]);

		const sources = [{ marker: 1, id: 'a', title: 'A', url: '/a' }];
		source.push(frame('sources', { sources }));
		await tick();
		expect(get(store).messages.at(-1)?.sources).toStrictEqual(sources);

		source.push(
			frame(
				'done',
				doneData({ message: 'Hello world!', sources, remaining: 3, sessionToken: 'tok' })
			)
		);
		await sending;

		const final = get(store);
		expect(final.messages.map((m) => [m.role, m.content])).toStrictEqual([
			['user', 'Hello'],
			['assistant', 'Hello world!']
		]);
		expect(final.messages[1]).toMatchObject({ streaming: false, sources });
		expect(final.messages[1].tools).toHaveLength(2);
		expect(final.phase).toBe('idle');
		expect(final.remaining).toBe(3);
		expect(final.announcement).toBe('Hello world!');
		expect(final.hasSession).toBe(true);
		expect(final.canRetry).toBe(false);
		expect(recorder.snapshots.flatMap(assertConsistent)).toStrictEqual([]);
	});

	it('given a done that differs from the streamed deltas, when it arrives, then the delta text is dropped for the done message even when the deltas were longer', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			stream(
				frame('delta', { text: 'A long first draft that the filter later shortened' }),
				frame('done', doneData({ message: 'Short.' }))
			)
		);

		await store.sendMessage('q');

		expect(get(store).messages.at(-1)?.content).toBe('Short.');
	});

	it('given a done with no deltas or other events before it, when it arrives, then the assistant message is created from it', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(stream(frame('done', doneData({ message: 'Cached answer' }))));

		await store.sendMessage('q');

		expect(get(store).messages.map((m) => [m.role, m.content, m.streaming])).toStrictEqual([
			['user', 'q', undefined],
			['assistant', 'Cached answer', false]
		]);
	});

	it('given sources before done and a done without sources, when it arrives, then the done is authoritative and the message keeps no sources', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			stream(
				frame('sources', { sources: [{ marker: 1, id: 'a', title: 'A' }] }),
				frame('done', doneData())
			)
		);

		await store.sendMessage('q');

		expect(get(store).messages.at(-1)?.sources).toBeUndefined();
	});

	it('given unknown events and heartbeat comments between frames, when they arrive, then they are skipped and the answer completes', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			stream(
				': keep-alive\n\n',
				frame('future', { x: 1 }),
				frame('delta', { text: 'a' }),
				': keep-alive\n\n',
				frame('done', doneData({ message: 'a' }))
			)
		);

		await store.sendMessage('q');

		expect(get(store).error).toBeNull();
		expect(get(store).messages.at(-1)?.content).toBe('a');
	});

	it('given a server that ignores the event-stream request and replies with the JSON success body, when it arrives, then the answer is shown as a completed message', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			jsonResponse({ success: true, message: 'Plain JSON', remaining: 7, sessionToken: 'tok' })
		);

		await store.sendMessage('q');

		const state = get(store);
		expect(state.messages.map((m) => [m.role, m.content])).toStrictEqual([
			['user', 'q'],
			['assistant', 'Plain JSON']
		]);
		expect(state.remaining).toBe(7);
		expect(state.hasSession).toBe(true);
		expect(state.announcement).toBe('Plain JSON');
	});
});

describe('createStreamChatStore history and session', () => {
	it('given no session, when a second message is sent, then the history is the earlier role and content pairs without the new message', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(stream(frame('done', doneData({ message: 'First answer' }))))
			.mockResolvedValueOnce(stream(frame('done', doneData({ message: 'Second answer' }))));

		await store.sendMessage('First question');
		await store.sendMessage('Second question');

		expect(sentBody(fetcher, 1)).toStrictEqual({
			message: 'Second question',
			history: [
				{ role: 'user', content: 'First question' },
				{ role: 'assistant', content: 'First answer' }
			]
		});
	});

	it('given a session token and signed turns, when later messages are sent, then each request carries the token and the accumulated signed turns and never the plain history', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(
				stream(
					frame('meta', { sessionToken: 'tok' }),
					frame(
						'done',
						doneData({ message: 'a1', sessionToken: 'tok', turns: TURNS(0, 'q1', 'a1') })
					)
				)
			)
			.mockResolvedValueOnce(
				stream(
					frame('meta', { sessionToken: 'tok' }),
					frame(
						'done',
						doneData({ message: 'a2', sessionToken: 'tok', turns: TURNS(2, 'q2', 'a2') })
					)
				)
			)
			.mockResolvedValueOnce(stream(frame('done', doneData({ message: 'a3' }))));

		await store.sendMessage('q1');
		await store.sendMessage('q2');
		await store.sendMessage('q3');

		expect(sentBody(fetcher, 0)).toStrictEqual({ message: 'q1', history: [] });
		expect(sentBody(fetcher, 1)).toStrictEqual({
			message: 'q2',
			history: TURNS(0, 'q1', 'a1'),
			sessionToken: 'tok'
		});
		expect(sentBody(fetcher, 2)).toStrictEqual({
			message: 'q3',
			history: [...TURNS(0, 'q1', 'a1'), ...TURNS(2, 'q2', 'a2')],
			sessionToken: 'tok'
		});
	});

	it('given more signed turns than the cap, when the next message is sent, then only the newest turns are sent', async () => {
		const { store, fetcher } = build({ maxSignedTurns: 2 });
		fetcher
			.mockResolvedValueOnce(
				stream(
					frame(
						'done',
						doneData({ message: 'a1', sessionToken: 'tok', turns: TURNS(0, 'q1', 'a1') })
					)
				)
			)
			.mockResolvedValueOnce(
				stream(
					frame(
						'done',
						doneData({ message: 'a2', sessionToken: 'tok', turns: TURNS(2, 'q2', 'a2') })
					)
				)
			)
			.mockResolvedValueOnce(stream(frame('done', doneData())));

		await store.sendMessage('q1');
		await store.sendMessage('q2');
		await store.sendMessage('q3');

		expect(sentBody(fetcher, 2).history).toStrictEqual(TURNS(2, 'q2', 'a2'));
	});

	it('given a failure that carries a session token, when the next message is sent, then the token is sent and a failed turn adds no signed turns', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(
				stream(
					frame('error', errorData({ code: 'RATE_LIMITED', status: 429, sessionToken: 'tok' }))
				)
			)
			.mockResolvedValueOnce(stream(frame('done', doneData())));

		await store.sendMessage('q1');
		await store.sendMessage('q2');

		expect(sentBody(fetcher, 1).sessionToken).toBe('tok');
		expect(sentBody(fetcher, 1).history).toStrictEqual([]);
	});

	it('given a session and signed turns, when the conversation is cleared, then the token stays and the next history is empty', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(
				stream(
					frame(
						'done',
						doneData({ message: 'a1', sessionToken: 'tok', turns: TURNS(0, 'q1', 'a1') })
					)
				)
			)
			.mockResolvedValueOnce(stream(frame('done', doneData())));
		await store.sendMessage('q1');

		store.clearMessages();
		await store.sendMessage('q2');

		expect(get(store).messages.map((m) => m.content)).toStrictEqual(['q2', 'Final answer']);
		expect(sentBody(fetcher, 1)).toStrictEqual({ message: 'q2', history: [], sessionToken: 'tok' });
	});

	it('given a history cap, when more messages exist, then only the newest plain messages are sent', async () => {
		const { store, fetcher } = build({ maxHistoryMessages: 2 });
		fetcher.mockImplementation(async () => stream(frame('done', doneData({ message: 'ok' }))));

		await store.sendMessage('one');
		await store.sendMessage('two');
		await store.sendMessage('three');

		expect(sentBody(fetcher, 2).history).toStrictEqual([
			{ role: 'user', content: 'two' },
			{ role: 'assistant', content: 'ok' }
		]);
	});
});

describe('createStreamChatStore counter', () => {
	it('given meta, done and error values, when they arrive, then the latest reported remaining count wins and an absent value keeps the previous one', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(
				stream(frame('meta', { remaining: 9 }), frame('done', doneData({ remaining: 8 })))
			)
			.mockResolvedValueOnce(stream(frame('done', doneData())))
			.mockResolvedValueOnce(
				jsonResponse(errorData({ code: 'RATE_LIMITED', status: 429, remaining: 0 }), 429)
			);

		await store.sendMessage('a');
		expect(get(store).remaining).toBe(8);
		await store.sendMessage('b');
		expect(get(store).remaining).toBe(8);
		await store.sendMessage('c');
		expect(get(store).remaining).toBe(0);
	});
});

describe('createStreamChatStore failures and gates', () => {
	it('given a first-event failure of every code as JSON, when each arrives, then the error and its gate are set together and the user message stays', async () => {
		for (const [code, extra, kind] of GATE_TABLE) {
			const { store, fetcher } = build();
			fetcher.mockResolvedValueOnce(
				jsonResponse(errorData({ code, error: `wording for ${code}`, status: 403, ...extra }), 403)
			);
			const recorder = record(store);

			await store.sendMessage('q');

			const state = get(store);
			expect(state.error, code).toMatchObject({
				code,
				message: `wording for ${code}`,
				status: 403
			});
			expect(state.gate, code).toMatchObject({ kind, code });
			expect(state.messages.map((m) => m.role)).toStrictEqual(['user']);
			expect(state.canRetry).toBe(true);
			expect(state.phase).toBe('idle');
			expect(state.announcement).toBe(`wording for ${code}`);
			const first = firstWithError(recorder);
			expect(first?.gate, code).toMatchObject({ kind, code });
			expect(first?.announcement, code).toBe(`wording for ${code}`);
			expect(first?.phase, code).toBe('idle');
			expect(
				first?.messages.some((m) => m.streaming),
				code
			).toBe(false);
			expect(recorder.snapshots.flatMap(assertConsistent)).toStrictEqual([]);
		}
	});

	it('given an access denial with a reason and a retry delay, when it arrives, then the gate carries the reason and an absolute retry time from the injected clock', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			jsonResponse(
				errorData({
					code: 'ACCESS_DENIED',
					status: 429,
					reason: 'cooldown',
					retryAfterMs: 5000,
					limiter: 'ip'
				}),
				429
			)
		);

		await store.sendMessage('q');

		expect(get(store).gate).toStrictEqual({
			kind: 'access',
			code: 'ACCESS_DENIED',
			reason: 'cooldown',
			limiter: 'ip',
			retryAfterMs: 5000,
			retryAt: NOW + 5000,
			failed: false
		});
		expect(get(store).error).toMatchObject({ retryAfterMs: 5000, retryAt: NOW + 5000 });
	});

	it('given a failed human check, when it arrives, then the gate is marked failed and a flagged reply is marked flagged', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(
				jsonResponse(errorData({ code: 'HUMAN_CHECK_FAILED', status: 403 }), 403)
			)
			.mockResolvedValueOnce(
				jsonResponse(errorData({ code: 'FLAGGED', status: 400, flagged: true }), 400)
			);

		await store.sendMessage('q');
		expect(get(store).gate).toMatchObject({ kind: 'human-check', failed: true });
		await store.sendMessage('r');
		expect(get(store).error).toMatchObject({ code: 'FLAGGED', flagged: true });
	});

	it('given a failure with no text, an unknown code or an override, when it arrives, then the wording comes from the overrides or the generic fallback and an unknown code becomes SEND_FAILED', async () => {
		const { store, fetcher } = build({ errorMessages: { RATE_LIMITED: 'Slow down.' } });
		fetcher
			.mockResolvedValueOnce(
				jsonResponse({ success: false, code: 'RATE_LIMITED', status: 429 }, 429)
			)
			.mockResolvedValueOnce(
				jsonResponse({ success: false, code: 'NOPE', error: 'Custom text' }, 500)
			)
			.mockResolvedValueOnce(jsonResponse({ success: false }, 500));

		await store.sendMessage('a');
		expect(get(store).error?.message).toBe('Slow down.');
		await store.sendMessage('b');
		expect(get(store).error).toMatchObject({
			code: 'SEND_FAILED',
			message: 'Custom text',
			status: 500
		});
		expect(get(store).gate).toBeNull();
		await store.sendMessage('c');
		expect(get(store).error).toMatchObject({
			code: 'SEND_FAILED',
			message: 'Something went wrong.'
		});
	});

	it('given a network failure, a non-JSON reply or an event stream with no body, when each arrives, then SEND_FAILED is set with the default or overridden wording and nothing is logged', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { store, fetcher } = build();
		fetcher
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValueOnce(new Response('<html>', { status: 502 }))
			.mockResolvedValueOnce(
				new Response(null, { status: 200, headers: { 'content-type': 'text/event-stream' } })
			);

		for (const text of ['one', 'two', 'three']) {
			await store.sendMessage(text);
			expect(get(store).error).toMatchObject({
				code: 'SEND_FAILED',
				message: 'Failed to send message. Please try again.'
			});
			expect(get(store).gate).toBeNull();
			expect(get(store).isLoading).toBe(false);
			store.clearError();
		}
		expect(logged).not.toHaveBeenCalled();
		logged.mockRestore();
	});

	it('given an error event after deltas, when it arrives, then the partial answer is removed and the error and gate are set in one snapshot', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			stream(
				frame('meta', {}),
				frame('delta', { text: 'Half an ans' }),
				frame('error', errorData({ code: 'CHAT_UNAVAILABLE', error: 'Unavailable', status: 503 }))
			)
		);
		const recorder = record(store);

		await store.sendMessage('q');

		const state = get(store);
		expect(state.messages.map((m) => m.role)).toStrictEqual(['user']);
		expect(state.error).toMatchObject({
			code: 'CHAT_UNAVAILABLE',
			message: 'Unavailable',
			status: 503
		});
		expect(state.gate).toMatchObject({ kind: 'unavailable' });
		const streamingSnapshots = recorder.snapshots.filter((s) =>
			s.messages.some((m) => m.streaming)
		);
		expect(streamingSnapshots.length).toBeGreaterThan(0);
		expect(streamingSnapshots.every((s) => s.error === null)).toBe(true);
		const first = firstWithError(recorder);
		expect(first?.gate).toMatchObject({ kind: 'unavailable' });
		expect(first?.announcement).toBe('Unavailable');
		expect(first?.phase).toBe('idle');
		expect(first?.isLoading).toBe(false);
		expect(first?.messages.map((m) => m.role)).toStrictEqual(['user']);
		expect(recorder.snapshots.flatMap(assertConsistent)).toStrictEqual([]);
	});

	it('given a stream that closes without done or error, when it ends, then STREAM_INTERRUPTED is set, the partial answer is removed and a retry is possible', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(stream(frame('meta', {}), frame('delta', { text: 'Half' })));

		await store.sendMessage('q');

		const state = get(store);
		expect(state.error).toMatchObject({ code: 'STREAM_INTERRUPTED' });
		expect(state.gate).toBeNull();
		expect(state.messages.map((m) => m.role)).toStrictEqual(['user']);
		expect(state.canRetry).toBe(true);
		expect(state.phase).toBe('idle');
	});

	it('given a stream with no events at all or a terminal frame missing its blank line, when it ends, then STREAM_INTERRUPTED is set', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(stream())
			.mockResolvedValueOnce(stream('event: done\ndata: ' + JSON.stringify(doneData()) + '\n'));

		await store.sendMessage('a');
		expect(get(store).error?.code).toBe('STREAM_INTERRUPTED');
		await store.sendMessage('b');
		expect(get(store).error?.code).toBe('STREAM_INTERRUPTED');
		expect(get(store).messages.filter((m) => m.role === 'assistant')).toStrictEqual([]);
	});

	it('given a read that fails mid-stream, when it fails, then STREAM_INTERRUPTED is set and the partial answer is removed', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));

		const sending = store.sendMessage('q');
		source.push(frame('delta', { text: 'part' }));
		await tick();
		source.fail(new Error('reset'));
		await sending;

		expect(get(store).error?.code).toBe('STREAM_INTERRUPTED');
		expect(get(store).messages.map((m) => m.role)).toStrictEqual(['user']);
	});

	it('given a malformed frame, when it arrives, then SEND_FAILED is set and the stream is cancelled', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));

		const sending = store.sendMessage('q');
		source.push('event: delta\ndata: {oops\n\n');
		await sending;

		expect(get(store).error?.code).toBe('SEND_FAILED');
		expect(source.cancelled).toHaveBeenCalledTimes(1);
	});

	it('given an error, when the next message is sent, then the error and gate clear before the reply and clearError clears them on demand', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(jsonResponse(errorData({ code: 'FLAGGED', status: 400 }), 400))
			.mockResolvedValueOnce(stream(frame('done', doneData())));
		await store.sendMessage('one');
		expect(get(store).error).not.toBeNull();

		store.clearError();
		expect(get(store)).toMatchObject({ error: null, gate: null, announcement: '' });

		await store.sendMessage('two');
		expect(get(store).error).toBeNull();
	});
});

describe('createStreamChatStore human check and retry', () => {
	it('given a human check gate, when a proof is submitted, then the same message is sent again once with the proof, the proof is dropped after the session starts and no user message is duplicated', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(
				jsonResponse(errorData({ code: 'HUMAN_CHECK_REQUIRED', status: 403 }), 403)
			)
			.mockResolvedValueOnce(
				stream(
					frame('meta', { sessionToken: 'tok' }),
					frame('done', doneData({ sessionToken: 'tok', turns: TURNS(0, 'q', 'Final answer') }))
				)
			)
			.mockResolvedValueOnce(stream(frame('done', doneData())));
		await store.sendMessage('q');

		await store.submitHumanProof('proof-1');

		expect(sentBody(fetcher, 1)).toStrictEqual({
			message: 'q',
			history: [],
			humanProof: 'proof-1'
		});
		expect(get(store).messages.map((m) => [m.role, m.content])).toStrictEqual([
			['user', 'q'],
			['assistant', 'Final answer']
		]);
		expect(get(store)).toMatchObject({ error: null, gate: null, canRetry: false });
		await store.sendMessage('next');
		expect(sentBody(fetcher, 2).humanProof).toBeUndefined();
		expect(sentBody(fetcher, 2).sessionToken).toBe('tok');
	});

	it('given a failed proof, when the server rejects it, then the gate is marked failed and the proof is not sent again until a new one is submitted', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(
				jsonResponse(errorData({ code: 'HUMAN_CHECK_REQUIRED', status: 403 }), 403)
			)
			.mockResolvedValueOnce(
				jsonResponse(errorData({ code: 'HUMAN_CHECK_FAILED', status: 403 }), 403)
			)
			.mockResolvedValueOnce(stream(frame('done', doneData())));
		await store.sendMessage('q');
		await store.submitHumanProof('bad');
		expect(get(store).gate).toMatchObject({ kind: 'human-check', failed: true });

		await store.retry();

		expect(sentBody(fetcher, 2).humanProof).toBeUndefined();
	});

	it('given an empty proof, when it is submitted, then nothing is sent', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			jsonResponse(errorData({ code: 'HUMAN_CHECK_REQUIRED', status: 403 }), 403)
		);
		await store.sendMessage('q');

		await store.submitHumanProof('');
		await store.submitHumanProof(undefined);
		await store.submitHumanProof(null);

		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(get(store).gate).not.toBeNull();
	});

	it('given a proof submitted with nothing pending, when the next message is sent, then it carries the proof', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(stream(frame('done', doneData())));

		await store.submitHumanProof('early');
		expect(fetcher).not.toHaveBeenCalled();
		await store.sendMessage('q');

		expect(sentBody(fetcher).humanProof).toBe('early');
	});

	it('given a failed send, when retry is called, then the same message is sent again without a duplicate and without itself in the history', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(stream(frame('done', doneData({ message: 'first' }))))
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValueOnce(stream(frame('done', doneData({ message: 'second' }))));
		await store.sendMessage('one');
		await store.sendMessage('two');
		expect(get(store).canRetry).toBe(true);

		await store.retry();

		expect(get(store).messages.map((m) => [m.role, m.content])).toStrictEqual([
			['user', 'one'],
			['assistant', 'first'],
			['user', 'two'],
			['assistant', 'second']
		]);
		expect(sentBody(fetcher, 2)).toStrictEqual({
			message: 'two',
			history: [
				{ role: 'user', content: 'one' },
				{ role: 'assistant', content: 'first' }
			]
		});
		expect(get(store).canRetry).toBe(false);
		expect(get(store).error).toBeNull();
	});

	it('given nothing to retry, when retry is called, then no request is made', async () => {
		const { store, fetcher } = build();

		await store.retry();

		expect(fetcher).not.toHaveBeenCalled();
	});
});

describe('createStreamChatStore session, defaults and transport edges', () => {
	it('given a meta event with a session token and then a cut stream, when the next message is sent, then the token is sent with an empty signed history', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(stream(frame('meta', { sessionToken: 'tok' })))
			.mockResolvedValueOnce(stream(frame('done', doneData())));

		await store.sendMessage('one');
		expect(get(store).error?.code).toBe('STREAM_INTERRUPTED');
		expect(get(store).hasSession).toBe(true);
		await store.sendMessage('two');

		expect(sentBody(fetcher, 1)).toStrictEqual({
			message: 'two',
			history: [],
			sessionToken: 'tok'
		});
	});

	it('given a failure body whose status field disagrees with the HTTP status, when it arrives, then the HTTP status wins', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			jsonResponse(errorData({ code: 'RATE_LIMITED', status: 403 }), 429)
		);

		await store.sendMessage('q');

		expect(get(store).error?.status).toBe(429);
	});

	it('given an event stream answered with a non-200 status, when it arrives, then it is SEND_FAILED and its body is not read as events', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			sseResponse(bodyOfChunks([frame('done', doneData({ message: 'ghost' }))]), 502)
		);

		await store.sendMessage('q');

		expect(get(store).error).toMatchObject({ code: 'SEND_FAILED' });
		expect(get(store).messages.map((m) => m.role)).toStrictEqual(['user']);
	});

	it('given a denial without a retry delay, when it arrives, then neither the error nor the gate carries a retry time', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			jsonResponse(errorData({ code: 'ACCESS_DENIED', status: 403, reason: 'banned' }), 403)
		);

		await store.sendMessage('q');

		expect(get(store).gate).toStrictEqual({
			kind: 'access',
			code: 'ACCESS_DENIED',
			failed: false,
			reason: 'banned'
		});
		expect(get(store).error).toStrictEqual({
			code: 'ACCESS_DENIED',
			message: 'Support chat is not available at the moment.',
			status: 403,
			reason: 'banned'
		});
	});

	it('given the default caps, when many exchanges happen, then plain history keeps the newest 20 messages', async () => {
		const { store, fetcher } = build();
		fetcher.mockImplementation(async () => stream(frame('done', doneData({ message: 'a' }))));

		for (let index = 1; index <= 13; index += 1) await store.sendMessage(`q${index}`);

		const history = sentBody(fetcher, 12).history as Array<{ content: string }>;
		expect(history).toHaveLength(20);
		expect(history[0].content).toBe('q3');
		expect(history[19].content).toBe('a');
	});

	it('given the default caps and a session, when many exchanges happen, then the signed history keeps the newest 20 turns', async () => {
		const { store, fetcher } = build();
		let seq = 0;
		fetcher.mockImplementation(async () => {
			const turns = TURNS(seq, `u${seq}`, `a${seq}`);
			seq += 2;
			return stream(frame('done', doneData({ message: 'a', sessionToken: 'tok', turns })));
		});

		for (let index = 1; index <= 12; index += 1) await store.sendMessage(`q${index}`);

		const history = sentBody(fetcher, 11).history as Array<{ seq: number }>;
		expect(history).toHaveLength(20);
		expect(history[0].seq).toBe(2);
		expect(history[19].seq).toBe(21);
	});

	it('given a proof sent to a server that answers with no session token, when the next message is sent, then the one-time proof is not sent again', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(stream(frame('done', doneData({ message: 'one' }))))
			.mockResolvedValueOnce(stream(frame('done', doneData({ message: 'two' }))));
		await store.submitHumanProof('one-time');

		await store.sendMessage('first');
		await store.sendMessage('second');

		expect(sentBody(fetcher, 0).humanProof).toBe('one-time');
		expect(sentBody(fetcher, 1).humanProof).toBeUndefined();
		expect(get(store).hasSession).toBe(false);
	});

	it('given a held session token, when a human proof is submitted and a message is sent, then the proof is not sent', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(
				stream(frame('done', doneData({ sessionToken: 'tok', turns: TURNS(0, 'q', 'a') })))
			)
			.mockResolvedValueOnce(stream(frame('done', doneData())));
		await store.sendMessage('one');

		await store.submitHumanProof('late-proof');
		await store.sendMessage('two');

		expect(sentBody(fetcher, 1).humanProof).toBeUndefined();
		expect(sentBody(fetcher, 1).sessionToken).toBe('tok');
	});

	it('given a fetch that rejects with an AbortError when its signal aborts, when the request is cancelled while connecting, then no error is set', async () => {
		const { store, fetcher } = build();
		fetcher.mockImplementation(
			(_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () =>
						reject(new DOMException('Aborted', 'AbortError'))
					);
				})
		);

		const sending = store.sendMessage('q');
		store.cancel();
		await sending;

		expect(get(store)).toMatchObject({ error: null, gate: null, phase: 'idle', announcement: '' });
		expect(get(store).messages.map((m) => m.role)).toStrictEqual(['user']);
	});

	it('given turns that arrive without a session token, when a token and later turns arrive, then only the turns signed under the token are sent', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(
				stream(frame('done', doneData({ message: 'a1', turns: TURNS(0, 'q1', 'a1') })))
			)
			.mockResolvedValueOnce(
				stream(
					frame(
						'done',
						doneData({ message: 'a2', sessionToken: 'tok', turns: TURNS(2, 'q2', 'a2') })
					)
				)
			)
			.mockResolvedValueOnce(stream(frame('done', doneData())));

		await store.sendMessage('q1');
		await store.sendMessage('q2');
		await store.sendMessage('q3');

		expect(sentBody(fetcher, 2).history).toStrictEqual(TURNS(2, 'q2', 'a2'));
	});
});
