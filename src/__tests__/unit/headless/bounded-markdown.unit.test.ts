import { describe, expect, it, vi } from 'vitest';
import type { ContentSegment } from '../../../lib/utils/markdown.js';
import { MAX_PARSE_CHARS, parseMarkdownBounded } from '../../../lib/utils/bounded-markdown.js';
import { parseMarkdown } from '../../../lib/utils/markdown.js';

vi.mock('../../../lib/utils/markdown.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../lib/utils/markdown.js')>();
	return {
		...actual,
		parseMarkdown: vi.fn((text: string): ContentSegment[] =>
			text.length > 20_000 ? [{ type: 'text', text }] : actual.parseMarkdown(text)
		)
	};
});

const LINK = '[Pricing](/pricing)';

function fillerFor(length: number): string {
	return 'x'.repeat(length);
}

function lengthsOfCalls(): number[] {
	return vi.mocked(parseMarkdown).mock.calls.map((call) => call[0].length);
}

describe('parseMarkdownBounded', () => {
	it('given the module, when the cap is read, then it is 8000 characters', () => {
		expect(MAX_PARSE_CHARS).toBe(8000);
	});

	it('given an empty string, when it is parsed, then there are no segments', () => {
		vi.mocked(parseMarkdown).mockClear();

		expect(parseMarkdownBounded('')).toStrictEqual([]);
	});

	it('given a message of exactly the cap that ends in a link, when it is parsed, then parseMarkdown gets the whole text once and the link survives', () => {
		vi.mocked(parseMarkdown).mockClear();
		const text = fillerFor(8000 - LINK.length) + LINK;

		const segments = parseMarkdownBounded(text);

		expect(text).toHaveLength(8000);
		expect(lengthsOfCalls()).toStrictEqual([8000]);
		expect(segments).toStrictEqual([
			{ type: 'text', text: fillerFor(8000 - LINK.length) },
			{ type: 'link', text: 'Pricing', url: '/pricing' }
		]);
	});

	it('given a link that ends one character past the cap, when it is parsed, then only the first 8000 characters are parsed and the whole message stays one plain text segment', () => {
		vi.mocked(parseMarkdown).mockClear();
		const text = fillerFor(8001 - LINK.length) + LINK;

		const segments = parseMarkdownBounded(text);

		expect(text).toHaveLength(8001);
		expect(lengthsOfCalls()).toStrictEqual([8000]);
		expect(segments).toStrictEqual([{ type: 'text', text }]);
	});

	it('given a link that ends exactly at the cap and one more character, when it is parsed, then the link survives and the remainder is its own text segment', () => {
		vi.mocked(parseMarkdown).mockClear();
		const head = fillerFor(8000 - LINK.length) + LINK;

		const segments = parseMarkdownBounded(head + '!');

		expect(lengthsOfCalls()).toStrictEqual([8000]);
		expect(segments).toStrictEqual([
			{ type: 'text', text: fillerFor(8000 - LINK.length) },
			{ type: 'link', text: 'Pricing', url: '/pricing' },
			{ type: 'text', text: '!' }
		]);
	});

	it('given bold text before the cap and plain text over it, when it is parsed, then the bold is kept and the remainder joins the last text segment', () => {
		vi.mocked(parseMarkdown).mockClear();
		const head = '**bold** ' + fillerFor(8000 - 9);
		const tail = ' [Pricing](/pricing) **late**';

		const segments = parseMarkdownBounded(head + tail);

		expect(lengthsOfCalls()).toStrictEqual([8000]);
		expect(segments).toStrictEqual([
			{ type: 'bold', text: 'bold' },
			{ type: 'text', text: ' ' + fillerFor(8000 - 9) + tail }
		]);
	});

	it('given two text segments in the capped head and the cap inside the second, when it is parsed, then the remainder joins the last text segment and the first is kept', () => {
		vi.mocked(parseMarkdown).mockClear();
		const head = 'a ' + LINK + ' ' + fillerFor(8000 - 2 - LINK.length - 1);

		const segments = parseMarkdownBounded(head + 'z');

		expect(head).toHaveLength(8000);
		expect(lengthsOfCalls()).toStrictEqual([8000]);
		expect(segments).toStrictEqual([
			{ type: 'text', text: 'a ' },
			{ type: 'link', text: 'Pricing', url: '/pricing' },
			{ type: 'text', text: ' ' + fillerFor(8000 - 2 - LINK.length - 1) + 'z' }
		]);
	});

	it('given a surrogate pair that straddles the cap, when it is parsed, then the characters are joined again in one text segment', () => {
		vi.mocked(parseMarkdown).mockClear();
		const text = fillerFor(7999) + '\u{1F600}' + 'b';

		const segments = parseMarkdownBounded(text);

		expect(lengthsOfCalls()).toStrictEqual([8000]);
		expect(segments).toStrictEqual([{ type: 'text', text }]);
	});

	it('given a 64000 character flood of open brackets, when it is parsed, then parseMarkdown is called once with at most the cap and every character is kept', () => {
		vi.mocked(parseMarkdown).mockClear();
		const flood = '['.repeat(64_000);

		const segments = parseMarkdownBounded(flood);

		expect(lengthsOfCalls()).toStrictEqual([8000]);
		expect(segments).toStrictEqual([{ type: 'text', text: flood }]);
	});

	it('given an explicit limit, when a text is parsed, then that limit is the boundary', () => {
		vi.mocked(parseMarkdown).mockClear();

		const segments = parseMarkdownBounded('ab **cd** [e](/f)', 8);

		expect(lengthsOfCalls()).toStrictEqual([8]);
		expect(segments).toStrictEqual([{ type: 'text', text: 'ab **cd** [e](/f)' }]);
	});

	it('given a normal answer under the cap, when it is parsed, then the result is exactly what parseMarkdown returns for the whole text', () => {
		vi.mocked(parseMarkdown).mockClear();
		const text =
			'See **bold** [Pricing](/pricing) [Ext](https://x.example/a) [bad](javascript:x) end';

		const segments = parseMarkdownBounded(text);

		expect(lengthsOfCalls()).toStrictEqual([text.length]);
		expect(segments).toStrictEqual([
			{ type: 'text', text: 'See ' },
			{ type: 'bold', text: 'bold' },
			{ type: 'text', text: ' ' },
			{ type: 'link', text: 'Pricing', url: '/pricing' },
			{ type: 'text', text: ' ' },
			{ type: 'link', text: 'Ext', url: 'https://x.example/a' },
			{ type: 'text', text: ' ' },
			{ type: 'text', text: 'bad' },
			{ type: 'text', text: ' end' }
		]);
	});
});
