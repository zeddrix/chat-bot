import { describe, expect, it } from 'vitest';
import {
	DEFAULT_CONTEXT_MAX_CHARS,
	DEFAULT_CONTEXT_MAX_CHUNKS,
	fitHitsToBudget
} from '../../../lib/retrieval/budget.js';
import type { RetrievalHit } from '../../../lib/retrieval/types.js';

function hit(id: string, text: string, score = 1): RetrievalHit {
	return { id, documentId: id, title: id, headings: ['H'], text, score };
}

function cp(text: string): number {
	return Array.from(text).length;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('fitHitsToBudget', () => {
	it('given the defaults, when read, then the budget is 12000 characters and 8 chunks', () => {
		expect(DEFAULT_CONTEXT_MAX_CHARS).toBe(12000);
		expect(DEFAULT_CONTEXT_MAX_CHUNKS).toBe(8);
	});

	it('given hits that all fit, when fitted, then they come back in order as copies with the used size and nothing dropped', () => {
		const hits = [hit('a', 'alpha'), hit('b', 'beta beta'), hit('c', 'gamma')];

		const fitted = fitHitsToBudget(hits);

		expect(fitted.hits).toStrictEqual(hits);
		expect(fitted.hits[0]).not.toBe(hits[0]);
		expect(fitted.hits[0]?.headings).not.toBe(hits[0]?.headings);
		expect(fitted).toMatchObject({ usedChars: 5 + 9 + 5, dropped: 0, truncated: false });
	});

	it('given no hits, when fitted, then nothing comes back', () => {
		expect(fitHitsToBudget([])).toStrictEqual({
			hits: [],
			usedChars: 0,
			dropped: 0,
			truncated: false
		});
	});

	it('given more hits than the chunk limit, when fitted, then the best ones are kept and the rest counted as dropped', () => {
		const hits = ['a', 'b', 'c', 'd', 'e'].map((id) => hit(id, `text ${id}`));

		const fitted = fitHitsToBudget(hits, { maxChunks: 3 });

		expect(fitted.hits.map((item) => item.id)).toStrictEqual(['a', 'b', 'c']);
		expect(fitted.dropped).toBe(2);
		expect(fitted.truncated).toBe(false);
		expect(fitHitsToBudget(hits).hits).toHaveLength(5);
		expect(
			fitHitsToBudget(Array.from({ length: 12 }, (_, i) => hit(`h${i}`, 'x'))).hits
		).toHaveLength(8);
	});

	it('given a hit that does not fit after others, when fitted, then the list stops there and never skips ahead to a smaller one', () => {
		const hits = [hit('a', 'a'.repeat(40)), hit('b', 'b'.repeat(40)), hit('c', 'c'.repeat(10))];

		const fitted = fitHitsToBudget(hits, { maxChars: 60 });

		expect(fitted.hits.map((item) => item.id)).toStrictEqual(['a']);
		expect(fitted.usedChars).toBe(40);
		expect(fitted.dropped).toBe(2);
	});

	it('given the first hit larger than the budget, when fitted, then it is truncated to fit including the ellipsis', () => {
		const fitted = fitHitsToBudget([hit('a', 'one two three four five six seven eight')], {
			maxChars: 20
		});

		expect(fitted.hits).toHaveLength(1);
		expect(fitted.truncated).toBe(true);
		expect(cp(fitted.hits[0]?.text ?? '')).toBeLessThanOrEqual(20);
		expect(fitted.hits[0]?.text.endsWith('…')).toBe(true);
		expect(fitted.hits[0]?.text).toBe('one two three four…');
		expect(fitted.usedChars).toBe(cp(fitted.hits[0]?.text ?? ''));
	});

	it('given a budget that ends inside an emoji, when fitted, then the cut never splits a code point', () => {
		const text = '😀'.repeat(50);

		for (const maxChars of [3, 4, 5, 10, 11, 49]) {
			const fitted = fitHitsToBudget([hit('a', text)], { maxChars });
			const out = fitted.hits[0]?.text ?? '';
			expect(out, String(maxChars)).not.toMatch(LONE_SURROGATE);
			expect(cp(out)).toBeLessThanOrEqual(maxChars);
			expect(out.endsWith('…')).toBe(true);
		}
	});

	it('given maxHitChars, when a hit is longer, then every hit is capped independently and marked truncated', () => {
		const fitted = fitHitsToBudget([hit('a', 'word '.repeat(100)), hit('b', 'short')], {
			maxHitChars: 30
		});

		expect(fitted.hits.map((item) => cp(item.text)).every((n) => n <= 30)).toBe(true);
		expect(fitted.hits[1]?.text).toBe('short');
		expect(fitted.truncated).toBe(true);
	});

	it('given an ellipsis option, when truncated, then it is used and counted, and an empty one adds nothing', () => {
		const text = 'alpha beta gamma delta epsilon';

		const dots = fitHitsToBudget([hit('a', text)], { maxChars: 16, ellipsis: '...' });
		const none = fitHitsToBudget([hit('a', text)], { maxChars: 16, ellipsis: '' });

		expect(dots.hits[0]?.text).toBe('alpha beta...');
		expect(none.hits[0]?.text).toBe('alpha beta gamma');
		expect(cp(dots.hits[0]?.text ?? '')).toBeLessThanOrEqual(16);
	});

	it('given text with no spaces, when truncated, then it is cut at the limit', () => {
		const fitted = fitHitsToBudget([hit('a', 'x'.repeat(100))], { maxChars: 10 });

		expect(fitted.hits[0]?.text).toBe(`${'x'.repeat(9)}…`);
	});

	it('given a budget with no room for any text, when fitted, then nothing is returned and everything is dropped', () => {
		const fitted = fitHitsToBudget([hit('a', 'long long text'), hit('b', 'more')], {
			maxChars: 1
		});

		expect(fitted.hits).toStrictEqual([]);
		expect(fitted.dropped).toBe(2);
	});

	it('given a hit whose text fits exactly, when fitted, then it is kept whole and not marked truncated', () => {
		const fitted = fitHitsToBudget([hit('a', '12345'), hit('b', '6789')], { maxChars: 9 });

		expect(fitted.hits.map((item) => item.text)).toStrictEqual(['12345', '6789']);
		expect(fitted).toMatchObject({ usedChars: 9, truncated: false, dropped: 0 });
	});

	it('given bad options, when fitted, then it throws a TypeError', () => {
		for (const options of [
			{ maxChars: 0 },
			{ maxChars: -1 },
			{ maxChars: 1.5 },
			{ maxChars: Number.NaN },
			{ maxChunks: 0 },
			{ maxChunks: 2.5 },
			{ maxHitChars: 0 },
			{ ellipsis: 5 as unknown as string }
		]) {
			expect(() => fitHitsToBudget([hit('a', 'x')], options), JSON.stringify(options)).toThrow(
				TypeError
			);
		}
		expect(() => fitHitsToBudget('x' as unknown as RetrievalHit[])).toThrow(TypeError);
		expect(
			fitHitsToBudget([hit('a', 'x')], { maxChars: Number.POSITIVE_INFINITY }).hits
		).toHaveLength(1);
	});

	it('given the same hits and options twice, when fitted, then the answers are identical', () => {
		const hits = [hit('a', 'word '.repeat(80)), hit('b', 'other '.repeat(80))];

		expect(fitHitsToBudget(hits, { maxChars: 300, maxHitChars: 200 })).toStrictEqual(
			fitHitsToBudget(hits, { maxChars: 300, maxHitChars: 200 })
		);
	});
});
