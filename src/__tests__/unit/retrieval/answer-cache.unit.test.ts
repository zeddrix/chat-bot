import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	buildAnswerCacheKey,
	createCloudflareAnswerCache,
	createMemoryAnswerCache,
	normalizeQuestion,
	withAnswerCache
} from '../../../lib/retrieval/answer-cache.js';
import type { GenerateInput, GenerateResult } from '../../../lib/core/types.js';
import type { AnswerCache, AnswerCacheEvent, CacheLike } from '../../../lib/retrieval/types.js';

const T0 = Date.UTC(2026, 11, 19, 12, 0, 0);

function clock(start = T0) {
	let current = start;
	return {
		now: () => current,
		advance(ms: number) {
			current += ms;
		}
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function input(question: string, history: GenerateInput['history'] = []): GenerateInput {
	return {
		messages: [...history, { role: 'user', content: question }],
		userMessage: question,
		history,
		documents: [],
		ctx: { userId: 'u1' }
	};
}

function fakeGenerate(prefix = 'answer') {
	return vi.fn(async (item: GenerateInput): Promise<GenerateResult> => ({
		text: `${prefix}: ${item.userMessage}`,
		inputTokens: 11,
		outputTokens: 4
	}));
}

describe('normalizeQuestion', () => {
	it('given case, punctuation, emoji and spacing differences, when normalized, then equal questions collapse to the same text', () => {
		const forms = [
			'How do I cancel?',
			'  how   DO i cancel!!! 🙂 ',
			'HOW, do I (cancel)',
			'how do i cancel'
		];

		for (const form of forms) expect(normalizeQuestion(form)).toBe('how do i cancel');
	});

	it('given compatibility characters and accents, when normalized, then NFKC applies and accents are kept', () => {
		expect(normalizeQuestion('ＣＡＮＣＥＬ ﬁle café')).toBe('cancel file café');
	});

	it('given a long question, when normalized, then it is cut by code points at the cap and never through an emoji letter', () => {
		expect(normalizeQuestion('a'.repeat(500))).toHaveLength(300);
		expect(normalizeQuestion('word '.repeat(100), 12)).toBe('word word wo');
		expect(Array.from(normalizeQuestion('𝒜'.repeat(20), 5))).toHaveLength(5);
		expect(normalizeQuestion('𝒜'.repeat(20), 5)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	});

	it('given an emoji inside a word, when normalized, then it is removed without splitting the word', () => {
		expect(normalizeQuestion('can🙂cel')).toBe('cancel');
		expect(normalizeQuestion('can 🙂 cel')).toBe('can cel');
	});

	it('given only symbols or nothing, when normalized, then the result is empty', () => {
		expect(normalizeQuestion('')).toBe('');
		expect(normalizeQuestion('🙂🙂 ???')).toBe('');
	});
});

describe('buildAnswerCacheKey', () => {
	const base = { question: 'How do I cancel?', corpusVersion: 'c1', configVersion: 'p1' };

	it('given equivalent questions, when keyed, then the key is identical and is a namespace plus a SHA-256 hex digest', async () => {
		const key = await buildAnswerCacheKey(base);

		expect(key).toMatch(/^answer\/[0-9a-f]{64}$/);
		expect(await buildAnswerCacheKey({ ...base, question: '  how do i CANCEL ' })).toBe(key);
	});

	it('given a different question, corpus version, config version, variant or namespace, when keyed, then the key differs', async () => {
		const key = await buildAnswerCacheKey(base);

		expect(await buildAnswerCacheKey({ ...base, question: 'How do I pay?' })).not.toBe(key);
		expect(await buildAnswerCacheKey({ ...base, corpusVersion: 'c2' })).not.toBe(key);
		expect(await buildAnswerCacheKey({ ...base, configVersion: 'p2' })).not.toBe(key);
		expect(await buildAnswerCacheKey({ ...base, variant: 'owner' })).not.toBe(key);
		expect((await buildAnswerCacheKey({ ...base, namespace: 'faq' })).startsWith('faq/')).toBe(
			true
		);
	});

	it('given values that would run together if joined naively, when keyed, then the keys still differ', async () => {
		const one = await buildAnswerCacheKey({
			question: 'a b',
			corpusVersion: 'c',
			configVersion: 'dx'
		});
		const two = await buildAnswerCacheKey({
			question: 'a b',
			corpusVersion: 'cd',
			configVersion: 'x'
		});
		const three = await buildAnswerCacheKey({
			question: 'a b c',
			corpusVersion: '',
			configVersion: 'dx'
		});

		expect(new Set([one, two, three]).size).toBe(3);
	});

	it('given a question with nothing left after normalizing, when keyed, then it rejects with a TypeError', async () => {
		await expect(buildAnswerCacheKey({ ...base, question: '🙂 ???' })).rejects.toBeInstanceOf(
			TypeError
		);
		await expect(
			buildAnswerCacheKey({ ...base, corpusVersion: 5 as unknown as string })
		).rejects.toBeInstanceOf(TypeError);
	});

	it('given no config version, when keyed, then it equals an empty config version', async () => {
		expect(await buildAnswerCacheKey({ question: 'q', corpusVersion: 'c' })).toBe(
			await buildAnswerCacheKey({ question: 'q', corpusVersion: 'c', configVersion: '' })
		);
	});

	it('given a fixed input, when keyed, then the key is the SHA-256 of the specified JSON array, computed here independently', async () => {
		const plain = createHash('sha256')
			.update(JSON.stringify(['how do i cancel', 'c1', 'p1', '']))
			.digest('hex');
		const tagged = createHash('sha256')
			.update(JSON.stringify(['how do i cancel', 'c1', 'p1', 'owner']))
			.digest('hex');

		expect(plain).toBe('393924e7b858cb056e7240980fb5dfd14fe942329ce01c14c53beeedbde244cc');
		expect(await buildAnswerCacheKey(base)).toBe(`answer/${plain}`);
		expect(await buildAnswerCacheKey({ ...base, variant: 'owner', namespace: 'faq' })).toBe(
			`faq/${tagged}`
		);
		expect(tagged).toBe('dde53fb1e4265df607f705ecdf3a913ef0808980ed9d437ac35abe47763ae642');
	});

	it('given values containing the delimiter used in the key, when keyed, then moving it between the corpus and config versions changes the key', async () => {
		const one = await buildAnswerCacheKey({
			question: 'q one',
			corpusVersion: 'c|d',
			configVersion: 'e'
		});
		const two = await buildAnswerCacheKey({
			question: 'q one',
			corpusVersion: 'c',
			configVersion: 'd|e'
		});
		const quoted = await buildAnswerCacheKey({
			question: 'q one',
			corpusVersion: 'c","d',
			configVersion: 'e'
		});

		expect(new Set([one, two, quoted]).size).toBe(3);
	});

	it('given an empty variant and no variant, when keyed, then the keys are equal and a real variant differs', async () => {
		const none = await buildAnswerCacheKey(base);

		expect(await buildAnswerCacheKey({ ...base, variant: '' })).toBe(none);
		expect(await buildAnswerCacheKey({ ...base, variant: 'x' })).not.toBe(none);
	});

	it('given two long questions that share their first 300 characters, when keyed, then the keys differ because the whole normalized question is hashed', async () => {
		const shared = 'word '.repeat(70);
		const first = await buildAnswerCacheKey({ ...base, question: `${shared} refund policy` });
		const second = await buildAnswerCacheKey({ ...base, question: `${shared} shipping times` });

		expect(first).not.toBe(second);
		expect(await buildAnswerCacheKey({ ...base, question: `${shared} refund policy` })).toBe(first);
		expect(
			await buildAnswerCacheKey({
				...base,
				question: `${shared} refund policy`,
				maxQuestionChars: 300
			})
		).toBe(
			await buildAnswerCacheKey({
				...base,
				question: `${shared} shipping times`,
				maxQuestionChars: 300
			})
		);
	});
});

describe('createMemoryAnswerCache', () => {
	it('given a stored answer, when read, then it comes back and a missing key is undefined', () => {
		const cache = createMemoryAnswerCache();

		cache.set('k', 'value', 1000);

		expect(cache.get('k')).toBe('value');
		expect(cache.get('missing')).toBeUndefined();
	});

	it('given a time to live, when read around its boundary, then it is valid until exactly the end and gone from then on', () => {
		const time = clock();
		const cache = createMemoryAnswerCache({ now: time.now });
		cache.set('k', 'value', 1000);

		time.advance(999);
		expect(cache.get('k')).toBe('value');
		time.advance(1);
		expect(cache.get('k')).toBeUndefined();
		time.advance(5000);
		expect(cache.get('k')).toBeUndefined();
		expect(cache.size()).toBe(0);
	});

	it('given an entry set again, when read, then the value and the time to live are replaced', () => {
		const time = clock();
		const cache = createMemoryAnswerCache({ now: time.now });
		cache.set('k', 'one', 1000);
		time.advance(900);

		cache.set('k', 'two', 1000);
		time.advance(900);

		expect(cache.get('k')).toBe('two');
		expect(cache.size()).toBe(1);
	});

	it('given more entries than the bound, when set, then the least recently used live entry is evicted and a read counts as use', () => {
		const cache = createMemoryAnswerCache({ maxEntries: 3 });
		cache.set('a', '1', 10_000);
		cache.set('b', '2', 10_000);
		cache.set('c', '3', 10_000);
		expect(cache.get('a')).toBe('1');

		cache.set('d', '4', 10_000);

		expect(cache.size()).toBe(3);
		expect(cache.get('b')).toBeUndefined();
		expect(['a', 'c', 'd'].map((key) => cache.get(key))).toStrictEqual(['1', '3', '4']);
	});

	it('given expired entries when full, when set, then the expired ones go before any live one', () => {
		const time = clock();
		const cache = createMemoryAnswerCache({ maxEntries: 3, now: time.now });
		cache.set('old', '1', 100);
		cache.set('b', '2', 10_000);
		cache.set('c', '3', 10_000);
		time.advance(100);

		cache.set('d', '4', 10_000);

		expect(cache.size()).toBe(3);
		expect(['b', 'c', 'd'].map((key) => cache.get(key))).toStrictEqual(['2', '3', '4']);
	});

	it('given a full cache whose oldest entry is live and a newer one expired, when set, then the expired entry goes first and the live oldest stays', () => {
		const time = clock();
		const cache = createMemoryAnswerCache({ maxEntries: 3, now: time.now });
		cache.set('live-oldest', '1', 10_000);
		cache.set('short', '2', 100);
		cache.set('c', '3', 10_000);
		time.advance(100);

		cache.set('d', '4', 10_000);

		expect(cache.size()).toBe(3);
		expect(['live-oldest', 'c', 'd'].map((key) => cache.get(key))).toStrictEqual(['1', '3', '4']);
		expect(cache.get('short')).toBeUndefined();
	});

	it('given clear, when called, then everything is gone', () => {
		const cache = createMemoryAnswerCache();
		cache.set('a', '1', 1000);

		cache.clear();

		expect(cache.size()).toBe(0);
		expect(cache.get('a')).toBeUndefined();
	});

	it('given bad arguments, when used, then it throws a TypeError', () => {
		const cache = createMemoryAnswerCache();

		for (const ttl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5' as unknown as number]) {
			expect(() => cache.set('k', 'v', ttl), String(ttl)).toThrow(TypeError);
		}
		expect(() => cache.set('', 'v', 100)).toThrow(TypeError);
		expect(() => cache.set('k', 5 as unknown as string, 100)).toThrow(TypeError);
		for (const maxEntries of [0, -1, 1.5, Number.NaN]) {
			expect(() => createMemoryAnswerCache({ maxEntries }), String(maxEntries)).toThrow(TypeError);
		}
	});

	it('given a very long time to live, when set, then it is accepted and does not wrap or expire early', () => {
		const time = clock();
		const cache = createMemoryAnswerCache({ now: time.now });

		cache.set('k', 'v', 2 ** 40);
		time.advance(2 ** 31);

		expect(cache.get('k')).toBe('v');
	});

	it('given no options, when more than the default bound is inserted, then it keeps at most 500 entries and drops the oldest', () => {
		const cache = createMemoryAnswerCache();

		for (let i = 0; i <= 500; i += 1) cache.set(`key-${i}`, `value-${i}`, 60_000);

		expect(cache.size()).toBe(500);
		expect(cache.get('key-0')).toBeUndefined();
		expect(cache.get('key-1')).toBe('value-1');
		expect(cache.get('key-500')).toBe('value-500');
	});

	it('given keys named like Object prototype members, when stored and read, then they behave like any other key', () => {
		const cache = createMemoryAnswerCache();
		const names = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'];

		expect(names.map((name) => cache.get(name))).toStrictEqual(names.map(() => undefined));
		for (const name of names) cache.set(name, `value of ${name}`, 1000);

		expect(names.map((name) => cache.get(name))).toStrictEqual(
			names.map((name) => `value of ${name}`)
		);
		expect(cache.size()).toBe(5);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});

describe('createCloudflareAnswerCache', () => {
	function fakeCache(time: ReturnType<typeof clock>) {
		const store = new Map<string, { body: string; expiresAt: number }>();
		const puts: Array<{ url: string; method: string; cacheControl: string | null }> = [];
		const cache: CacheLike = {
			async match(request) {
				const hit = store.get(request.url);
				if (!hit || time.now() >= hit.expiresAt) return undefined;
				return new Response(hit.body);
			},
			async put(request, response) {
				const control = response.headers.get('Cache-Control');
				const seconds = Number(/max-age=(\d+)/.exec(control ?? '')?.[1] ?? 0);
				puts.push({ url: request.url, method: request.method, cacheControl: control });
				store.set(request.url, {
					body: await response.text(),
					expiresAt: time.now() + seconds * 1000
				});
			}
		};
		return { cache, puts, store };
	}

	afterEach(() => {
		Reflect.deleteProperty(globalThis, 'caches');
	});

	it('given an injected cache, when an answer is stored and read, then it comes back through GET requests on the key base', async () => {
		const time = clock();
		const fake = fakeCache(time);
		const answers = createCloudflareAnswerCache({
			cache: fake.cache,
			keyBase: 'https://cache.example.test/answers'
		});

		await answers.set('answer/abc', 'Hello world', 60_000);

		expect(await answers.get('answer/abc')).toBe('Hello world');
		expect(await answers.get('answer/other')).toBeUndefined();
		expect(fake.puts).toStrictEqual([
			{
				url: 'https://cache.example.test/answers/answer%2Fabc',
				method: 'GET',
				cacheControl: 'max-age=60'
			}
		]);
	});

	it('given a time to live that is not whole seconds, when stored, then it rounds up to at least one second', async () => {
		const fake = fakeCache(clock());
		const answers = createCloudflareAnswerCache({ cache: fake.cache });

		await answers.set('a', 'x', 1);
		await answers.set('b', 'x', 90_500);
		await answers.set('c', 'x', 1000);

		expect(fake.puts.map((put) => put.cacheControl)).toStrictEqual([
			'max-age=1',
			'max-age=91',
			'max-age=1'
		]);
	});

	it('given the platform expires the entry, when read after the time to live, then it is a miss', async () => {
		const time = clock();
		const answers = createCloudflareAnswerCache({ cache: fakeCache(time).cache });
		await answers.set('k', 'v', 5000);

		time.advance(4999);
		expect(await answers.get('k')).toBe('v');
		time.advance(1);
		expect(await answers.get('k')).toBeUndefined();
	});

	it('given awkward keys and an empty answer, when stored and read, then they round trip', async () => {
		const answers = createCloudflareAnswerCache({ cache: fakeCache(clock()).cache });

		await answers.set('ns/ключ ?x=1#frag', '', 1000);

		expect(await answers.get('ns/ключ ?x=1#frag')).toBe('');
	});

	it('given no cache object or a bad one, when created, then it throws a TypeError and never reaches for a global', () => {
		Object.defineProperty(globalThis, 'caches', {
			configurable: true,
			get() {
				throw new Error('global caches must not be touched');
			}
		});

		expect(() => createCloudflareAnswerCache({} as unknown as { cache: CacheLike })).toThrow(
			TypeError
		);
		expect(() =>
			createCloudflareAnswerCache({ cache: { match: 1 } as unknown as CacheLike })
		).toThrow(TypeError);
		expect(() => createCloudflareAnswerCache({ cache: fakeCache(clock()).cache })).not.toThrow();
		expect(() =>
			createCloudflareAnswerCache({ cache: fakeCache(clock()).cache, keyBase: 'ftp://x' })
		).toThrow(TypeError);
	});

	it('given a cache that throws, when used, then the failure reaches the caller unchanged', async () => {
		const failing: CacheLike = {
			async match() {
				throw new Error('edge down');
			},
			async put() {
				throw new Error('edge full');
			}
		};
		const answers = createCloudflareAnswerCache({ cache: failing });

		await expect(answers.get('k')).rejects.toThrow('edge down');
		await expect(answers.set('k', 'v', 1000)).rejects.toThrow('edge full');
	});

	it('given bad arguments, when stored, then it throws a TypeError', async () => {
		const answers = createCloudflareAnswerCache({ cache: fakeCache(clock()).cache });

		await expect(answers.set('k', 'v', 0)).rejects.toBeInstanceOf(TypeError);
		await expect(answers.set('', 'v', 1000)).rejects.toBeInstanceOf(TypeError);
		await expect(answers.set('k', 5 as unknown as string, 1000)).rejects.toBeInstanceOf(TypeError);
	});
});

describe('withAnswerCache', () => {
	function setup(options: Partial<Parameters<typeof withAnswerCache>[1]> = {}) {
		const time = clock();
		const cache = createMemoryAnswerCache({ now: time.now });
		const generate = fakeGenerate();
		const events: AnswerCacheEvent[] = [];
		const wrapped = withAnswerCache(generate, {
			cache,
			ttlMs: 60_000,
			corpusVersion: 'corpus-1',
			configVersion: 'config-1',
			onEvent: (event) => {
				events.push(event);
			},
			...options
		});
		return { time, cache, generate, events, wrapped };
	}

	it('given a first question, when answered twice in different spellings, then the provider runs once and the second answer comes from the cache', async () => {
		const { generate, wrapped } = setup();

		const first = await wrapped(input('How do I cancel?'));
		const second = await wrapped(input('  how do i CANCEL!! '));

		expect(first).toStrictEqual({
			text: 'answer: How do I cancel?',
			inputTokens: 11,
			outputTokens: 4
		});
		expect(second).toStrictEqual({ text: 'answer: How do I cancel?' });
		expect(generate).toHaveBeenCalledTimes(1);
	});

	it('given hits and misses, when events are reported, then they carry only kinds and operations and never question or answer text', async () => {
		const { events, wrapped } = setup();

		await wrapped(input('secret question about plans'));
		await wrapped(input('secret question about plans'));

		expect(events.map((event) => event.kind)).toStrictEqual(['miss', 'stored', 'hit']);
		const text = JSON.stringify(events);
		expect(text).not.toContain('secret');
		expect(text).not.toContain('answer:');
		expect(text).not.toContain('corpus-1');
	});

	it('given a follow-up turn with history, when answered, then the cache is bypassed unless follow-ups are enabled', async () => {
		const history = [
			{ role: 'user' as const, content: 'hello' },
			{ role: 'assistant' as const, content: 'hi' }
		];
		const { generate, cache, events, wrapped } = setup();

		await wrapped(input('and the price?', history));
		await wrapped(input('and the price?', history));

		expect(generate).toHaveBeenCalledTimes(2);
		expect(cache.size()).toBe(0);
		expect(events.map((event) => event.kind)).toStrictEqual(['bypass', 'bypass']);

		const enabled = setup({ cacheFollowUps: true });
		await enabled.wrapped(input('and the price?', history));
		await enabled.wrapped(input('and the price?', history.slice(0, 2)));
		expect(enabled.generate).toHaveBeenCalledTimes(1);
	});

	it('given a variant hook, when two audiences ask the same question, then each gets its own cached answer', async () => {
		const generate = fakeGenerate();
		const wrapped = withAnswerCache(generate, {
			cache: createMemoryAnswerCache(),
			ttlMs: 60_000,
			corpusVersion: 'c',
			variant: (item) => String(item.ctx.userId)
		});

		await wrapped({ ...input('same question'), ctx: { userId: 'owner' } });
		await wrapped({ ...input('same question'), ctx: { userId: 'guest' } });
		await wrapped({ ...input('same question'), ctx: { userId: 'owner' } });

		expect(generate).toHaveBeenCalledTimes(2);
	});

	it('given the time to live, when asked just before and exactly at its end, then the answer is cached until the boundary and generated again after it', async () => {
		const { time, generate, wrapped } = setup({ ttlMs: 60_000 });
		await wrapped(input('hours?'));

		time.advance(59_999);
		await wrapped(input('hours?'));
		expect(generate).toHaveBeenCalledTimes(1);

		time.advance(1);
		await wrapped(input('hours?'));
		expect(generate).toHaveBeenCalledTimes(2);

		await wrapped(input('hours?'));
		expect(generate).toHaveBeenCalledTimes(2);
	});

	it('given the corpus version changes, when the same question is asked, then the old answer is never served and the old version still has its own entry', async () => {
		let version = 'v1';
		const { generate, wrapped } = setup({ corpusVersion: () => version });
		await wrapped(input('refund policy?'));

		version = 'v2';
		const afterChange = await wrapped(input('refund policy?'));
		version = 'v1';
		const back = await wrapped(input('refund policy?'));

		expect(afterChange.text).toBe('answer: refund policy?');
		expect(generate).toHaveBeenCalledTimes(2);
		expect(back).toStrictEqual({ text: 'answer: refund policy?' });
	});

	it('given the config version changes, when the same question is asked, then it is a miss', async () => {
		const cache = createMemoryAnswerCache();
		const generate = fakeGenerate();
		const first = withAnswerCache(generate, {
			cache,
			ttlMs: 60_000,
			corpusVersion: 'c',
			configVersion: 'prompt-1'
		});
		const second = withAnswerCache(generate, {
			cache,
			ttlMs: 60_000,
			corpusVersion: 'c',
			configVersion: 'prompt-2'
		});

		await first(input('q one'));
		await second(input('q one'));
		await first(input('q one'));

		expect(generate).toHaveBeenCalledTimes(2);
	});

	it('given a corpus version read asynchronously, when asked, then it is awaited once per call', async () => {
		const corpusVersion = vi.fn(async () => 'async-version');
		const { generate, wrapped } = setup({ corpusVersion });

		await wrapped(input('q one'));
		await wrapped(input('q one'));

		expect(corpusVersion).toHaveBeenCalledTimes(2);
		expect(generate).toHaveBeenCalledTimes(1);
	});

	it('given many concurrent identical questions, when asked together, then one provider call serves them all and every caller gets its own result object', async () => {
		const gate = deferred<GenerateResult>();
		const generate = vi.fn(async () => gate.promise);
		const events: AnswerCacheEvent[] = [];
		const wrapped = withAnswerCache(generate, {
			cache: createMemoryAnswerCache(),
			ttlMs: 60_000,
			corpusVersion: 'c',
			onEvent: (event) => {
				events.push(event);
			}
		});

		const pending = Array.from({ length: 25 }, (_, i) =>
			wrapped(input(i % 2 ? 'How do I cancel?' : 'how do i cancel'))
		);
		await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
		gate.resolve({ text: 'the answer', inputTokens: 3 });
		const results = await Promise.all(pending);

		expect(generate).toHaveBeenCalledTimes(1);
		for (const result of results)
			expect(result).toStrictEqual({ text: 'the answer', inputTokens: 3 });
		expect(new Set(results).size).toBe(25);
		expect(events.filter((event) => event.kind === 'miss')).toHaveLength(1);
		expect(events.filter((event) => event.kind === 'coalesced')).toHaveLength(24);
		const after = await wrapped(input('how do i cancel'));
		expect(after).toStrictEqual({ text: 'the answer' });
		expect(generate).toHaveBeenCalledTimes(1);
	});

	it('given a slow asynchronous cache read, when identical questions arrive meanwhile, then they share one read and one provider call', async () => {
		const read = deferred<string | undefined>();
		const store = new Map<string, string>();
		const cache: AnswerCache = {
			get: vi.fn(async (key: string) => {
				const value = await read.promise;
				return value ?? store.get(key);
			}),
			set: vi.fn(async (key: string, value: string) => {
				store.set(key, value);
			})
		};
		const generate = fakeGenerate();
		const wrapped = withAnswerCache(generate, { cache, ttlMs: 1000, corpusVersion: 'c' });

		const pending = Array.from({ length: 10 }, () => wrapped(input('same thing')));
		await vi.waitFor(() => expect(cache.get).toHaveBeenCalledTimes(1));
		read.resolve(undefined);
		await Promise.all(pending);

		expect(cache.get).toHaveBeenCalledTimes(1);
		expect(cache.set).toHaveBeenCalledTimes(1);
		expect(generate).toHaveBeenCalledTimes(1);
	});

	it('given different questions asked together, when answered, then each runs on its own', async () => {
		const { generate, wrapped } = setup();

		await Promise.all([wrapped(input('first question')), wrapped(input('second question'))]);

		expect(generate).toHaveBeenCalledTimes(2);
	});

	it('given the provider fails, when callers wait on the same flight, then all of them fail with that error, nothing is stored and a retry runs the provider again', async () => {
		const gate = deferred<GenerateResult>();
		let calls = 0;
		const generate = vi.fn(async (item: GenerateInput) => {
			calls += 1;
			if (calls === 1) return gate.promise;
			return { text: `second try: ${item.userMessage}` };
		});
		const cache = createMemoryAnswerCache();
		const wrapped = withAnswerCache(generate, { cache, ttlMs: 60_000, corpusVersion: 'c' });

		const pending = [
			wrapped(input('flaky question')),
			wrapped(input('flaky question')),
			wrapped(input('flaky question'))
		];
		await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
		const failure = new Error('provider down');
		gate.reject(failure);
		const settled = await Promise.allSettled(pending);

		for (const outcome of settled) {
			expect(outcome.status).toBe('rejected');
			expect((outcome as PromiseRejectedResult).reason).toBe(failure);
		}
		expect(cache.size()).toBe(0);
		const retry = await wrapped(input('flaky question'));
		expect(retry.text).toBe('second try: flaky question');
		expect(await wrapped(input('flaky question'))).toStrictEqual({
			text: 'second try: flaky question'
		});
		expect(generate).toHaveBeenCalledTimes(2);
	});

	it('given a cache that throws on read or write, when asked, then the answer still comes from the provider and an error event names the operation only', async () => {
		const events: AnswerCacheEvent[] = [];
		const cache: AnswerCache = {
			get: () => {
				throw new Error('boom read with secret text');
			},
			set: async () => {
				throw new Error('boom write');
			}
		};
		const generate = fakeGenerate();
		const wrapped = withAnswerCache(generate, {
			cache,
			ttlMs: 1000,
			corpusVersion: 'c',
			onEvent: (event) => {
				events.push(event);
			}
		});

		const result = await wrapped(input('question under failure'));

		expect(result.text).toBe('answer: question under failure');
		expect(events.filter((event) => event.kind === 'error').map((event) => event.op)).toStrictEqual(
			['get', 'set']
		);
		expect(JSON.stringify(events)).not.toContain('secret');
	});

	it('given a cache that returns something other than a string, when read, then it counts as a miss', async () => {
		const cache = {
			get: () => 42,
			set: vi.fn()
		} as unknown as AnswerCache;
		const generate = fakeGenerate();
		const wrapped = withAnswerCache(generate, { cache, ttlMs: 1000, corpusVersion: 'c' });

		expect((await wrapped(input('q one'))).text).toBe('answer: q one');
		expect(generate).toHaveBeenCalledTimes(1);
	});

	it('given a corpus version source that throws, when asked, then the cache is skipped and the provider answers', async () => {
		const { generate, cache, events, wrapped } = setup({
			corpusVersion: () => {
				throw new Error('version unavailable');
			}
		});

		const result = await wrapped(input('q one'));

		expect(result.text).toBe('answer: q one');
		expect(generate).toHaveBeenCalledTimes(1);
		expect(cache.size()).toBe(0);
		expect(events.map((event) => [event.kind, event.op])).toStrictEqual([['error', 'version']]);
	});

	it('given a corpus version source that throws for every concurrent caller, when asked together, then each caller is answered by the provider, nothing is cached and a retry after recovery works', async () => {
		let broken = true;
		const { generate, cache, events, wrapped } = setup({
			corpusVersion: () => {
				if (broken) throw new Error('version unavailable');
				return 'recovered';
			}
		});

		const results = await Promise.all(
			Array.from({ length: 5 }, () => wrapped(input('same question')))
		);

		expect(results.map((result) => result.text)).toStrictEqual(
			Array.from({ length: 5 }, () => 'answer: same question')
		);
		expect(generate).toHaveBeenCalledTimes(5);
		expect(cache.size()).toBe(0);
		expect(events.every((event) => event.kind === 'error' && event.op === 'version')).toBe(true);
		broken = false;
		await wrapped(input('same question'));
		await wrapped(input('same question'));
		expect(generate).toHaveBeenCalledTimes(6);
		expect(cache.size()).toBe(1);
	});

	it('given a flight already in progress, when a later caller cannot read the corpus version, then that caller is answered by the provider and the flight still completes and caches', async () => {
		const gate = deferred<GenerateResult>();
		let calls = 0;
		const generate = vi.fn(async (item: GenerateInput) => {
			calls += 1;
			if (calls === 1) return gate.promise;
			return { text: `direct: ${item.userMessage}` };
		});
		let reads = 0;
		const cache = createMemoryAnswerCache();
		const wrapped = withAnswerCache(generate, {
			cache,
			ttlMs: 60_000,
			corpusVersion: () => {
				reads += 1;
				if (reads === 2) throw new Error('version unavailable');
				return 'c';
			}
		});

		const first = wrapped(input('busy question'));
		await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
		const second = await wrapped(input('busy question'));
		gate.resolve({ text: 'first answer' });
		const settled = await first;

		expect(second.text).toBe('direct: busy question');
		expect(settled.text).toBe('first answer');
		expect(cache.size()).toBe(1);
		expect((await wrapped(input('busy question'))).text).toBe('first answer');
		expect(generate).toHaveBeenCalledTimes(2);
	});

	it('given a question with nothing to normalize, when asked, then the cache is not touched', async () => {
		const { generate, cache, events, wrapped } = setup();

		await wrapped(input('🙂🙂 ???'));
		await wrapped(input('🙂🙂 ???'));

		expect(generate).toHaveBeenCalledTimes(2);
		expect(cache.size()).toBe(0);
		expect(events.map((event) => event.kind)).toStrictEqual(['bypass', 'bypass']);
	});

	it('given an empty answer or a shouldCache hook that declines, when answered, then nothing is stored', async () => {
		const empty = setup();
		empty.generate.mockResolvedValue({ text: '   ' });
		await empty.wrapped(input('q one'));
		expect(empty.cache.size()).toBe(0);

		const declined = setup({ shouldCache: (_item, result) => !result.text.includes('sorry') });
		declined.generate.mockResolvedValue({ text: 'sorry, I cannot help' });
		await declined.wrapped(input('q two'));
		expect(declined.cache.size()).toBe(0);
		expect(declined.events.map((event) => event.kind)).not.toContain('stored');
	});

	it('given an event sink that throws, rejects or re-enters, when asked, then the answer is unaffected and nothing deadlocks', async () => {
		const generate = fakeGenerate();
		const cache = createMemoryAnswerCache();
		const nested: Array<Promise<GenerateResult>> = [];
		const wrapped: (item: GenerateInput) => Promise<GenerateResult> = withAnswerCache(generate, {
			cache,
			ttlMs: 60_000,
			corpusVersion: 'c',
			onEvent: (event) => {
				if (event.kind === 'miss') nested.push(wrapped(input('re-entrant question')));
				if (event.kind === 'stored') return Promise.reject(new Error('sink failed'));
				throw new Error('sink threw');
			}
		});

		const result = await wrapped(input('re-entrant question'));
		const reentered = await Promise.all(nested);

		expect(result.text).toBe('answer: re-entrant question');
		expect(reentered.map((item) => item.text)).toStrictEqual(['answer: re-entrant question']);
		expect(generate).toHaveBeenCalledTimes(1);
	});

	it('given repeated sequential calls, when the provider succeeded once, then retries are idempotent and return the stored answer', async () => {
		const { generate, wrapped } = setup();

		const answers: GenerateResult[] = [];
		for (let i = 0; i < 5; i += 1) answers.push(await wrapped(input('stable question')));

		expect(generate).toHaveBeenCalledTimes(1);
		expect(answers.slice(1).every((item) => item.text === answers[0]?.text)).toBe(true);
	});

	it('given the Cloudflare cache, when asked twice, then the second answer comes from the edge cache', async () => {
		const time = clock();
		const store = new Map<string, { body: string; expiresAt: number }>();
		const edge = createCloudflareAnswerCache({
			cache: {
				async match(request) {
					const hit = store.get(request.url);
					return hit && time.now() < hit.expiresAt ? new Response(hit.body) : undefined;
				},
				async put(request, response) {
					const seconds = Number(
						/max-age=(\d+)/.exec(response.headers.get('Cache-Control') ?? '')?.[1]
					);
					store.set(request.url, {
						body: await response.text(),
						expiresAt: time.now() + seconds * 1000
					});
				}
			}
		});
		const generate = fakeGenerate();
		const wrapped = withAnswerCache(generate, { cache: edge, ttlMs: 30_000, corpusVersion: 'c' });

		await wrapped(input('edge question'));
		await wrapped(input('edge question'));
		time.advance(30_000);
		await wrapped(input('edge question'));

		expect(generate).toHaveBeenCalledTimes(2);
	});

	it('given bad options, when created, then it throws a TypeError', () => {
		const cache = createMemoryAnswerCache();
		const generate = fakeGenerate();

		expect(() => withAnswerCache(generate, { ttlMs: 1000, corpusVersion: 'c' } as never)).toThrow(
			TypeError
		);
		expect(() => withAnswerCache(generate, { cache, ttlMs: 0, corpusVersion: 'c' })).toThrow(
			TypeError
		);
		expect(() => withAnswerCache(generate, { cache, ttlMs: 1000 } as never)).toThrow(TypeError);
		expect(() => withAnswerCache('x' as never, { cache, ttlMs: 1000, corpusVersion: 'c' })).toThrow(
			TypeError
		);
	});
});
