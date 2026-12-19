import { describe, expect, expectTypeOf, it } from 'vitest';
import {
	DEFAULT_BM25_B,
	DEFAULT_BM25_K1,
	createBm25Retriever,
	tokenize
} from '../../../lib/retrieval/bm25.js';
import type {
	Chunk,
	RetrievalHit,
	RetrieveOptions,
	Retriever
} from '../../../lib/retrieval/types.js';

function chunk(id: string, text: string, extra: Partial<Chunk> = {}): Chunk {
	const documentId = extra.documentId ?? id.split('#')[0] ?? id;
	return { id, documentId, title: '', headings: [], text, ...extra };
}

const CORPUS: Chunk[] = [
	chunk('billing#0', 'Invoices are sent monthly and payment is due in 30 days.', {
		title: 'Billing',
		headings: ['Invoices']
	}),
	chunk('billing#1', 'To cancel a subscription open the account page and press cancel.', {
		title: 'Billing',
		headings: ['Cancel a subscription']
	}),
	chunk('seating#0', 'Guests join the queue and wait for a table to be ready.', {
		title: 'Seating',
		headings: ['Queue']
	}),
	chunk('hours#0', 'The shop is open from nine to five every weekday.', { title: 'Opening hours' })
];

const IDF = (total: number, df: number) => Math.log(1 + (total - df + 0.5) / (df + 0.5));

describe('tokenize', () => {
	it('given mixed case, punctuation and digits, when tokenized, then lowercase letter and number runs come back', () => {
		expect(tokenize('Hello, World! Plan-B costs $5.99 (VAT incl.)')).toStrictEqual([
			'hello',
			'world',
			'plan',
			'b',
			'costs',
			'5',
			'99',
			'vat',
			'incl'
		]);
	});

	it('given compatibility forms, accents and full-width letters, when tokenized, then NFKC and lowercase make them comparable and accents are kept by default', () => {
		expect(tokenize('ﬁle ＦＵＬＬ Ünï Straße')).toStrictEqual(['file', 'full', 'ünï', 'straße']);
		expect(tokenize('Café')).toStrictEqual(['café']);
		expect(tokenize('Café')).toStrictEqual(['café']);
	});

	it('given foldDiacritics, when tokenized, then accents are stripped', () => {
		expect(tokenize('Café Ünï naïve', { foldDiacritics: true })).toStrictEqual([
			'cafe',
			'uni',
			'naive'
		]);
	});

	it('given empty, blank or symbol-only text, when tokenized, then nothing comes back', () => {
		expect(tokenize('')).toStrictEqual([]);
		expect(tokenize('  \n\t ')).toStrictEqual([]);
		expect(tokenize('!!! --- ???')).toStrictEqual([]);
	});

	it('given stopwords, when tokenized, then they are removed after normalization', () => {
		expect(tokenize('The Cat and THE Hat', { stopwords: ['the', 'AND'] })).toStrictEqual([
			'cat',
			'hat'
		]);
	});

	it('given non-Latin scripts, when tokenized, then letters are kept and never dropped as separators', () => {
		expect(tokenize('привет мир 你好')).toStrictEqual(['привет', 'мир', '你好']);
	});
});

describe('createBm25Retriever ranking', () => {
	it('given a corpus, when a question is asked, then the matching chunk ranks first and hits carry the documented fields', async () => {
		const retriever = createBm25Retriever(CORPUS);

		const hits = await retriever.retrieve('how do I cancel my subscription');

		expect(hits[0]).toMatchObject({
			id: 'billing#1',
			documentId: 'billing',
			title: 'Billing',
			headings: ['Cancel a subscription'],
			text: 'To cancel a subscription open the account page and press cancel.'
		});
		expect(typeof hits[0]?.score).toBe('number');
		expect(hits[0]?.score).toBeGreaterThan(0);
		expect(Object.keys(hits[0] as object).sort()).toStrictEqual(
			['documentId', 'headings', 'id', 'score', 'text', 'title'].sort()
		);
	});

	it('given a url on the chunk, when it is hit, then the hit carries the url', async () => {
		const retriever = createBm25Retriever([
			chunk('a#0', 'unique zebra text', { url: 'https://help.example.test/a' }),
			chunk('b#0', 'other words')
		]);

		const hits = await retriever.retrieve('zebra');

		expect(hits).toHaveLength(1);
		expect(hits[0]?.url).toBe('https://help.example.test/a');
		expect('url' in (hits[0] ?? {})).toBe(true);
		const plain = await retriever.retrieve('words');
		expect('url' in (plain[0] ?? {})).toBe(false);
	});

	it('given hits, when scores are read, then they are descending and positive and chunks with no matching term are absent', async () => {
		const retriever = createBm25Retriever(CORPUS);

		const hits = await retriever.retrieve('queue table cancel');

		expect(hits.map((hit) => hit.id).sort()).toStrictEqual(['billing#1', 'seating#0']);
		const scores = hits.map((hit) => hit.score);
		expect([...scores].sort((a, b) => b - a)).toStrictEqual(scores);
		for (const score of scores) expect(score).toBeGreaterThan(0);
	});

	it('given a hand-computed corpus, when scored, then the scores follow the BM25 formula with default k1 1.2 and b 0.75', async () => {
		const chunks = [
			chunk('a#0', 'apple pie'),
			chunk('b#0', 'apple apple banana'),
			chunk('c#0', 'cherry')
		];
		const retriever = createBm25Retriever(chunks);

		const hits = await retriever.retrieve('apple');

		const average = (2 + 3 + 1) / 3;
		const expectedFor = (tf: number, length: number) =>
			IDF(3, 2) * ((tf * 2.2) / (tf + 1.2 * (1 - 0.75 + 0.75 * (length / average))));
		expect(DEFAULT_BM25_K1).toBe(1.2);
		expect(DEFAULT_BM25_B).toBe(0.75);
		expect(hits.map((hit) => hit.id)).toStrictEqual(['b#0', 'a#0']);
		expect(hits[0]?.score).toBeCloseTo(expectedFor(2, 3), 12);
		expect(hits[1]?.score).toBeCloseTo(expectedFor(1, 2), 12);
	});

	it('given k1 and b options, when scored, then they change the saturation and length normalization', async () => {
		const chunks = [
			chunk('a#0', 'apple pie'),
			chunk('b#0', 'apple apple banana'),
			chunk('c#0', 'cherry')
		];

		const flat = await createBm25Retriever(chunks, { k1: 0, b: 0 }).retrieve('apple');
		const noLengthNorm = await createBm25Retriever(chunks, { b: 0 }).retrieve('apple');

		expect(flat[0]?.score).toBeCloseTo(IDF(3, 2), 12);
		expect(flat[1]?.score).toBeCloseTo(IDF(3, 2), 12);
		expect(noLengthNorm[0]?.score).toBeCloseTo(IDF(3, 2) * ((2 * 2.2) / (2 + 1.2)), 12);
		expect(noLengthNorm[1]?.score).toBeCloseTo(IDF(3, 2) * ((1 * 2.2) / (1 + 1.2)), 12);
	});

	it('given a repeated query term, when scored, then each occurrence adds its contribution', async () => {
		const retriever = createBm25Retriever([chunk('a#0', 'apple pie'), chunk('b#0', 'other')]);

		const once = await retriever.retrieve('apple');
		const twice = await retriever.retrieve('apple apple');

		expect(twice[0]?.score).toBeCloseTo((once[0]?.score ?? 0) * 2, 12);
	});

	it('given the term in the title or the heading, when ranked, then those fields outweigh the body by default and the boosts are configurable', async () => {
		const chunks = [
			chunk('body#0', 'refund details are listed here with other words', { title: 'Misc' }),
			chunk('head#0', 'other words only here and some more words', {
				title: 'Misc',
				headings: ['Refund']
			}),
			chunk('title#0', 'other words only here and some more words', { title: 'Refund' })
		];

		const defaults = await createBm25Retriever(chunks).retrieve('refund');
		const noHeadings = await createBm25Retriever(chunks, {
			fieldBoosts: { headings: 0, title: 1, body: 1 }
		}).retrieve('refund');
		const heavy = await createBm25Retriever(chunks, {
			fieldBoosts: { title: 5, headings: 1, body: 1 }
		}).retrieve('refund');

		expect(defaults[0]?.score).toBeGreaterThan(0);
		expect(
			defaults
				.map((hit) => hit.id)
				.slice(0, 2)
				.sort()
		).toStrictEqual(['head#0', 'title#0']);
		expect(noHeadings.map((hit) => hit.id)).not.toContain('head#0');
		expect(heavy[0]?.id).toBe('title#0');
	});

	it('given a document with no matching tokens at all, when asked about it, then nothing comes back', async () => {
		const retriever = createBm25Retriever(CORPUS);

		expect(await retriever.retrieve('zzzz qqqq')).toStrictEqual([]);
		expect(await retriever.retrieve('')).toStrictEqual([]);
		expect(await retriever.retrieve('   ')).toStrictEqual([]);
		expect(await retriever.retrieve('!!! ???')).toStrictEqual([]);
	});

	it('given an empty corpus, when asked, then nothing comes back and the version is still defined', async () => {
		const retriever = createBm25Retriever([]);

		expect(await retriever.retrieve('anything')).toStrictEqual([]);
		expect(retriever.size).toBe(0);
		expect(await retriever.version()).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe('createBm25Retriever text options', () => {
	it('given stopwords, when the query and chunks are indexed, then stopwords never match and an all-stopword query returns nothing', async () => {
		const chunks = [chunk('a#0', 'the cat sat'), chunk('b#0', 'the the the the dog')];
		const withStop = createBm25Retriever(chunks, { stopwords: ['the'] });
		const withoutStop = createBm25Retriever(chunks);

		expect(await withStop.retrieve('the')).toStrictEqual([]);
		expect((await withoutStop.retrieve('the')).map((hit) => hit.id)).toContain('b#0');
		expect((await withStop.retrieve('the dog')).map((hit) => hit.id)).toStrictEqual(['b#0']);
	});

	it('given a synonym map with the default scope, when the question uses the other word, then chunks using either word match', async () => {
		const chunks = [
			chunk('a#0', 'pay by card at the counter'),
			chunk('b#0', 'we are closed on sunday')
		];
		const retriever = createBm25Retriever(chunks, { synonyms: { bayad: ['pay', 'payment'] } });

		const hits = await retriever.retrieve('bayad');

		expect(hits.map((hit) => hit.id)).toStrictEqual(['a#0']);
	});

	it('given a synonym map, when the chunk uses the key and the question uses a synonym, then the default both-sides scope matches and the query-only scope does not', async () => {
		const chunks = [chunk('a#0', 'bayad ay sa counter'), chunk('b#0', 'unrelated text')];
		const synonyms = { bayad: ['payment'] };

		const both = await createBm25Retriever(chunks, { synonyms }).retrieve('payment');
		const queryOnly = await createBm25Retriever(chunks, {
			synonyms,
			synonymScope: 'query'
		}).retrieve('payment');

		expect(both.map((hit) => hit.id)).toStrictEqual(['a#0']);
		expect(queryOnly).toStrictEqual([]);
	});

	it('given a synonym map, when the synonyms are matched, then they add to the query terms in order like repeated terms', async () => {
		const chunks = [chunk('a#0', 'cancel plan'), chunk('b#0', 'other')];
		const plain = await createBm25Retriever(chunks).retrieve('cancel');
		const expanded = await createBm25Retriever(chunks, {
			synonyms: { kanselahin: ['cancel'] },
			synonymScope: 'query'
		}).retrieve('kanselahin');

		expect(expanded[0]?.score).toBeCloseTo(plain[0]?.score ?? 0, 12);
	});

	it('given synonym keys or values with odd casing and multiple words, when indexed, then keys must be one token and values are tokenized', async () => {
		const retriever = createBm25Retriever([chunk('a#0', 'seat reservation info')], {
			synonyms: { Upuan: ['Seat Reservation'] },
			synonymScope: 'query'
		});

		expect((await retriever.retrieve('UPUAN')).map((hit) => hit.id)).toStrictEqual(['a#0']);
		expect(() => createBm25Retriever([], { synonyms: { 'two words': ['x'] } })).toThrow(TypeError);
		expect(() => createBm25Retriever([], { synonyms: { '': ['x'] } })).toThrow(TypeError);
		expect(() => createBm25Retriever([], { synonyms: { a: 'b' as unknown as string[] } })).toThrow(
			TypeError
		);
	});

	it('given foldDiacritics, when a question lacks the accents, then accented chunks still match', async () => {
		const chunks = [chunk('a#0', 'visitez le café ce soir')];

		expect(await createBm25Retriever(chunks).retrieve('cafe')).toStrictEqual([]);
		expect(
			(await createBm25Retriever(chunks, { foldDiacritics: true }).retrieve('CAFE')).map(
				(hit) => hit.id
			)
		).toStrictEqual(['a#0']);
	});
});

describe('createBm25Retriever bounds and determinism', () => {
	it('given equal scores, when ranked, then ties break by document id and then by input position and never by input shuffle of different documents', async () => {
		const forward = [
			chunk('zeta#0', 'same words here', { documentId: 'zeta' }),
			chunk('alpha#0', 'same words here', { documentId: 'alpha' }),
			chunk('alpha#1', 'same words here', { documentId: 'alpha' }),
			chunk('mid#0', 'same words here', { documentId: 'mid' })
		];
		const shuffled = [forward[3], forward[2], forward[0], forward[1]] as Chunk[];

		const ids = async (chunks: Chunk[]) =>
			(await createBm25Retriever(chunks).retrieve('same words')).map((hit) => hit.id);

		expect(await ids(forward)).toStrictEqual(['alpha#0', 'alpha#1', 'mid#0', 'zeta#0']);
		expect(await ids(shuffled)).toStrictEqual(['alpha#1', 'alpha#0', 'mid#0', 'zeta#0']);
	});

	it('given repeated and concurrent identical queries, when asked, then every answer is identical', async () => {
		const retriever = createBm25Retriever(CORPUS);
		const other = createBm25Retriever(
			CORPUS.map((item) => ({ ...item, headings: [...item.headings] }))
		);

		const answers = await Promise.all(
			Array.from({ length: 8 }, () => retriever.retrieve('cancel the subscription queue'))
		);
		const fresh = await other.retrieve('cancel the subscription queue');

		for (const answer of answers) expect(answer).toStrictEqual(answers[0]);
		expect(fresh).toStrictEqual(answers[0]);
	});

	it('given no limit, when asked, then five hits at most come back, and a limit and the hard maximum apply', async () => {
		const many = Array.from({ length: 40 }, (_, i) =>
			chunk(`d${String(i).padStart(2, '0')}#0`, 'common term')
		);
		const retriever = createBm25Retriever(many);

		expect(await retriever.retrieve('common')).toHaveLength(5);
		expect(await retriever.retrieve('common', { limit: 2 })).toHaveLength(2);
		expect(await retriever.retrieve('common', { limit: 1000 })).toHaveLength(20);
		const custom = createBm25Retriever(many, { defaultLimit: 3, maxLimit: 7 });
		expect(await custom.retrieve('common')).toHaveLength(3);
		expect(await custom.retrieve('common', { limit: 50 })).toHaveLength(7);
	});

	it('given a limit that is zero, negative, fractional or not a number, when asked, then it rejects with a TypeError', async () => {
		const retriever = createBm25Retriever(CORPUS);

		for (const limit of [
			0,
			-1,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			'3' as unknown as number
		]) {
			await expect(retriever.retrieve('cancel', { limit }), String(limit)).rejects.toBeInstanceOf(
				TypeError
			);
		}
	});

	it('given a query longer than the cap, when asked, then only the first code points count and a giant query still answers', async () => {
		const retriever = createBm25Retriever([chunk('a#0', 'needle text'), chunk('b#0', 'haystack')], {
			maxQueryChars: 20
		});

		expect(
			(await retriever.retrieve(`${'x '.repeat(10)}needle`)).map((hit) => hit.id)
		).toStrictEqual([]);
		expect(
			(await retriever.retrieve(`needle ${'x '.repeat(50)}`)).map((hit) => hit.id)
		).toStrictEqual(['a#0']);
		const wide = createBm25Retriever([chunk('a#0', 'needle text')]);
		const huge = `needle ${'word '.repeat(400_000)}`;
		expect((await wide.retrieve(huge)).map((hit) => hit.id)).toStrictEqual(['a#0']);
		const cut = createBm25Retriever([chunk('a#0', '😀 tail')], { maxQueryChars: 6 });
		expect(await cut.retrieve('😀😀 tail')).toStrictEqual([]);
		expect((await cut.retrieve('😀 tail')).map((hit) => hit.id)).toStrictEqual(['a#0']);
	}, 20_000);

	it('given queries and chunk text made of Object prototype member names, when asked with and without synonyms and stopwords, then normal results come back and nothing throws', async () => {
		const words = 'constructor __proto__ toString hasOwnProperty valueOf prototype';
		const chunks = [
			chunk('a#0', `${words} appear in this text`, {
				documentId: '__proto__',
				title: 'constructor'
			}),
			chunk('b#0', 'plain words only')
		];
		const options: Array<Record<string, unknown>> = [
			{},
			{ synonyms: { constructor: ['builder'], toString: ['text'] } },
			{ synonyms: { constructor: ['builder'] }, synonymScope: 'query' },
			{ stopwords: ['constructor', 'hasOwnProperty'] }
		];

		for (const option of options) {
			const retriever = createBm25Retriever(chunks, option);
			for (const query of [
				'constructor',
				'__proto__',
				'toString',
				'hasOwnProperty',
				'valueOf',
				words
			]) {
				const hits = await retriever.retrieve(query);
				expect(hits.length, `${JSON.stringify(option)} ${query}`).toBeLessThanOrEqual(1);
				for (const hit of hits) expect(hit.id).toBe('a#0');
			}
			expect((await retriever.retrieve('proto')).map((hit) => hit.id)).toStrictEqual(['a#0']);
			expect(await retriever.version()).toMatch(/^[0-9a-f]{64}$/);
		}
		expect(tokenize('constructor __proto__ toString')).toStrictEqual([
			'constructor',
			'proto',
			'tostring'
		]);
		expect(({} as Record<string, unknown>).builder).toBeUndefined();
	});

	it('given a synonym map with an own __proto__ key, when created, then it works as the single word proto without touching any prototype', async () => {
		const synonyms = JSON.parse(
			'{"__proto__": ["prototype"], "constructor": ["builder"]}'
		) as Record<string, string[]>;
		const retriever = createBm25Retriever([chunk('a#0', 'the builder and the prototype')], {
			synonyms,
			synonymScope: 'query'
		});

		expect((await retriever.retrieve('__proto__')).map((hit) => hit.id)).toStrictEqual(['a#0']);
		expect((await retriever.retrieve('constructor')).map((hit) => hit.id)).toStrictEqual(['a#0']);
		expect(Object.getPrototypeOf(synonyms)).not.toBeNull();
		expect(({} as Record<string, unknown>).prototype).toBeUndefined();
	});

	it('given the default query cap, when a needle sits before or after the 500th code point, then only the early one is matched', async () => {
		const retriever = createBm25Retriever([chunk('a#0', 'needle text'), chunk('b#0', 'haystack')]);

		const early = `${'x '.repeat(247)}needle`;
		const late = `${'x '.repeat(250)}needle`;

		expect(Array.from(early)).toHaveLength(500);
		expect(Array.from(late)).toHaveLength(506);
		expect((await retriever.retrieve(early)).map((hit) => hit.id)).toStrictEqual(['a#0']);
		expect(await retriever.retrieve(late)).toStrictEqual([]);
	});

	it('given the both-sides synonym scope, when scored, then the indexed synonym tokens raise tf and the document length exactly', async () => {
		const chunks = [chunk('a#0', 'bayad'), chunk('b#0', 'other')];
		const synonyms = { bayad: ['payment'] };

		const both = await createBm25Retriever(chunks, { synonyms }).retrieve('payment');
		const queryOnly = await createBm25Retriever(chunks, {
			synonyms,
			synonymScope: 'query'
		}).retrieve('bayad');

		const averageBoth = (2 + 1) / 2;
		const expectedBoth =
			IDF(2, 1) * ((1 * 2.2) / (1 + 1.2 * (1 - 0.75 + 0.75 * (2 / averageBoth))));
		const averageQuery = (1 + 1) / 2;
		const expectedQuery =
			IDF(2, 1) * ((1 * 2.2) / (1 + 1.2 * (1 - 0.75 + 0.75 * (1 / averageQuery))));
		expect(both[0]?.score).toBeCloseTo(expectedBoth, 12);
		expect(queryOnly[0]?.score).toBeCloseTo(expectedQuery, 12);
		expect(expectedBoth).not.toBeCloseTo(expectedQuery, 6);
	});

	it('given a field boost of zero, when scored, then that field adds no terms to the document frequency', async () => {
		const chunks = [chunk('a#0', 'refund'), chunk('b#0', 'unrelated', { headings: ['refund'] })];

		const hits = await createBm25Retriever(chunks, {
			fieldBoosts: { headings: 0 }
		}).retrieve('refund');

		expect(hits.map((hit) => hit.id)).toStrictEqual(['a#0']);
		const average = (1 + 1) / 2;
		expect(hits[0]?.score).toBeCloseTo(
			IDF(2, 1) * ((1 * 2.2) / (1 + 1.2 * (1 - 0.75 + 0.75 * (1 / average)))),
			12
		);
	});

	it('given an already aborted signal, when asked, then it rejects with the abort reason and scores nothing', async () => {
		const retriever = createBm25Retriever(CORPUS);
		const controller = new AbortController();
		controller.abort();

		await expect(retriever.retrieve('cancel', { signal: controller.signal })).rejects.toMatchObject(
			{
				name: 'AbortError'
			}
		);
		const reason = new Error('caller left');
		const custom = new AbortController();
		custom.abort(reason);
		await expect(retriever.retrieve('cancel', { signal: custom.signal })).rejects.toBe(reason);
	});

	it('given a signal aborted right after the call starts, when the answer is pending, then it rejects instead of returning hits', async () => {
		const retriever = createBm25Retriever(CORPUS);
		const controller = new AbortController();

		const pending = retriever.retrieve('cancel', { signal: controller.signal });
		controller.abort();

		await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
		expect(
			await retriever.retrieve('cancel', { signal: new AbortController().signal })
		).not.toHaveLength(0);
	});

	it('given returned hits, when a caller mutates them or the source chunks, then later answers and the version are unchanged', async () => {
		const source = CORPUS.map((item) => ({ ...item, headings: [...item.headings] }));
		const retriever = createBm25Retriever(source);
		const before = await retriever.retrieve('cancel subscription');
		const version = await retriever.version();

		const first = await retriever.retrieve('cancel subscription');
		first[0]!.text = 'tampered';
		first[0]!.headings.push('tampered');
		source[1]!.text = 'tampered at source';
		source[1]!.headings.push('tampered');

		expect(await retriever.retrieve('cancel subscription')).toStrictEqual(before);
		expect(await retriever.version()).toBe(version);
	});

	it('given duplicate chunk ids, a non-array or malformed chunks, when created, then it throws a TypeError', () => {
		expect(() => createBm25Retriever([chunk('a#0', 'x'), chunk('a#0', 'y')])).toThrow(TypeError);
		expect(() => createBm25Retriever('nope' as unknown as Chunk[])).toThrow(TypeError);
		expect(() => createBm25Retriever([{ id: 'a' } as unknown as Chunk])).toThrow(TypeError);
		expect(() => createBm25Retriever([chunk('', 'x')])).toThrow(TypeError);
		expect(() =>
			createBm25Retriever([chunk('a#0', 'x', { headings: [1] as unknown as string[] })])
		).toThrow(TypeError);
	});

	it('given bad options, when created, then it throws a TypeError', () => {
		const bad: Array<Record<string, unknown>> = [
			{ k1: -1 },
			{ k1: Number.NaN },
			{ b: -0.1 },
			{ b: 1.1 },
			{ defaultLimit: 0 },
			{ maxLimit: 0 },
			{ defaultLimit: 10, maxLimit: 5 },
			{ maxQueryChars: 0 },
			{ maxQueryChars: 1.5 },
			{ fieldBoosts: { title: -1 } },
			{ fieldBoosts: { body: Number.NaN } },
			{ synonymScope: 'docs' },
			{ stopwords: 'the' }
		];
		for (const options of bad) {
			expect(() => createBm25Retriever([], options), JSON.stringify(options)).toThrow(TypeError);
		}
	});

	it('given the retriever, when its shape is checked, then it implements the Retriever interface with a stable name, size and version', async () => {
		const retriever = createBm25Retriever(CORPUS);

		expectTypeOf(retriever).toMatchTypeOf<Retriever>();
		expectTypeOf<RetrieveOptions>().toEqualTypeOf<{ limit?: number; signal?: AbortSignal }>();
		expectTypeOf(retriever.retrieve).returns.resolves.toEqualTypeOf<RetrievalHit[]>();
		expect(retriever.name).toBe('bm25');
		expect(retriever.size).toBe(4);
		expect(await retriever.version()).toMatch(/^[0-9a-f]{64}$/);
	});
});
