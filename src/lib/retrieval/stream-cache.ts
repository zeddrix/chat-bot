import type { GenerateInput, GenerateResult, GenerateToolEvent } from '../core/types.js';
import type { ProviderStreamEvent } from '../providers/types.js';
import { buildAnswerCacheKey, normalizeQuestion } from './answer-cache.js';
import {
	closableStream,
	createStreamHandle,
	emitSafely,
	forwardStream,
	hitEvents,
	openStream,
	releaseStream,
	type GenerateStreamFunction
} from './stream-support.js';
import type { AnswerCacheEvent, AnswerCacheOptions } from './types.js';
import { isRecord, throwIfAborted } from './util.js';

const MAX_BUFFERED_CHARS = 262_144;
const MAX_BUFFERED_EVENTS = 100_000;

interface Member {
	input: GenerateInput;
	left: boolean;
	abort: { reason: unknown } | undefined;
	wake: (() => void) | undefined;
	detach: () => void;
}

interface Flight {
	log: ProviderStreamEvent[];
	status: 'running' | 'ended' | 'failed' | 'aborted';
	failure: { error: unknown } | undefined;
	members: Set<Member>;
	controller: AbortController;
	upstream: AsyncIterator<ProviderStreamEvent> | undefined;
}

function copyOf(event: ProviderStreamEvent): ProviderStreamEvent {
	return typeof event === 'object' && event !== null ? { ...event } : event;
}

function finiteCount(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function checkTtl(ttlMs: unknown): number {
	if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
		throw new TypeError('ttlMs must be a positive finite number');
	}
	return ttlMs;
}

export function withAnswerCacheStream(
	generateStream: GenerateStreamFunction,
	options: AnswerCacheOptions
): (input: GenerateInput) => AsyncIterableIterator<ProviderStreamEvent> {
	if (typeof generateStream !== 'function') {
		throw new TypeError('withAnswerCacheStream needs a generateStream function');
	}
	if (!isRecord(options)) throw new TypeError('withAnswerCacheStream needs options');
	const { cache, corpusVersion } = options;
	if (!isRecord(cache) || typeof cache.get !== 'function' || typeof cache.set !== 'function') {
		throw new TypeError('withAnswerCacheStream needs a cache with get and set');
	}
	const ttlMs = checkTtl(options.ttlMs);
	if (typeof corpusVersion !== 'string' && typeof corpusVersion !== 'function') {
		throw new TypeError('corpusVersion must be a string or a function');
	}
	const inflight = new Map<string, Flight>();

	const emit = (event: AnswerCacheEvent) => emitSafely(options.onEvent, event);

	const shouldStore = (input: GenerateInput, result: GenerateResult): boolean => {
		try {
			if (options.shouldCache) return options.shouldCache(input, result) === true;
			return typeof result.text === 'string' && result.text.trim().length > 0;
		} catch {
			return false;
		}
	};

	const notify = (flight: Flight) => {
		for (const member of flight.members) {
			const wake = member.wake;
			member.wake = undefined;
			wake?.();
		}
	};

	const settle = (key: string, flight: Flight, status: 'ended' | 'failed') => {
		if (flight.status !== 'running') return;
		flight.status = status;
		if (inflight.get(key) === flight) inflight.delete(key);
		notify(flight);
	};

	const leave = (key: string, flight: Flight, member: Member, reason: unknown) => {
		member.left = true;
		flight.members.delete(member);
		member.detach();
		const wake = member.wake;
		member.wake = undefined;
		wake?.();
		if (flight.members.size === 0 && flight.status === 'running') {
			flight.status = 'aborted';
			if (inflight.get(key) === flight) inflight.delete(key);
			flight.controller.abort(reason);
			releaseStream(flight.upstream);
		}
	};

	const join = (key: string, flight: Flight, input: GenerateInput): Member => {
		const signal = input.signal;
		const member: Member = {
			input,
			left: false,
			abort: undefined,
			wake: undefined,
			detach: () => undefined
		};
		flight.members.add(member);
		if (signal) {
			const onAbort = () => {
				const reason: unknown =
					signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
				member.abort = { reason };
				leave(key, flight, member, reason);
			};
			signal.addEventListener('abort', onAbort, { once: true });
			member.detach = () => signal.removeEventListener('abort', onAbort);
		}
		return member;
	};

	const run = async (key: string, flight: Flight, input: GenerateInput): Promise<void> => {
		const flightSignal = flight.controller.signal;
		const flightInput: GenerateInput = {
			...input,
			signal: flightSignal,
			onToolEvent: (event: GenerateToolEvent) => {
				for (const member of [...flight.members]) {
					try {
						member.input.onToolEvent?.(event);
					} catch {
						continue;
					}
				}
			}
		};
		const push = (event: ProviderStreamEvent) => {
			flight.log.push(event);
			notify(flight);
		};
		try {
			let cached: string | undefined;
			try {
				const value = await cache.get(key);
				cached = typeof value === 'string' ? value : undefined;
			} catch {
				emit({ kind: 'error', op: 'get' });
			}
			if (cached !== undefined) {
				emit({ kind: 'hit' });
				for (const event of hitEvents(cached, 'answer-cache')) flight.log.push(event);
				settle(key, flight, 'ended');
				return;
			}
			emit({ kind: 'miss' });
			throwIfAborted(flightSignal);
			const upstream = openStream(await generateStream(flightInput));
			flight.upstream = upstream;
			if (flight.status !== 'running') {
				releaseStream(upstream);
				return;
			}
			let text = '';
			let inputTokens: number | undefined;
			let outputTokens: number | undefined;
			for (;;) {
				const step = await upstream.next();
				if (flight.status !== 'running') return;
				if (step.done) {
					settle(key, flight, 'ended');
					return;
				}
				const event: unknown = step.value;
				if (isRecord(event) && event.type === 'delta' && typeof event.text === 'string') {
					text += event.text;
					if (text.length > MAX_BUFFERED_CHARS) {
						throw new RangeError('the stream output limit was reached');
					}
				} else if (isRecord(event) && event.type === 'usage') {
					inputTokens = finiteCount(event.inputTokens) ?? inputTokens;
					outputTokens = finiteCount(event.outputTokens) ?? outputTokens;
				}
				if (flight.log.length >= MAX_BUFFERED_EVENTS) {
					throw new RangeError('the stream event limit was reached');
				}
				if (isRecord(event) && event.type === 'done') {
					const result: GenerateResult = {
						text,
						...(inputTokens !== undefined ? { inputTokens } : {}),
						...(outputTokens !== undefined ? { outputTokens } : {}),
						...(typeof event.requests === 'number' ? { requests: event.requests } : {})
					};
					if (shouldStore(flightInput, result)) {
						try {
							await cache.set(key, text, ttlMs);
							emit({ kind: 'stored' });
						} catch {
							emit({ kind: 'error', op: 'set' });
						}
					}
					if (flight.status !== 'running') return;
					push(step.value);
					releaseStream(upstream);
					settle(key, flight, 'ended');
					return;
				}
				push(step.value);
			}
		} catch (error) {
			if (flight.status !== 'running') return;
			flight.failure = { error };
			releaseStream(flight.upstream);
			settle(key, flight, 'failed');
		}
	};

	const consume = async function* (
		key: string,
		flight: Flight,
		member: Member
	): AsyncGenerator<ProviderStreamEvent, void, undefined> {
		let cursor = 0;
		try {
			for (;;) {
				if (member.abort) throw member.abort.reason;
				if (member.left) return;
				if (cursor < flight.log.length) {
					const event = flight.log[cursor];
					cursor += 1;
					yield copyOf(event);
					continue;
				}
				if (flight.status === 'ended') return;
				if (flight.status === 'failed') throw flight.failure?.error;
				await new Promise<void>((resolve) => {
					member.wake = resolve;
				});
			}
		} finally {
			leave(key, flight, member, new DOMException('The stream was closed.', 'AbortError'));
		}
	};

	const keyFor = async (input: GenerateInput): Promise<string> => {
		const version = typeof corpusVersion === 'function' ? await corpusVersion() : corpusVersion;
		return buildAnswerCacheKey({
			question: input.userMessage,
			corpusVersion: version,
			...(options.configVersion !== undefined ? { configVersion: options.configVersion } : {}),
			...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
			...(options.maxQuestionChars !== undefined
				? { maxQuestionChars: options.maxQuestionChars }
				: {}),
			...(options.variant ? { variant: options.variant(input) } : {})
		});
	};

	return (input) => {
		const handle = createStreamHandle();
		async function* body(): AsyncGenerator<ProviderStreamEvent, void, undefined> {
			if (handle.isClosed()) return;
			const signal = input.signal;
			throwIfAborted(signal);
			if (
				(input.history.length > 0 && options.cacheFollowUps !== true) ||
				!normalizeQuestion(input.userMessage, Number.POSITIVE_INFINITY)
			) {
				emit({ kind: 'bypass' });
				yield* forwardStream(() => generateStream(input), handle);
				return;
			}
			let key: string;
			try {
				key = await keyFor(input);
			} catch {
				emit({ kind: 'error', op: 'version' });
				yield* forwardStream(() => generateStream(input), handle);
				return;
			}
			if (handle.isClosed()) return;
			throwIfAborted(signal);
			const existing = inflight.get(key);
			const flight: Flight = existing ?? {
				log: [],
				status: 'running',
				failure: undefined,
				members: new Set(),
				controller: new AbortController(),
				upstream: undefined
			};
			if (!existing) inflight.set(key, flight);
			const member = join(key, flight, input);
			handle.onClose(() =>
				leave(key, flight, member, new DOMException('The stream was closed.', 'AbortError'))
			);
			if (!existing) void run(key, flight, input);
			else emit({ kind: 'coalesced' });
			yield* consume(key, flight, member);
		}
		return closableStream(body(), handle);
	};
}
