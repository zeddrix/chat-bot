import type { GenerateInput, GenerateResult } from '../core/types.js';
import type {
	AnswerCache,
	AnswerCacheEvent,
	AnswerCacheKeyInput,
	AnswerCacheOptions,
	CloudflareAnswerCacheOptions,
	GenerateFunction,
	MemoryAnswerCache,
	MemoryAnswerCacheOptions
} from './types.js';
import { isRecord, sha256Hex, takeCodePoints, throwIfAborted } from './util.js';

const DEFAULT_QUESTION_CHARS = 300;
const DEFAULT_NAMESPACE = 'answer';
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_KEY_BASE = 'https://chat-bot-answer-cache.invalid';

interface Flight {
	promise: Promise<GenerateResult>;
	controller: AbortController | null;
	waiters: number;
}

export function normalizeQuestion(text: string, maxChars: number = DEFAULT_QUESTION_CHARS): string {
	const normalized = text
		.normalize('NFKC')
		.replace(/\p{Extended_Pictographic}/gu, '')
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	return takeCodePoints(normalized, maxChars).trimEnd();
}

function checkTtl(ttlMs: unknown): number {
	if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
		throw new TypeError('ttlMs must be a positive finite number');
	}
	return ttlMs;
}

function checkEntry(key: unknown, value: unknown): void {
	if (typeof key !== 'string' || !key) throw new TypeError('cache keys must be non-empty strings');
	if (typeof value !== 'string') throw new TypeError('cached answers must be strings');
}

export async function buildAnswerCacheKey(input: AnswerCacheKeyInput): Promise<string> {
	if (!isRecord(input) || typeof input.question !== 'string') {
		throw new TypeError('a cache key needs a question string');
	}
	if (typeof input.corpusVersion !== 'string') {
		throw new TypeError('a cache key needs a corpus version string');
	}
	for (const optional of [input.configVersion, input.variant, input.namespace]) {
		if (optional !== undefined && typeof optional !== 'string') {
			throw new TypeError('configVersion, variant and namespace must be strings');
		}
	}
	const question = normalizeQuestion(
		input.question,
		input.maxQuestionChars ?? Number.POSITIVE_INFINITY
	);
	if (!question) throw new TypeError('the question has nothing left after normalizing');
	const digest = await sha256Hex(
		JSON.stringify([question, input.corpusVersion, input.configVersion ?? '', input.variant ?? ''])
	);
	return `${input.namespace || DEFAULT_NAMESPACE}/${digest}`;
}

export function createMemoryAnswerCache(options: MemoryAnswerCacheOptions = {}): MemoryAnswerCache {
	const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
	if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
		throw new TypeError('maxEntries must be a positive integer');
	}
	const now = options.now ?? Date.now;
	const entries = new Map<string, { value: string; expiresAt: number }>();

	const purgeExpired = () => {
		const current = now();
		for (const [key, entry] of entries) {
			if (current >= entry.expiresAt) entries.delete(key);
		}
	};

	return {
		get(key) {
			const entry = entries.get(key);
			if (!entry) return undefined;
			if (now() >= entry.expiresAt) {
				entries.delete(key);
				return undefined;
			}
			entries.delete(key);
			entries.set(key, entry);
			return entry.value;
		},
		set(key, value, ttlMs) {
			checkEntry(key, value);
			const ttl = checkTtl(ttlMs);
			entries.delete(key);
			entries.set(key, { value, expiresAt: now() + ttl });
			if (entries.size > maxEntries) purgeExpired();
			while (entries.size > maxEntries) {
				const oldest = entries.keys().next();
				if (oldest.done) break;
				entries.delete(oldest.value);
			}
		},
		size() {
			purgeExpired();
			return entries.size;
		},
		clear() {
			entries.clear();
		}
	};
}

export function createCloudflareAnswerCache(options: CloudflareAnswerCacheOptions): AnswerCache {
	const cache = options?.cache;
	if (!isRecord(cache) || typeof cache.match !== 'function' || typeof cache.put !== 'function') {
		throw new TypeError('createCloudflareAnswerCache needs a cache object with match and put');
	}
	const keyBase = (options.keyBase ?? DEFAULT_KEY_BASE).replace(/\/+$/, '');
	if (!/^https?:\/\//.test(keyBase)) throw new TypeError('keyBase must be an http or https URL');
	const urlFor = (key: string) => `${keyBase}/${encodeURIComponent(key)}`;
	return {
		async get(key) {
			const response = await cache.match(new Request(urlFor(key)));
			return response ? await response.text() : undefined;
		},
		async set(key, value, ttlMs) {
			checkEntry(key, value);
			const ttl = checkTtl(ttlMs);
			await cache.put(
				new Request(urlFor(key)),
				new Response(value, {
					headers: {
						'Cache-Control': `max-age=${Math.max(1, Math.ceil(ttl / 1000))}`,
						'Content-Type': 'text/plain; charset=utf-8'
					}
				})
			);
		}
	};
}

export function withAnswerCache(
	generate: GenerateFunction,
	options: AnswerCacheOptions
): (input: GenerateInput) => Promise<GenerateResult> {
	if (typeof generate !== 'function')
		throw new TypeError('withAnswerCache needs a generate function');
	if (!isRecord(options)) throw new TypeError('withAnswerCache needs options');
	const { cache, corpusVersion } = options;
	if (!isRecord(cache) || typeof cache.get !== 'function' || typeof cache.set !== 'function') {
		throw new TypeError('withAnswerCache needs a cache with get and set');
	}
	const ttlMs = checkTtl(options.ttlMs);
	if (typeof corpusVersion !== 'string' && typeof corpusVersion !== 'function') {
		throw new TypeError('corpusVersion must be a string or a function');
	}
	const inflight = new Map<string, Flight>();

	const emit = (event: AnswerCacheEvent) => {
		try {
			const pending = options.onEvent?.(event);
			if (pending && typeof pending.then === 'function') pending.then(undefined, () => undefined);
		} catch {
			return;
		}
	};

	const shouldStore = (input: GenerateInput, result: GenerateResult): boolean => {
		try {
			if (options.shouldCache) return options.shouldCache(input, result) === true;
			return typeof result.text === 'string' && result.text.trim().length > 0;
		} catch {
			return false;
		}
	};

	const answer = async (
		key: string,
		input: GenerateInput,
		flightSignal: AbortSignal | undefined
	): Promise<GenerateResult> => {
		let cached: string | undefined;
		try {
			const value = await cache.get(key);
			cached = typeof value === 'string' ? value : undefined;
		} catch {
			emit({ kind: 'error', op: 'get' });
		}
		if (cached !== undefined) {
			emit({ kind: 'hit' });
			return { text: cached };
		}
		emit({ kind: 'miss' });
		throwIfAborted(flightSignal);
		const result = await generate(input);
		if (!flightSignal?.aborted && shouldStore(input, result)) {
			try {
				await cache.set(key, result.text, ttlMs);
				emit({ kind: 'stored' });
			} catch {
				emit({ kind: 'error', op: 'set' });
			}
		}
		return result;
	};

	const waitFor = (key: string, flight: Flight, signal: AbortSignal | undefined) => {
		if (!signal) return flight.promise;
		return new Promise<GenerateResult>((resolve, reject) => {
			let settled = false;
			const onAbort = () => {
				if (settled) return;
				settled = true;
				flight.waiters -= 1;
				if (flight.waiters === 0 && flight.controller) {
					if (inflight.get(key) === flight) inflight.delete(key);
					flight.controller.abort(signal.reason);
				}
				reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
			};
			signal.addEventListener('abort', onAbort, { once: true });
			flight.promise.then(
				(value) => {
					if (settled) return;
					settled = true;
					signal.removeEventListener('abort', onAbort);
					resolve(value);
				},
				(error: unknown) => {
					if (settled) return;
					settled = true;
					signal.removeEventListener('abort', onAbort);
					reject(error);
				}
			);
		});
	};

	return async (input) => {
		const signal = input.signal;
		throwIfAborted(signal);
		if (input.history.length > 0 && options.cacheFollowUps !== true) {
			emit({ kind: 'bypass' });
			return generate(input);
		}
		if (!normalizeQuestion(input.userMessage, Number.POSITIVE_INFINITY)) {
			emit({ kind: 'bypass' });
			return generate(input);
		}
		let key: string;
		try {
			const version = typeof corpusVersion === 'function' ? await corpusVersion() : corpusVersion;
			key = await buildAnswerCacheKey({
				question: input.userMessage,
				corpusVersion: version,
				...(options.configVersion !== undefined ? { configVersion: options.configVersion } : {}),
				...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
				...(options.maxQuestionChars !== undefined
					? { maxQuestionChars: options.maxQuestionChars }
					: {}),
				...(options.variant ? { variant: options.variant(input) } : {})
			});
		} catch {
			emit({ kind: 'error', op: 'version' });
			return generate(input);
		}
		throwIfAborted(signal);
		const existing = inflight.get(key);
		if (existing) {
			existing.waiters += 1;
			emit({ kind: 'coalesced' });
			return { ...(await waitFor(key, existing, signal)) };
		}
		const controller = signal ? new AbortController() : null;
		const flight: Flight = {
			promise: answer(
				key,
				controller ? { ...input, signal: controller.signal } : input,
				controller?.signal
			),
			controller,
			waiters: 1
		};
		inflight.set(key, flight);
		const release = () => {
			if (inflight.get(key) === flight) inflight.delete(key);
		};
		flight.promise.then(release, release);
		return { ...(await waitFor(key, flight, signal)) };
	};
}
