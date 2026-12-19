import { describe, expect, it } from 'vitest';
import { chunkDocuments, chunkMarkdown } from '../../../lib/retrieval/chunker.js';
import type { KnowledgeDocument } from '../../../lib/retrieval/types.js';

function doc(content: string, extra: Partial<KnowledgeDocument> = {}): KnowledgeDocument {
	return { id: 'guide', title: 'Guide', content, ...extra };
}

function cp(text: string): number {
	return Array.from(text).length;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('chunkMarkdown', () => {
	it('given empty, blank or heading-only input, when chunked, then no chunks come back', () => {
		expect(chunkMarkdown(doc(''))).toStrictEqual([]);
		expect(chunkMarkdown(doc('   \n\n \t\n'))).toStrictEqual([]);
		expect(chunkMarkdown(doc('# Only a heading'))).toStrictEqual([]);
		expect(chunkMarkdown(doc('# One\n\n## Two\n\n### Three\n'))).toStrictEqual([]);
	});

	it('given text with no headings, when chunked, then one chunk carries the document title, url and an empty heading path', () => {
		const chunks = chunkMarkdown(
			doc('First paragraph.\n\nSecond paragraph.', { url: 'https://help.example.test/guide' })
		);

		expect(chunks).toStrictEqual([
			{
				id: 'guide#0',
				documentId: 'guide',
				title: 'Guide',
				headings: [],
				text: 'First paragraph.\n\nSecond paragraph.',
				url: 'https://help.example.test/guide'
			}
		]);
	});

	it('given no url on the document, when chunked, then the chunk has no url key at all', () => {
		const [chunk] = chunkMarkdown(doc('Some text.'));

		expect(chunk).toBeDefined();
		expect(Object.keys(chunk as object)).toStrictEqual([
			'id',
			'documentId',
			'title',
			'headings',
			'text'
		]);
	});

	it('given nested and sibling headings, when chunked, then each section keeps its full heading path, the heading lines are not in the text and empty sections are skipped', () => {
		const chunks = chunkMarkdown(
			doc(
				[
					'Intro text.',
					'# Billing',
					'## Invoices',
					'Invoices are monthly.',
					'### Late fees',
					'Late fees apply after 30 days.',
					'## Refund policy',
					'No refunds.',
					'# Account',
					'Account text.'
				].join('\n')
			)
		);

		expect(chunks.map((chunk) => [chunk.id, chunk.headings, chunk.text])).toStrictEqual([
			['guide#0', [], 'Intro text.'],
			['guide#1', ['Billing', 'Invoices'], 'Invoices are monthly.'],
			['guide#2', ['Billing', 'Invoices', 'Late fees'], 'Late fees apply after 30 days.'],
			['guide#3', ['Billing', 'Refund policy'], 'No refunds.'],
			['guide#4', ['Account'], 'Account text.']
		]);
		for (const chunk of chunks) expect(chunk.title).toBe('Guide');
	});

	it('given a heading level that skips ahead and then returns, when chunked, then the path pops back to the right parent', () => {
		const chunks = chunkMarkdown(doc('# A\n### Deep\ntext one\n## Mid\ntext two\n# B\ntext three'));

		expect(chunks.map((chunk) => chunk.headings)).toStrictEqual([
			['A', 'Deep'],
			['A', 'Mid'],
			['B']
		]);
	});

	it('given fenced code containing hash lines and lookalike headings, when chunked, then only real headings split sections', () => {
		const chunks = chunkMarkdown(
			doc(
				[
					'# Real',
					'```bash',
					'# not a heading',
					'## nor this',
					'```',
					'~~~',
					'# still code',
					'~~~',
					'#hashtag is text',
					'####### seven hashes is text',
					'    # indented four spaces is text',
					'## Closing hashes ##',
					'after'
				].join('\n')
			)
		);

		expect(chunks.map((chunk) => chunk.headings)).toStrictEqual([
			['Real'],
			['Real', 'Closing hashes']
		]);
		expect(chunks[0]?.text).toContain('# not a heading');
		expect(chunks[0]?.text).toContain('# still code');
		expect(chunks[0]?.text).toContain('#hashtag is text');
		expect(chunks[0]?.text).toContain('####### seven hashes is text');
		expect(chunks[0]?.text).toContain('    # indented four spaces is text');
		expect(chunks[1]?.text).toBe('after');
	});

	it('given an unclosed code fence, when chunked, then the rest of the document stays code and nothing throws', () => {
		const chunks = chunkMarkdown(doc('# A\n```\n# B\ntext'));

		expect(chunks.map((chunk) => chunk.headings)).toStrictEqual([['A']]);
		expect(chunks[0]?.text).toContain('# B');
	});

	it('given CRLF line endings, a byte order mark and NUL characters, when chunked, then the result equals the clean LF input', () => {
		const clean = chunkMarkdown(doc('# A\nline one\n\nline two\n## B\nbody'));
		const odd = chunkMarkdown(doc('﻿# A\r\nline one\r\n\r\nline\u0000 two\r\n## B\r\nbody'));

		expect(odd).toStrictEqual(clean);
	});

	it('given a long section of paragraphs, when chunked with a small limit, then every chunk stays within the limit by code points, order is kept and no text is lost', () => {
		const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} has some words in it.`);
		const chunks = chunkMarkdown(doc(`# Long\n\n${paragraphs.join('\n\n')}`), {
			maxChunkChars: 120,
			overlapChars: 0
		});

		expect(chunks.length).toBeGreaterThan(5);
		for (const chunk of chunks) {
			expect(cp(chunk.text)).toBeLessThanOrEqual(120);
			expect(chunk.headings).toStrictEqual(['Long']);
		}
		const joined = chunks.map((chunk) => chunk.text).join('\n\n');
		const order = paragraphs.map((paragraph) => joined.indexOf(paragraph));
		expect(order.every((position) => position >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toStrictEqual(order);
		expect(chunks.map((chunk) => chunk.id)).toStrictEqual(chunks.map((_, i) => `guide#${i}`));
	});

	it('given overlap, when a section is split, then each later chunk starts with the trailing words of the previous piece and still fits the limit', () => {
		const words = Array.from({ length: 200 }, (_, i) => `w${String(i).padStart(3, '0')}`);
		const chunks = chunkMarkdown(doc(`# S\n\n${words.join(' ')}`), {
			maxChunkChars: 80,
			overlapChars: 20
		});

		expect(chunks.length).toBeGreaterThan(3);
		for (let i = 1; i < chunks.length; i += 1) {
			const current = chunks[i]?.text ?? '';
			const previous = chunks[i - 1]?.text ?? '';
			expect(cp(current)).toBeLessThanOrEqual(80);
			const prefixWords = current.split('\n')[0]?.split(' ') ?? [];
			expect(prefixWords.length).toBeGreaterThan(0);
			expect(previous.endsWith(prefixWords.join(' '))).toBe(true);
			expect(cp(prefixWords.join(' ')) + 1).toBeLessThanOrEqual(20);
		}
		const seen = new Set(chunks.flatMap((chunk) => chunk.text.split(/\s+/)));
		for (const word of words) expect(seen.has(word)).toBe(true);
	});

	it('given overlap on a section that fits in one chunk, when chunked, then no overlap is added', () => {
		const chunks = chunkMarkdown(doc('# S\n\nshort text'), { maxChunkChars: 80, overlapChars: 20 });

		expect(chunks.map((chunk) => chunk.text)).toStrictEqual(['short text']);
	});

	it('given overlap, when two sections are chunked, then nothing carries across a heading', () => {
		const long = Array.from({ length: 60 }, (_, i) => `a${i}`).join(' ');
		const chunks = chunkMarkdown(doc(`# One\n\n${long}\n\n# Two\n\nsecond section text`), {
			maxChunkChars: 60,
			overlapChars: 20
		});

		const last = chunks[chunks.length - 1];
		expect(last?.headings).toStrictEqual(['Two']);
		expect(last?.text).toBe('second section text');
	});

	it('given no options, when sections sit at the default limit, then 1200 code points stay one chunk and 1201 split', () => {
		const exact = chunkMarkdown(doc('a'.repeat(1200)));
		const over = chunkMarkdown(doc('a'.repeat(1201)));

		expect(exact).toHaveLength(1);
		expect(cp(exact[0]?.text ?? '')).toBe(1200);
		expect(over.length).toBeGreaterThanOrEqual(2);
		for (const chunk of over) expect(cp(chunk.text)).toBeLessThanOrEqual(1200);
	});

	it('given no options, when a long token is split, then the overlap prefix is 120 code points including its newline and the first piece is 1080', () => {
		const chunks = chunkMarkdown(doc('b'.repeat(3000)));

		expect(cp(chunks[0]?.text ?? '')).toBe(1080);
		const [prefix, piece] = (chunks[1]?.text ?? '').split('\n');
		expect(cp(prefix ?? '') + 1).toBe(120);
		expect(cp(piece ?? '')).toBe(1080);
		expect(cp(chunks[1]?.text ?? '')).toBe(1200);
	});

	it('given a small limit and overlap, when a section is split, then the exact chunk strings, ids and heading paths are these', () => {
		const chunks = chunkMarkdown(
			doc('# H\n\nalpha beta gamma delta epsilon zeta eta theta', { id: 'x' }),
			{ maxChunkChars: 20, overlapChars: 6 }
		);

		expect(chunks.map((chunk) => [chunk.id, chunk.headings, chunk.text])).toStrictEqual([
			['x#0', ['H'], 'alpha beta'],
			['x#1', ['H'], 'beta\ngamma delta'],
			['x#2', ['H'], 'delta\nepsilon zeta'],
			['x#3', ['H'], 'zeta\neta theta']
		]);
	});

	it('given paragraphs whose joined length equals the piece budget exactly, when split, then they share one chunk and the next paragraph starts another', () => {
		const chunks = chunkMarkdown(doc('aaaaaaaa\n\nbbbbbbbbbb\n\ncc'), {
			maxChunkChars: 20,
			overlapChars: 0
		});

		expect(chunks.map((chunk) => chunk.text)).toStrictEqual(['aaaaaaaa\n\nbbbbbbbbbb', 'cc']);
	});

	it('given one huge token with no spaces made of emoji, when chunked, then it is cut exactly at the limit and never through a code point', () => {
		const blob = '😀'.repeat(10000);
		const chunks = chunkMarkdown(doc(blob), { maxChunkChars: 100, overlapChars: 0 });

		expect(chunks).toHaveLength(100);
		for (const chunk of chunks) {
			expect(cp(chunk.text)).toBe(100);
			expect(chunk.text).not.toMatch(LONE_SURROGATE);
		}
	});

	it('given a huge token and overlap, when chunked, then the prefix is a whole-code-point tail and the limit holds', () => {
		const chunks = chunkMarkdown(doc('😀'.repeat(1000)), { maxChunkChars: 50, overlapChars: 10 });

		expect(chunks.length).toBeGreaterThan(20);
		for (const chunk of chunks) {
			expect(cp(chunk.text)).toBeLessThanOrEqual(50);
			expect(chunk.text).not.toMatch(LONE_SURROGATE);
		}
	});

	it('given a very large document, when chunked, then it finishes with bounded chunks', () => {
		const paragraph = `${'lorem ipsum dolor sit amet '.repeat(20)}\n\n`;
		const big = `# Big\n\n${paragraph.repeat(3000)}`;

		const chunks = chunkMarkdown(doc(big));

		expect(big.length).toBeGreaterThan(1_500_000);
		expect(chunks.length).toBeGreaterThan(1000);
		for (const chunk of chunks) expect(cp(chunk.text)).toBeLessThanOrEqual(1200);
	}, 20_000);

	it('given lone surrogates, combining marks and control characters, when chunked, then it does not throw and is deterministic', () => {
		const odd = `# Café́\n\nbroken \uD800 pair and \uDC00 other, é and ‍ joiners\u0007.`;

		const first = chunkMarkdown(doc(odd));
		const second = chunkMarkdown(doc(odd));

		expect(first.length).toBe(1);
		expect(second).toStrictEqual(first);
	});

	it('given the same input chunked twice, when compared, then ids and order are identical, and appending a section keeps earlier ids', () => {
		const base = '# A\none\n# B\ntwo';
		const first = chunkMarkdown(doc(base));
		const again = chunkMarkdown(doc(base));
		const extended = chunkMarkdown(doc(`${base}\n# C\nthree`));

		expect(again).toStrictEqual(first);
		expect(extended.slice(0, 2)).toStrictEqual(first);
		expect(extended.map((chunk) => chunk.id)).toStrictEqual(['guide#0', 'guide#1', 'guide#2']);
	});

	it('given a document id with special characters, when chunked, then the chunk id appends the index to it verbatim', () => {
		const [chunk] = chunkMarkdown(doc('text', { id: 'docs/billing faq.md' }));

		expect(chunk?.id).toBe('docs/billing faq.md#0');
		expect(chunk?.documentId).toBe('docs/billing faq.md');
	});

	it('given bad options or a bad document, when chunked, then it throws a TypeError', () => {
		for (const maxChunkChars of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 19]) {
			expect(() => chunkMarkdown(doc('x'), { maxChunkChars }), String(maxChunkChars)).toThrow(
				TypeError
			);
		}
		for (const overlapChars of [-1, 1.5, Number.NaN, 61]) {
			expect(
				() => chunkMarkdown(doc('x'), { maxChunkChars: 120, overlapChars }),
				String(overlapChars)
			).toThrow(TypeError);
		}
		expect(() => chunkMarkdown(doc('x', { id: '' }))).toThrow(TypeError);
		expect(() => chunkMarkdown(doc('x', { title: 5 as unknown as string }))).toThrow(TypeError);
		expect(() => chunkMarkdown(doc(null as unknown as string))).toThrow(TypeError);
		expect(() => chunkMarkdown(null as unknown as KnowledgeDocument)).toThrow(TypeError);
	});
});

describe('chunkDocuments', () => {
	it('given several documents, when chunked, then chunks follow document order with per-document ids', () => {
		const chunks = chunkDocuments([
			{ id: 'a', title: 'A', content: '# H\none' },
			{ id: 'b', title: 'B', content: 'two' },
			{ id: 'c', title: 'C', content: '' }
		]);

		expect(chunks.map((chunk) => [chunk.id, chunk.title, chunk.text])).toStrictEqual([
			['a#0', 'A', 'one'],
			['b#0', 'B', 'two']
		]);
	});

	it('given an empty list, when chunked, then no chunks come back', () => {
		expect(chunkDocuments([])).toStrictEqual([]);
	});

	it('given duplicate document ids or a non-array, when chunked, then it throws a TypeError', () => {
		expect(() =>
			chunkDocuments([
				{ id: 'a', title: 'A', content: 'x' },
				{ id: 'a', title: 'Again', content: 'y' }
			])
		).toThrow(TypeError);
		expect(() => chunkDocuments('nope' as unknown as KnowledgeDocument[])).toThrow(TypeError);
	});

	it('given options, when chunked, then they apply to every document', () => {
		const chunks = chunkDocuments(
			[
				{ id: 'a', title: 'A', content: 'word '.repeat(100) },
				{ id: 'b', title: 'B', content: 'word '.repeat(100) }
			],
			{ maxChunkChars: 50, overlapChars: 0 }
		);

		expect(chunks.length).toBeGreaterThan(8);
		for (const chunk of chunks) expect(cp(chunk.text)).toBeLessThanOrEqual(50);
	});
});
