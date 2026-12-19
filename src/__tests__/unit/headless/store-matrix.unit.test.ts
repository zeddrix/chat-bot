import { get } from 'svelte/store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStreamChatStore } from '$lib/stream/store.js';
import type { StreamChatState, StreamChatStore } from '$lib/stream/types.js';
import {
	ENDPOINT,
	NOW,
	assertConsistent,
	bodyOfChunks,
	bytes,
	controlledBody,
	deferred,
	doneData,
	errorData,
	fetchMock,
	frame,
	lastOf,
	record,
	seeded,
	sentBody,
	sentSignal,
	splitBytes,
	sseResponse,
	tick
} from './harness.js';
import type { ControlledBody, Deferred, FetchMock, Recorder } from './harness.js';

function build(): { store: StreamChatStore; fetcher: FetchMock } {
	const fetcher = fetchMock();
	let counter = 0;
	const store = createStreamChatStore({
		apiEndpoint: ENDPOINT,
		fetch: fetcher,
		now: () => NOW,
		createId: () => `id-${++counter}`
	});
	return { store, fetcher };
}

afterEach(() => {
	vi.useRealTimers();
});

describe('createStreamChatStore cancellation and supersession', () => {
	it('given a streaming reply, when a new message is sent, then the first request is aborted and its stream cancelled, its partial answer is removed and only the new reply is shown', async () => {
		const { store, fetcher } = build();
		const first = controlledBody();
		const second = controlledBody();
		fetcher
			.mockResolvedValueOnce(sseResponse(first.body))
			.mockResolvedValueOnce(sseResponse(second.body));

		const firstSend = store.sendMessage('one');
		first.push(frame('delta', { text: 'partial one' }));
		await tick();
		const secondSend = store.sendMessage('two');
		await tick();

		expect(sentSignal(fetcher, 0).aborted).toBe(true);
		expect(sentSignal(fetcher, 1).aborted).toBe(false);
		expect(first.cancelled).toHaveBeenCalledTimes(1);
		expect(get(store).messages.map((m) => [m.role, m.content])).toStrictEqual([
			['user', 'one'],
			['user', 'two']
		]);
		second.push(frame('done', doneData({ message: 'answer two' })));
		await Promise.all([firstSend, secondSend]);
		expect(get(store).messages.map((m) => [m.role, m.content])).toStrictEqual([
			['user', 'one'],
			['user', 'two'],
			['assistant', 'answer two']
		]);
	});

	it('given two sends in the same tick, when both run, then the first is superseded before its reply and exactly one assistant message results', async () => {
		const { store, fetcher } = build();
		fetcher.mockImplementation(async () => {
			return sseResponse(bodyOfChunks([frame('done', doneData({ message: 'reply' }))]));
		});

		const sends = [store.sendMessage('a'), store.sendMessage('b')];
		await Promise.all(sends);

		expect(get(store).messages.filter((m) => m.role === 'assistant')).toHaveLength(1);
		expect(get(store).phase).toBe('idle');
		expect(sentSignal(fetcher, 0).aborted).toBe(true);
	});

	it('given a stale response, when the first fetch resolves after a newer send began, then its body is cancelled and nothing from it reaches the state', async () => {
		const { store, fetcher } = build();
		const late: Deferred<Response> = deferred<Response>();
		const lateBody: ControlledBody = controlledBody();
		fetcher
			.mockReturnValueOnce(late.promise)
			.mockResolvedValueOnce(
				sseResponse(bodyOfChunks([frame('done', doneData({ message: 'fresh' }))]))
			);

		const firstSend = store.sendMessage('old');
		const secondSend = store.sendMessage('new');
		lateBody.push(
			frame('done', doneData({ message: 'stale', remaining: 99, sessionToken: 'stale-token' }))
		);
		late.resolve(sseResponse(lateBody.body));
		await Promise.all([firstSend, secondSend]);
		await tick();

		const state = get(store);
		expect(state.messages.map((m) => m.content)).toStrictEqual(['old', 'new', 'fresh']);
		expect(state.remaining).toBeNull();
		expect(state.hasSession).toBe(false);
		expect(lateBody.cancelled).toHaveBeenCalledTimes(1);
	});

	it('given a stale failure, when the first fetch rejects after a newer send began, then no error is set', async () => {
		const { store, fetcher } = build();
		const late = deferred<Response>();
		fetcher
			.mockReturnValueOnce(late.promise)
			.mockResolvedValueOnce(sseResponse(bodyOfChunks([frame('done', doneData())])));

		const firstSend = store.sendMessage('old');
		const secondSend = store.sendMessage('new');
		late.reject(new Error('boom'));
		await Promise.all([firstSend, secondSend]);

		expect(get(store).error).toBeNull();
	});

	it('given a stale terminal frame, when the first stream emits done after supersession, then the turn, token and counter of the first run are ignored', async () => {
		const { store, fetcher } = build();
		const first = controlledBody();
		const second = controlledBody();
		fetcher
			.mockResolvedValueOnce(sseResponse(first.body))
			.mockResolvedValueOnce(sseResponse(second.body));

		const firstSend = store.sendMessage('one');
		await tick();
		const secondSend = store.sendMessage('two');
		first.push(frame('done', doneData({ message: 'stale', sessionToken: 'stale', remaining: 1 })));
		await tick();
		second.push(frame('done', doneData({ message: 'fresh', remaining: 5 })));
		await Promise.all([firstSend, secondSend]);

		const state = get(store);
		expect(state.remaining).toBe(5);
		expect(state.hasSession).toBe(false);
		expect(state.messages.at(-1)?.content).toBe('fresh');
	});

	it('given a streaming reply, when cancel is called, then the request aborts, the stream is cancelled, the partial answer is removed and the store is idle with no error', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));

		const sending = store.sendMessage('q');
		source.push(frame('delta', { text: 'partial' }));
		await tick();
		store.cancel();
		await sending;

		const state = get(store);
		expect(sentSignal(fetcher).aborted).toBe(true);
		expect(source.cancelled).toHaveBeenCalledTimes(1);
		expect(state).toMatchObject({
			phase: 'idle',
			isLoading: false,
			error: null,
			gate: null,
			announcement: ''
		});
		expect(state.messages.map((m) => m.role)).toStrictEqual(['user']);
		source.push(frame('delta', { text: 'late' }));
		await tick();
		expect(get(store).messages).toHaveLength(1);
	});

	it('given a request still waiting for headers, when cancel is called, then it aborts, a late response is cancelled and the message can be retried once', async () => {
		const { store, fetcher } = build();
		const late = deferred<Response>();
		const lateBody = controlledBody();
		fetcher
			.mockReturnValueOnce(late.promise)
			.mockResolvedValueOnce(
				sseResponse(bodyOfChunks([frame('done', doneData({ message: 'ok' }))]))
			);

		const sending = store.sendMessage('q');
		store.cancel();
		late.resolve(sseResponse(lateBody.body));
		await sending;
		await tick();

		expect(get(store).phase).toBe('idle');
		expect(lateBody.cancelled).toHaveBeenCalledTimes(1);
		await store.retry();
		await store.retry();
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(get(store).messages.map((m) => [m.role, m.content])).toStrictEqual([
			['user', 'q'],
			['assistant', 'ok']
		]);
	});

	it('given an idle store, when cancel is called, then no subscriber is notified', () => {
		const { store } = build();
		const recorder = record(store);

		store.cancel();
		store.cancel();

		expect(recorder.snapshots).toHaveLength(1);
	});

	it('given a streaming reply, when destroy is called, then the request aborts, no later update reaches subscribers and every action becomes a no-op', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));
		const recorder = record(store);

		const sending = store.sendMessage('q');
		source.push(frame('delta', { text: 'partial' }));
		await tick();
		store.destroy();
		await sending;
		const count = recorder.snapshots.length;
		source.push(frame('done', doneData()));
		await tick();
		await store.sendMessage('again');
		store.open();
		store.toggle();
		store.clearMessages();
		store.destroy();

		expect(sentSignal(fetcher).aborted).toBe(true);
		expect(source.cancelled).toHaveBeenCalledTimes(1);
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(recorder.snapshots).toHaveLength(count);
		expect(get(store).isOpen).toBe(false);
		expect(get(store).phase).toBe('idle');
		expect(get(store).messages.some((m) => m.streaming)).toBe(false);
	});

	it('given a clear during a reply, when clearMessages is called, then the request is aborted and the late reply never reappears', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));

		const sending = store.sendMessage('q');
		await tick();
		store.clearMessages();
		source.push(frame('done', doneData({ message: 'ghost' })));
		await sending;

		expect(get(store).messages).toStrictEqual([]);
		expect(get(store).phase).toBe('idle');
		expect(sentSignal(fetcher).aborted).toBe(true);
	});
});

describe('createStreamChatStore re-entry, ordering and idempotency', () => {
	it('given a subscriber that cancels on the first delta, when the reply streams, then the store settles idle and no later delta is applied', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));
		let cancelled = false;
		const states: StreamChatState[] = [];
		store.subscribe((state) => {
			states.push(state);
			if (!cancelled && state.messages.at(-1)?.content === 'a') {
				cancelled = true;
				store.cancel();
			}
		});

		const sending = store.sendMessage('q');
		source.push(frame('delta', { text: 'a' }));
		await tick();
		source.push(frame('delta', { text: 'b' }) + frame('done', doneData()));
		await sending;

		expect(cancelled).toBe(true);
		expect(get(store).messages.map((m) => m.role)).toStrictEqual(['user']);
		expect(get(store).phase).toBe('idle');
		expect(states.some((state) => state.messages.at(-1)?.content === 'ab')).toBe(false);
		expect(states.flatMap(assertConsistent)).toStrictEqual([]);
	});

	it('given a subscriber that sends again when it sees the done snapshot, when the first reply completes, then the second exchange runs and both answers are kept in order', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(
				sseResponse(bodyOfChunks([frame('done', doneData({ message: 'one' }))]))
			)
			.mockResolvedValueOnce(
				sseResponse(bodyOfChunks([frame('done', doneData({ message: 'two' }))]))
			);
		let followUp: Promise<void> | undefined;
		store.subscribe((state) => {
			if (!followUp && state.messages.at(-1)?.content === 'one' && state.phase === 'idle') {
				followUp = store.sendMessage('second');
			}
		});

		await store.sendMessage('first');
		await followUp;

		expect(get(store).messages.map((m) => [m.role, m.content])).toStrictEqual([
			['user', 'first'],
			['assistant', 'one'],
			['user', 'second'],
			['assistant', 'two']
		]);
		expect(sentBody(fetcher, 1).history).toStrictEqual([
			{ role: 'user', content: 'first' },
			{ role: 'assistant', content: 'one' }
		]);
	});

	it('given a subscriber that sends again while the first send is still connecting, when the first send starts, then only the newer request is issued', async () => {
		const { store, fetcher } = build();
		fetcher.mockImplementation(async () =>
			sseResponse(bodyOfChunks([frame('done', doneData({ message: 'reply' }))]))
		);
		let nested: Promise<void> | undefined;
		store.subscribe((state) => {
			if (!nested && state.phase === 'connecting') nested = store.sendMessage('second');
		});

		await store.sendMessage('first');
		await nested;
		await tick();

		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(sentBody(fetcher).message).toBe('second');
		expect(get(store).messages.map((m) => [m.role, m.content])).toStrictEqual([
			['user', 'first'],
			['user', 'second'],
			['assistant', 'reply']
		]);
	});

	it('given a subscriber that unsubscribes mid-stream, when the reply completes, then the store still finishes and other subscribers see every state', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));
		const stay: Recorder = record(store);
		let seen = 0;
		const unsubscribe = store.subscribe(() => {
			seen += 1;
			if (seen === 3) unsubscribe();
		});

		const sending = store.sendMessage('q');
		source.push(frame('delta', { text: 'a' }));
		await tick();
		source.push(frame('done', doneData({ message: 'ab' })));
		await sending;

		stay.stop();
		stay.stop();
		expect(lastOf(stay).messages.at(-1)?.content).toBe('ab');
		expect(stay.snapshots.flatMap(assertConsistent)).toStrictEqual([]);
	});

	it('given deltas spread over chunks of every size, when they arrive in order, then the text is the concatenation in order', async () => {
		const { store, fetcher } = build();
		const words = Array.from({ length: 30 }, (_, index) => `w${index} `);
		const payload =
			frame('meta', {}) +
			words.map((text) => frame('delta', { text })).join('') +
			frame('done', doneData({ message: words.join('') }));
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));
		const recorder = record(store);

		const sending = store.sendMessage('q');
		for (const part of splitBytes(bytes(payload), [5, 17, 3, 64])) {
			source.push(part);
			await tick(1);
		}
		source.close();
		await sending;

		const progress = recorder.snapshots
			.map((s) => s.messages.at(-1))
			.filter((m) => m?.role === 'assistant' && m.streaming)
			.map((m) => m?.content ?? '');
		for (const text of progress) expect(words.join('').startsWith(text)).toBe(true);
		for (let index = 1; index < progress.length; index += 1) {
			expect(progress[index].length).toBeGreaterThanOrEqual(progress[index - 1].length);
		}
		expect(get(store).messages.at(-1)?.content).toBe(words.join(''));
	});

	it('given a duplicated done frame and frames after it, when they arrive in one chunk, then the turn is applied once and the later frames are ignored', async () => {
		const { store, fetcher } = build();
		const turns = [
			{ role: 'user', content: 'q', seq: 0, prev: '', sig: 's0' },
			{ role: 'assistant', content: 'a', seq: 1, prev: 's0', sig: 's1' }
		];
		fetcher
			.mockResolvedValueOnce(
				sseResponse(
					bodyOfChunks([
						frame('done', doneData({ message: 'a', sessionToken: 'tok', turns })) +
							frame('done', doneData({ message: 'again', sessionToken: 'tok', turns })) +
							frame('error', errorData()) +
							frame('delta', { text: 'late' })
					])
				)
			)
			.mockResolvedValueOnce(sseResponse(bodyOfChunks([frame('done', doneData())])));

		await store.sendMessage('q');
		await store.sendMessage('next');

		expect(get(store).messages.filter((m) => m.role === 'assistant')).toHaveLength(2);
		expect(get(store).error).toBeNull();
		expect(sentBody(fetcher, 1).history).toStrictEqual(turns);
	});

	it('given nothing after an error frame, when later frames follow it in one chunk, then only the error applies', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			sseResponse(
				bodyOfChunks([
					frame('error', errorData({ code: 'RATE_LIMITED', status: 429 })) +
						frame('done', doneData({ message: 'ghost' }))
				])
			)
		);

		await store.sendMessage('q');

		expect(get(store).error?.code).toBe('RATE_LIMITED');
		expect(get(store).messages.map((m) => m.role)).toStrictEqual(['user']);
	});

	it('given a request in flight, when retry or submitHumanProof is called, then no second request starts', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));

		const sending = store.sendMessage('q');
		await store.retry();
		await store.submitHumanProof('proof');
		source.push(frame('done', doneData()));
		await sending;

		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it('given a full exchange under fake timers, when it completes without advancing time, then the store needed no timer', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			sseResponse(
				bodyOfChunks([frame('meta', {}), frame('delta', { text: 'a' }), frame('done', doneData())])
			)
		);

		await store.sendMessage('q');

		expect(get(store).messages.at(-1)?.content).toBe('Final answer');
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('createStreamChatStore atomic snapshots', () => {
	it('given a completed exchange, when every snapshot is checked, then the done snapshot carries the final text, counter, session, announcement and idle phase together', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			sseResponse(
				bodyOfChunks([
					frame('meta', { sessionToken: 'tok', remaining: 5 }),
					frame('delta', { text: 'par' }),
					frame('done', doneData({ message: 'final', remaining: 4, sessionToken: 'tok' }))
				])
			)
		);
		const recorder = record(store);

		await store.sendMessage('q');

		const doneIndex = recorder.snapshots.findIndex((s) => s.messages.at(-1)?.content === 'final');
		expect(doneIndex).toBeGreaterThan(-1);
		expect(recorder.snapshots[doneIndex]).toMatchObject({
			phase: 'idle',
			isLoading: false,
			remaining: 4,
			hasSession: true,
			announcement: 'final'
		});
		expect(recorder.snapshots.slice(0, doneIndex).every((s) => s.announcement === '')).toBe(true);
		expect(recorder.snapshots.flatMap(assertConsistent)).toStrictEqual([]);
	});

	it('given seeded random exchanges with random chunking, cancels, new sends and closed streams, when every snapshot is checked, then each is consistent and every assistant message is a final answer', async () => {
		for (let seed = 1; seed <= 30; seed += 1) {
			const random = seeded(seed);
			const { store, fetcher } = build();
			const finals = new Set<string>();
			fetcher.mockImplementation(async () => {
				const parts = [frame('meta', { remaining: 1 + Math.floor(random() * 9) })];
				for (let index = 0; index < Math.floor(random() * 4); index += 1) {
					parts.push(frame('delta', { text: `d${index} ` }));
					if (random() < 0.3) parts.push(frame('tool', { name: 't', ok: random() < 0.5 }));
				}
				const ending = random();
				if (ending < 0.5) {
					const message = `final-${seed}-${finals.size}`;
					finals.add(message);
					parts.push(frame('done', doneData({ message })));
				} else if (ending < 0.7) {
					parts.push(frame('error', errorData({ code: 'RATE_LIMITED', status: 429 })));
				}
				const sizes = Array.from({ length: 6 }, () => 1 + Math.floor(random() * 40));
				return sseResponse(bodyOfChunks(splitBytes(bytes(parts.join('')), sizes)));
			});
			const recorder = record(store);

			const sends: Promise<void>[] = [];
			for (let step = 0; step < 6; step += 1) {
				const action = random();
				if (action < 0.6) sends.push(store.sendMessage(`m${step}`));
				else if (action < 0.8) store.cancel();
				else sends.push(store.retry());
				await tick(Math.floor(random() * 3));
			}
			await Promise.all(sends);
			await tick();

			expect(recorder.snapshots.flatMap(assertConsistent), `seed ${seed}`).toStrictEqual([]);
			const end = get(store);
			expect(end.phase, `seed ${seed}`).toBe('idle');
			for (const message of end.messages) {
				expect(message.streaming ?? false).toBe(false);
				if (message.role === 'assistant')
					expect(finals.has(message.content), `seed ${seed}`).toBe(true);
			}
		}
	});
});
