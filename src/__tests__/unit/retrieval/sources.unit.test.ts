import { describe, expect, it, vi } from 'vitest';
import {
	createKnowledgeRetriever,
	loadKnowledgeChunks,
	markdownFilesSource,
	markdownSource,
	memorySource
} from '../../../lib/retrieval/sources.js';
import type { KnowledgeDocument, KnowledgeSource } from '../../../lib/retrieval/types.js';

const DOCS: KnowledgeDocument[] = [
	{
		id: 'billing',
		title: 'Billing',
		content: '# Plans\nPlans are monthly.',
		url: 'https://x.test/b'
	},
	{ id: 'hours', title: 'Opening hours', content: 'Open nine to five.' }
];

describe('memorySource', () => {
	it('given documents, when loaded, then copies come back in order and later edits to the input or the output change nothing', async () => {
		const input = DOCS.map((item) => ({ ...item }));
		const source = memorySource(input);

		const first = await source.load();
		input[0]!.content = 'changed at source';
		first[1]!.title = 'changed by caller';
		const second = await source.load();

		expect(second).toStrictEqual(DOCS);
		expect(first).not.toBe(second);
		expect(source.name).toBe('memory');
	});

	it('given an empty list, when loaded, then an empty list comes back', async () => {
		expect(await memorySource([]).load()).toStrictEqual([]);
	});

	it('given a duplicate id, a missing field or a non-array, when created, then it throws a TypeError', () => {
		expect(() =>
			memorySource([DOCS[0] as KnowledgeDocument, { ...(DOCS[0] as KnowledgeDocument) }])
		).toThrow(TypeError);
		expect(() => memorySource([{ id: 'a', title: 'A' } as unknown as KnowledgeDocument])).toThrow(
			TypeError
		);
		expect(() => memorySource([{ id: '', title: 'A', content: 'x' }])).toThrow(TypeError);
		expect(() => memorySource(null as unknown as KnowledgeDocument[])).toThrow(TypeError);
	});

	it('given an aborted signal, when loaded, then it rejects with the abort reason', async () => {
		const controller = new AbortController();
		controller.abort();

		await expect(memorySource(DOCS).load(controller.signal)).rejects.toMatchObject({
			name: 'AbortError'
		});
	});
});

describe('markdownSource', () => {
	it('given a markdown string with front matter, when loaded, then the title and url come from it and the front matter is not content', async () => {
		const source = markdownSource(
			'guide',
			'---\ntitle: "Setup guide"\nurl: https://help.example.test/setup\nother: ignored\n---\n# Heading\nBody text.'
		);

		expect(await source.load()).toStrictEqual([
			{
				id: 'guide',
				title: 'Setup guide',
				url: 'https://help.example.test/setup',
				content: '# Heading\nBody text.'
			}
		]);
	});

	it('given no front matter, when loaded, then the first top-level heading outside code is the title and the id is the last fallback', async () => {
		const withHeading = await markdownSource(
			'x',
			'```\n# not it\n```\n# Real title\n## Sub\ntext'
		).load();
		const noHeading = await markdownSource('docs/plain-file', 'only text').load();

		expect(withHeading[0]?.title).toBe('Real title');
		expect(noHeading[0]?.title).toBe('docs/plain-file');
	});

	it('given options, when loaded, then an explicit title and url win over the document', async () => {
		const [loaded] = await markdownSource('x', '---\ntitle: From file\n---\ntext', {
			title: 'Explicit',
			url: 'https://explicit.test/'
		}).load();

		expect(loaded).toMatchObject({ title: 'Explicit', url: 'https://explicit.test/' });
	});

	it('given an unterminated front matter, a CRLF document or a BOM, when loaded, then only a closed block is stripped and line endings and the BOM are tolerated', async () => {
		const unterminated = await markdownSource('a', '---\ntitle: Lost\nbody without end').load();
		const crlf = await markdownSource('b', '﻿---\r\ntitle: Win\r\n---\r\nbody').load();

		expect(unterminated[0]?.content).toContain('title: Lost');
		expect(unterminated[0]?.title).toBe('a');
		expect(crlf[0]).toMatchObject({ title: 'Win', content: 'body' });
	});

	it('given empty content or a bad id, when created, then empty content loads and a bad id throws a TypeError', async () => {
		expect((await markdownSource('e', '').load())[0]).toMatchObject({ id: 'e', content: '' });
		expect(() => markdownSource('', 'x')).toThrow(TypeError);
		expect(() => markdownSource('a', 5 as unknown as string)).toThrow(TypeError);
	});
});

describe('markdownFilesSource', () => {
	it('given a plain object of files, when loaded, then documents are sorted by path with ids from the path without the extension', async () => {
		const source = markdownFilesSource({
			'docs/zeta.md': '# Zeta\nlast',
			'docs/alpha.md': '---\ntitle: Alpha doc\n---\nfirst',
			'./top.mdx': 'root level'
		});

		const loaded = await source.load();

		expect(loaded.map((item) => [item.id, item.title])).toStrictEqual([
			['docs/alpha', 'Alpha doc'],
			['docs/zeta', 'Zeta'],
			['top', 'top']
		]);
		expect(source.name).toBe('markdown-files');
	});

	it('given a Map and an object with the same files in different order, when loaded, then the documents are identical', async () => {
		const entries: Array<[string, string]> = [
			['b.md', 'two'],
			['a.md', 'one']
		];

		const fromMap = await markdownFilesSource(new Map(entries)).load();
		const fromObject = await markdownFilesSource(Object.fromEntries([...entries].reverse())).load();

		expect(fromMap).toStrictEqual(fromObject);
		expect(fromMap.map((item) => item.id)).toStrictEqual(['a', 'b']);
	});

	it('given Windows separators and a leading dot slash, when loaded, then ids use forward slashes', async () => {
		const loaded = await markdownFilesSource({ '.\\docs\\guide.md': 'text' }).load();

		expect(loaded[0]?.id).toBe('docs/guide');
	});

	it('given a urlFor hook, when loaded, then each document gets the url it returns unless its front matter sets one', async () => {
		const loaded = await markdownFilesSource(
			{ 'a.md': 'one', 'b.md': '---\nurl: https://own.test/b\n---\ntwo', 'c.md': 'three' },
			{ urlFor: (path) => (path === 'c.md' ? undefined : `https://help.test/${path}`) }
		).load();

		expect(loaded.map((item) => item.url)).toStrictEqual([
			'https://help.test/a.md',
			'https://own.test/b',
			undefined
		]);
		expect('url' in (loaded[2] ?? {})).toBe(false);
	});

	it('given front matter and file names that look like Object prototype members, when loaded, then they are read as ordinary text and nothing throws', async () => {
		const loaded = await markdownFilesSource({
			'__proto__.md': '---\n__proto__: polluted\nconstructor: x\ntitle: Proto doc\n---\nbody',
			'constructor.md': 'plain body'
		}).load();

		expect(loaded.map((item) => [item.id, item.title])).toStrictEqual([
			['__proto__', 'Proto doc'],
			['constructor', 'constructor']
		]);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	it('given two paths that map to the same id, a non-string body or a bad input, when created, then it throws a TypeError', () => {
		expect(() => markdownFilesSource({ 'a.md': 'x', 'a.markdown': 'y' })).toThrow(TypeError);
		expect(() => markdownFilesSource({ 'a.md': 5 as unknown as string })).toThrow(TypeError);
		expect(() => markdownFilesSource(null as unknown as Record<string, string>)).toThrow(TypeError);
		expect(() => markdownFilesSource({ '': 'x' })).toThrow(TypeError);
	});

	it('given no files, when loaded, then an empty list comes back', async () => {
		expect(await markdownFilesSource({}).load()).toStrictEqual([]);
		expect(await markdownFilesSource(new Map()).load()).toStrictEqual([]);
	});

	it('given later edits to the input object, when loaded, then the source keeps what it was given', async () => {
		const files: Record<string, string> = { 'a.md': 'one' };
		const source = markdownFilesSource(files);

		files['a.md'] = 'changed';
		files['b.md'] = 'new';

		expect((await source.load()).map((item) => item.content)).toStrictEqual(['one']);
	});
});

describe('loadKnowledgeChunks and createKnowledgeRetriever', () => {
	it('given a source, when chunks are loaded, then documents are chunked with the options in order', async () => {
		const chunks = await loadKnowledgeChunks(memorySource(DOCS));

		expect(chunks.map((chunk) => [chunk.id, chunk.title, chunk.headings, chunk.url])).toStrictEqual(
			[
				['billing#0', 'Billing', ['Plans'], 'https://x.test/b'],
				['hours#0', 'Opening hours', [], undefined]
			]
		);
		const small = await loadKnowledgeChunks(
			memorySource([{ id: 'a', title: 'A', content: 'word '.repeat(100) }]),
			{ chunk: { maxChunkChars: 50, overlapChars: 0 } }
		);
		expect(small.length).toBeGreaterThan(8);
	});

	it('given a files map, when a retriever is created, then questions find the right chunk with its heading path and url', async () => {
		const retriever = await createKnowledgeRetriever(
			markdownFilesSource(
				{
					'billing.md': '# Billing\n## Cancel a plan\nOpen billing and press cancel.',
					'hours.md': '# Hours\nOpen nine to five.'
				},
				{ urlFor: (path) => `https://help.test/${path.replace('.md', '')}` }
			)
		);

		const hits = await retriever.retrieve('how to cancel');

		expect(hits[0]).toMatchObject({
			id: 'billing#0',
			title: 'Billing',
			headings: ['Billing', 'Cancel a plan'],
			url: 'https://help.test/billing'
		});
	});

	it('given the same files twice or a changed file, when the version is read, then it is stable for equal input and changes with content', async () => {
		const files = { 'a.md': 'alpha', 'b.md': 'beta' };

		const one = await (await createKnowledgeRetriever(markdownFilesSource(files))).version();
		const two = await (await createKnowledgeRetriever(markdownFilesSource({ ...files }))).version();
		const edited = await (
			await createKnowledgeRetriever(markdownFilesSource({ ...files, 'b.md': 'beta!' }))
		).version();

		expect(two).toBe(one);
		expect(edited).not.toBe(one);
	});

	it('given retriever options, when created from a source, then they reach the retriever', async () => {
		const retriever = await createKnowledgeRetriever(markdownFilesSource({ 'a.md': 'the cat' }), {
			bm25: { stopwords: ['the'], defaultLimit: 1 }
		});

		expect(await retriever.retrieve('the')).toStrictEqual([]);
		expect(retriever.size).toBe(1);
	});

	it('given a signal, when loading, then the source receives it and an abort rejects before any chunking', async () => {
		const load = vi.fn(async (signal?: AbortSignal) => {
			if (signal?.aborted) throw signal.reason;
			return DOCS;
		});
		const source: KnowledgeSource = { name: 'custom', load };
		const controller = new AbortController();

		await createKnowledgeRetriever(source, { signal: controller.signal });
		expect(load).toHaveBeenCalledWith(controller.signal);

		controller.abort();
		await expect(
			createKnowledgeRetriever(source, { signal: controller.signal })
		).rejects.toMatchObject({
			name: 'AbortError'
		});
	});

	it('given a source that fails or returns a bad shape, when loaded, then the failure surfaces and a retry runs the source again', async () => {
		let calls = 0;
		const flaky: KnowledgeSource = {
			name: 'flaky',
			async load() {
				calls += 1;
				if (calls === 1) throw new Error('storage down');
				return DOCS;
			}
		};

		await expect(createKnowledgeRetriever(flaky)).rejects.toThrow('storage down');
		const retriever = await createKnowledgeRetriever(flaky);
		expect(retriever.size).toBe(2);
		expect(calls).toBe(2);

		const bad: KnowledgeSource = {
			name: 'bad',
			load: async () => 'nope' as unknown as KnowledgeDocument[]
		};
		await expect(createKnowledgeRetriever(bad)).rejects.toBeInstanceOf(TypeError);
	});
});
