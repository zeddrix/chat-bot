import { describe, expect, it } from 'vitest';
import { createBm25Retriever } from '../../../lib/retrieval/bm25.js';
import { computeCorpusVersion } from '../../../lib/retrieval/version.js';
import type { Chunk } from '../../../lib/retrieval/types.js';

function chunk(id: string, text: string, extra: Partial<Chunk> = {}): Chunk {
	return { id, documentId: id.split('#')[0] ?? id, title: 'T', headings: ['H'], text, ...extra };
}

const BASE: Chunk[] = [
	chunk('a#0', 'alpha text', { url: 'https://help.example.test/a' }),
	chunk('b#0', 'beta text')
];

describe('computeCorpusVersion', () => {
	it('given chunks and a config, when hashed, then a 64 character lowercase hex digest comes back', async () => {
		expect(await computeCorpusVersion(BASE, { k1: 1.2 })).toMatch(/^[0-9a-f]{64}$/);
		expect(await computeCorpusVersion([])).toMatch(/^[0-9a-f]{64}$/);
	});

	it('given a fixed corpus and config, when hashed, then the digest is the pinned golden value so it is identical across runs and machines', async () => {
		const golden = await computeCorpusVersion(
			[
				{ id: 'doc#0', documentId: 'doc', title: 'Doc', headings: ['A', 'B'], text: 'Hello wörld' },
				{
					id: 'doc#1',
					documentId: 'doc',
					title: 'Doc',
					headings: [],
					text: 'second',
					url: 'https://x.test/'
				}
			],
			{ algorithm: 'bm25', k1: 1.2, stopwords: ['a', 'the'], boosts: { title: 2, body: 1 } }
		);

		expect(golden).toBe('e4f47b4b3fcff42f7978407c0951601d868af45ec481a66f4c46028ca6d8af09');
	});

	it('given equal input built twice with different object key order, when hashed, then the digests are equal', async () => {
		const copy = BASE.map((item) => JSON.parse(JSON.stringify(item)) as Chunk);
		const reordered: Chunk[] = BASE.map((item) => ({
			text: item.text,
			headings: [...item.headings],
			...(item.url ? { url: item.url } : {}),
			title: item.title,
			documentId: item.documentId,
			id: item.id
		}));

		const first = await computeCorpusVersion(BASE, { b: 0.75, k1: 1.2, nested: { y: 2, x: 1 } });

		expect(await computeCorpusVersion(copy, { k1: 1.2, nested: { x: 1, y: 2 }, b: 0.75 })).toBe(
			first
		);
		expect(
			await computeCorpusVersion(reordered, { nested: { x: 1, y: 2 }, k1: 1.2, b: 0.75 })
		).toBe(first);
		expect(
			await computeCorpusVersion(BASE, {
				b: 0.75,
				k1: 1.2,
				nested: { y: 2, x: 1 },
				gone: undefined
			})
		).toBe(first);
	});

	it('given any single chunk field changed, when hashed, then the digest changes', async () => {
		const base = await computeCorpusVersion(BASE);
		const edits: Array<Partial<Chunk>> = [
			{ id: 'a#9' },
			{ documentId: 'other' },
			{ title: 'T2' },
			{ headings: ['H', 'More'] },
			{ headings: [] },
			{ text: 'alpha text!' },
			{ url: 'https://help.example.test/b' },
			{ url: undefined }
		];

		const seen = new Set<string>([base]);
		for (const edit of edits) {
			const changed = [{ ...(BASE[0] as Chunk), ...edit }, BASE[1] as Chunk];
			const digest = await computeCorpusVersion(changed);
			expect(digest, JSON.stringify(edit)).not.toBe(base);
			seen.add(digest);
		}
		expect(seen.size).toBe(edits.length + 1);
	});

	it('given chunks added, removed or reordered, when hashed, then the digest changes', async () => {
		const base = await computeCorpusVersion(BASE);

		expect(await computeCorpusVersion([BASE[0] as Chunk])).not.toBe(base);
		expect(await computeCorpusVersion([...BASE, chunk('c#0', 'gamma')])).not.toBe(base);
		expect(await computeCorpusVersion([BASE[1] as Chunk, BASE[0] as Chunk])).not.toBe(base);
	});

	it('given text moved across field boundaries, when hashed, then the digests differ', async () => {
		const one = await computeCorpusVersion([chunk('a#0', 'b', { title: 'ca' })]);
		const two = await computeCorpusVersion([chunk('a#0', 'ab', { title: 'c' })]);
		const split = await computeCorpusVersion([chunk('a#0', 'a'), chunk('b#0', 'b')]);
		const joined = await computeCorpusVersion([chunk('a#0', 'ab')]);

		expect(one).not.toBe(two);
		expect(split).not.toBe(joined);
	});

	it('given only line endings or Unicode composition differ, when hashed, then the digests are equal because chunks are normalized first', async () => {
		const lf = await computeCorpusVersion([chunk('a#0', 'line one\nline two café')]);
		const odd = await computeCorpusVersion([chunk('a#0', 'line one\r\nline two café')]);

		expect(odd).toBe(lf);
	});

	it('given any config value changed, when hashed, then the digest changes', async () => {
		const base = await computeCorpusVersion(BASE, { k1: 1.2, stopwords: ['a'], nested: { x: 1 } });

		expect(
			await computeCorpusVersion(BASE, { k1: 1.3, stopwords: ['a'], nested: { x: 1 } })
		).not.toBe(base);
		expect(
			await computeCorpusVersion(BASE, { k1: 1.2, stopwords: ['a', 'b'], nested: { x: 1 } })
		).not.toBe(base);
		expect(
			await computeCorpusVersion(BASE, { k1: 1.2, stopwords: ['a'], nested: { x: 2 } })
		).not.toBe(base);
		expect(
			await computeCorpusVersion(BASE, { k1: 1.2, stopwords: ['a'], nested: { x: 1 }, extra: true })
		).not.toBe(base);
		expect(await computeCorpusVersion(BASE)).not.toBe(base);
	});

	it('given a config with an own __proto__ key, when hashed, then it is part of the digest and nothing throws', async () => {
		const config = JSON.parse('{"__proto__": {"x": 1}, "k1": 1}') as unknown;

		const withKey = await computeCorpusVersion(BASE, config);

		expect(withKey).toMatch(/^[0-9a-f]{64}$/);
		expect(withKey).not.toBe(await computeCorpusVersion(BASE, { k1: 1 }));
	});

	it('given config holding a Date, a Map or a class instance, when hashed, then it rejects with a TypeError', async () => {
		class Settings {
			k1 = 1;
		}

		await expect(computeCorpusVersion(BASE, { when: new Date(0) })).rejects.toBeInstanceOf(
			TypeError
		);
		await expect(computeCorpusVersion(BASE, { map: new Map() })).rejects.toBeInstanceOf(TypeError);
		await expect(computeCorpusVersion(BASE, new Settings())).rejects.toBeInstanceOf(TypeError);
	});

	it('given config that cannot be serialized, when hashed, then it rejects with a TypeError', async () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;

		await expect(computeCorpusVersion(BASE, { fn: () => 1 })).rejects.toBeInstanceOf(TypeError);
		await expect(computeCorpusVersion(BASE, { big: 1n })).rejects.toBeInstanceOf(TypeError);
		await expect(computeCorpusVersion(BASE, { nan: Number.NaN })).rejects.toBeInstanceOf(TypeError);
		await expect(computeCorpusVersion(BASE, cyclic)).rejects.toBeInstanceOf(TypeError);
		await expect(computeCorpusVersion('nope' as unknown as Chunk[])).rejects.toBeInstanceOf(
			TypeError
		);
	});
});

describe('Bm25Retriever.version', () => {
	it('given two retrievers built from equal input, when their versions are read, then they are equal and calling retrieve changes nothing', async () => {
		const a = createBm25Retriever(BASE);
		const b = createBm25Retriever(BASE.map((item) => ({ ...item, headings: [...item.headings] })));

		const before = await a.version();
		await a.retrieve('alpha');

		expect(await a.version()).toBe(before);
		expect(await b.version()).toBe(before);
	});

	it('given a chunk changed, when the version is read, then it changes', async () => {
		const base = await createBm25Retriever(BASE).version();

		expect(
			await createBm25Retriever([chunk('a#0', 'alpha text edited'), BASE[1] as Chunk]).version()
		).not.toBe(base);
		expect(await createBm25Retriever([BASE[0] as Chunk]).version()).not.toBe(base);
	});

	it('given any retriever option changed, when the version is read, then it changes, and stopword order does not matter', async () => {
		const base = await createBm25Retriever(BASE, { stopwords: ['a', 'b'] }).version();
		const variants = [
			{ k1: 1.5 },
			{ b: 0.5 },
			{ stopwords: ['a', 'b', 'c'] },
			{ synonyms: { x: ['y'] } },
			{ synonymScope: 'query' as const },
			{ fieldBoosts: { title: 3 } },
			{ foldDiacritics: true },
			{ defaultLimit: 4 },
			{ maxLimit: 10 },
			{ maxQueryChars: 100 }
		];

		for (const variant of variants) {
			expect(
				await createBm25Retriever(BASE, { stopwords: ['a', 'b'], ...variant }).version(),
				JSON.stringify(variant)
			).not.toBe(base);
		}
		expect(await createBm25Retriever(BASE, { stopwords: ['b', 'a', 'a'] }).version()).toBe(base);
	});

	it('given explicit defaults, when the version is read, then it equals the version with no options', async () => {
		const plain = await createBm25Retriever(BASE).version();
		const explicit = await createBm25Retriever(BASE, {
			k1: 1.2,
			b: 0.75,
			defaultLimit: 5,
			maxLimit: 20,
			synonymScope: 'both',
			foldDiacritics: false,
			fieldBoosts: { title: 2, headings: 2, body: 1 }
		}).version();

		expect(explicit).toBe(plain);
	});
});
