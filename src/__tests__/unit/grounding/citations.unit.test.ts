import { describe, expect, it, vi } from 'vitest';
import type { ChatContext, ChatSource, RetrievedDocument } from '../../../lib/core/types.js';
import {
	createGroundedSourceResolver,
	extractCitedSources,
	removeUnknownCitations
} from '../../../lib/grounding/citations.js';

vi.setConfig({ testTimeout: 120_000 });

const CTX: ChatContext = { userId: 'user-1' };

function source(marker: number, id: string, extra: Partial<ChatSource> = {}): ChatSource {
	return { marker, id, title: `Title ${id}`, ...extra };
}

const THREE: ChatSource[] = [
	source(1, 'a', { url: '/a', score: 3 }),
	source(2, 'b'),
	source(3, 'c', { url: 'https://c.test/x' })
];

function ids(text: string, sources: ChatSource[] = THREE): string[] {
	return extractCitedSources(text, sources).map((entry) => entry.id);
}

describe('extractCitedSources', () => {
	it('given a single marker, when extracted, then the matching source comes back with its marker', () => {
		expect(extractCitedSources('Reset it in Settings [2].', THREE)).toStrictEqual([
			{ marker: 2, id: 'b', title: 'Title b' }
		]);
	});

	it('given markers out of order and repeated, when extracted, then each source appears once in ascending marker order', () => {
		expect(ids('First [3], then [1] and again [3] and [1].')).toStrictEqual(['a', 'c']);
	});

	it('given adjacent markers, grouped markers and spaced markers, when extracted, then every known number counts', () => {
		expect(ids('Both [1][2].')).toStrictEqual(['a', 'b']);
		expect(ids('Both [1, 3].')).toStrictEqual(['a', 'c']);
		expect(ids('Both [2,3].')).toStrictEqual(['b', 'c']);
		expect(ids('Both [1] [3].')).toStrictEqual(['a', 'c']);
		expect(ids('Triple [1][2, 3].')).toStrictEqual(['a', 'b', 'c']);
	});

	it('given unknown, zero, padded or oversize markers, when extracted, then they are dropped and known ones in the same text stay', () => {
		expect(ids('Zero [0] and big [99] and padded [01] and long [1000] and [1].')).toStrictEqual([
			'a'
		]);
		expect(ids('Only unknown [0][4][99].')).toStrictEqual([]);
		expect(ids('Mixed group [1, 99, 0].')).toStrictEqual(['a']);
		expect(ids('Negative [-1] and decimal [1.5] and words [one].')).toStrictEqual([]);
	});

	it('given nested or doubled brackets, when extracted, then only a bracket group of plain numbers counts', () => {
		expect(ids('Nested [[1]] marker.')).toStrictEqual([]);
		expect(ids('Spaced [ 1 ] marker.')).toStrictEqual([]);
		expect(ids('Wrapped ([1]) marker.')).toStrictEqual(['a']);
		expect(ids('Inner [see [2]] marker.')).toStrictEqual(['b']);
	});

	it('given brackets that are not citations, when extracted, then indexing, links and code are ignored', () => {
		expect(ids('Use items[1] and values[2] here.')).toStrictEqual([]);
		expect(ids('See [1](https://example.test) for more.')).toStrictEqual([]);
		expect(ids('Inline `[1]` code.')).toStrictEqual([]);
		expect(ids('Fenced:\n```\n[1] and [2]\n```\nthen [3].')).toStrictEqual(['c']);
		expect(ids('Unclosed fence:\n```\n[1]')).toStrictEqual([]);
	});

	it('given markers after punctuation, at line starts and at the end, when extracted, then they count', () => {
		expect(ids('Done.[1] Next,[2] ok;[3]')).toStrictEqual(['a', 'b', 'c']);
		expect(ids('[1] starts the text')).toStrictEqual(['a']);
		expect(ids('line one\n[2] line two')).toStrictEqual(['b']);
		expect(ids('"quoted"[3]')).toStrictEqual(['c']);
		expect(ids('word[3]')).toStrictEqual([]);
		expect(ids('quoted." [3]')).toStrictEqual(['c']);
	});

	it('given empty, odd or missing inputs, when extracted, then the result is an empty list and nothing throws', () => {
		expect(extractCitedSources('', THREE)).toStrictEqual([]);
		expect(extractCitedSources('plain text', THREE)).toStrictEqual([]);
		expect(extractCitedSources('has [1]', [])).toStrictEqual([]);
		expect(extractCitedSources(undefined as unknown as string, THREE)).toStrictEqual([]);
		expect(extractCitedSources('has [1]', null as unknown as ChatSource[])).toStrictEqual([]);
		expect(extractCitedSources('😀 [1] 😀', THREE)).toStrictEqual([
			{ marker: 1, id: 'a', title: 'Title a', url: '/a', score: 3 }
		]);
	});

	it('given sources whose marker field disagrees with their position, when extracted, then the position wins and the marker is set from it', () => {
		const odd = [source(7, 'x'), source(1, 'y')];

		expect(extractCitedSources('[1][2]', odd)).toStrictEqual([
			{ marker: 1, id: 'x', title: 'Title x' },
			{ marker: 2, id: 'y', title: 'Title y' }
		]);
	});

	it('given the result, when it is changed, then the input sources are untouched and a second call is equal', () => {
		const input = THREE.map((entry) => Object.freeze({ ...entry }));

		const first = extractCitedSources('[1][2]', input);
		first[0]!.title = 'changed';
		first.push(source(9, 'z'));

		expect(input[0]?.title).toBe('Title a');
		expect(extractCitedSources('[1][2]', input)).toStrictEqual([
			{ marker: 1, id: 'a', title: 'Title a', url: '/a', score: 3 },
			{ marker: 2, id: 'b', title: 'Title b' }
		]);
	});

	it('given prototype names as ids, when extracted, then they are ordinary values', () => {
		const names = ['constructor', '__proto__', 'toString'];
		const sources = names.map((name, index) => source(index + 1, name));

		const cited = extractCitedSources('[1][2][3]', sources);

		expect(cited.map((entry) => entry.id)).toStrictEqual(names);
		expect(Object.getPrototypeOf(cited[1])).toBe(Object.prototype);
	});
});

describe('removeUnknownCitations', () => {
	const cases: Array<[string, string, number, string]> = [
		['keeps known markers untouched', 'Yes [1] and [2].', 2, 'Yes [1] and [2].'],
		[
			'keeps known groups byte for byte',
			'Yes [1,2] and [2,  1][1] .',
			2,
			'Yes [1,2] and [2,  1][1] .'
		],
		['drops an unknown marker with its leading space', 'Yes [1] and [5].', 2, 'Yes [1] and.'],
		['drops a marker at the start and the space after it', '[9] Start here', 1, 'Start here'],
		['drops a marker at a line start', 'one\n[9] two', 1, 'one\ntwo'],
		['keeps the known numbers of a group', 'A [1, 9].', 2, 'A [1].'],
		['keeps the known numbers of adjacent groups', 'A [9][1].', 2, 'A [1].'],
		['rewrites a group with spacing normalized', 'A [2,1,9].', 2, 'A [2, 1].'],
		['drops zero, padded, and out of range', 'a [0] b [01] c [3]', 2, 'a b c'],
		['removes every marker when there are no sources', 'a [1] b [2][3]', 0, 'a b'],
		['collapses all spaces and tabs before a removed marker', 'a \t [9]', 1, 'a'],
		[
			'leaves non citation brackets alone',
			'items[9] and [x] and [[9]] and [9](u)',
			1,
			'items[9] and [x] and [[9]] and [9](u)'
		],
		['leaves fenced code alone', '```\n[9]\n```\nand [9]', 1, '```\n[9]\n```\nand'],
		['leaves a long number alone', 'see [1000]', 1, 'see [1000]'],
		['handles astral text around markers', '😀 text [9] 😀', 1, '😀 text 😀'],
		['returns empty text unchanged', '', 3, '']
	];

	it('given a table of texts, when unknown citations are removed, then each result is exactly its golden string', () => {
		for (const [name, input, count, expected] of cases) {
			expect(removeUnknownCitations(input, count), name).toBe(expected);
		}
	});

	it('given any of the cases, when the removal runs twice, then the second pass changes nothing', () => {
		for (const [, input, count] of cases) {
			const once = removeUnknownCitations(input, count);
			expect(removeUnknownCitations(once, count)).toBe(once);
		}
	});

	it('given an invalid count or a non-string, when called, then the count is treated as zero and non-strings give an empty string', () => {
		for (const count of [Number.NaN, -3, 1.5, Number.POSITIVE_INFINITY, '2' as unknown as number]) {
			expect(removeUnknownCitations('a [1] b', count)).toBe('a b');
		}
		expect(removeUnknownCitations(undefined as unknown as string, 1)).toBe('');
		expect(removeUnknownCitations(5 as unknown as string, 1)).toBe('');
	});
});

describe('citation scanning on hostile input', () => {
	const BOUND_MS = 15_000;
	function timed<T>(run: () => T): T {
		const started = performance.now();
		const result = run();
		expect(performance.now() - started).toBeLessThan(BOUND_MS);
		return result;
	}

	it('given hundreds of thousands of brackets, partial groups and markers, when scanned, then each finishes quickly with the exact result', () => {
		const n = 300_000;
		const open = '['.repeat(n);
		const partial = '[1,'.repeat(n);
		const run = '[1]'.repeat(n);

		expect(timed(() => removeUnknownCitations(open, 3))).toBe(open);
		expect(timed(() => extractCitedSources(open, THREE))).toStrictEqual([]);
		expect(timed(() => removeUnknownCitations(partial, 3))).toBe(partial);
		expect(timed(() => extractCitedSources(partial, THREE))).toStrictEqual([]);
		expect(timed(() => removeUnknownCitations(run, 0))).toBe('');
		expect(timed(() => removeUnknownCitations(run, 1))).toBe(run);
		expect(timed(() => extractCitedSources(run, THREE))).toStrictEqual([
			{ marker: 1, id: 'a', title: 'Title a', url: '/a', score: 3 }
		]);
		expect(timed(() => extractCitedSources(`${run}(`, THREE))).toStrictEqual([
			{ marker: 1, id: 'a', title: 'Title a', url: '/a', score: 3 }
		]);
	});

	it('given huge runs of spaces, fences and removable markers, when scanned, then removal stays linear and exact', () => {
		const n = 150_000;
		const spaced = `${' '.repeat(n)}x [9]`;
		const many = 'a [9] '.repeat(n);
		const fences = `${'```'.repeat(n)} [9]`;
		const unclosed = `\`\`\`${'[9] '.repeat(n)}`;

		expect(timed(() => removeUnknownCitations(spaced, 1))).toBe(`${' '.repeat(n)}x`);
		expect(timed(() => removeUnknownCitations(many, 1))).toBe(`a${' a'.repeat(n - 1)} `);
		expect(timed(() => removeUnknownCitations(fences, 1))).toBe('```'.repeat(n));
		expect(timed(() => removeUnknownCitations(unclosed, 1))).toBe(unclosed);
		expect(timed(() => extractCitedSources(unclosed, THREE))).toStrictEqual([]);
	});
});

describe('createGroundedSourceResolver', () => {
	const documents: RetrievedDocument[] = [
		{ id: 'a', content: 'Alpha', title: 'Alpha doc', url: '/alpha', score: 2 },
		{ id: 'b', content: 'Beta', title: 'Beta doc' },
		{ id: 'c', content: 'Gamma' }
	];

	it('given a reply that cites two documents, when resolved, then those sources come back in marker order with sanitized fields', async () => {
		const resolve = createGroundedSourceResolver();

		const sources = await resolve({ reply: 'Gamma [3] and alpha [1].', documents, ctx: CTX });

		expect(sources).toStrictEqual([
			{ marker: 1, id: 'a', title: 'Alpha doc', url: '/alpha', score: 2 },
			{ marker: 3, id: 'c', title: 'c' }
		]);
	});

	it('given no documents or no citations, when resolved, then the result is an empty list', async () => {
		const resolve = createGroundedSourceResolver();

		expect(await resolve({ reply: 'No idea [1].', documents: [], ctx: CTX })).toStrictEqual([]);
		expect(await resolve({ reply: 'No markers here.', documents, ctx: CTX })).toStrictEqual([]);
		expect(await resolve({ reply: '', documents, ctx: CTX })).toStrictEqual([]);
	});

	it('given the same options as the prompt builder, when documents overflow maxDocuments, then a marker past the cut is unknown', async () => {
		const resolve = createGroundedSourceResolver({ maxDocuments: 2 });

		const sources = await resolve({ reply: 'a [1] c [3]', documents, ctx: CTX });

		expect(sources.map((entry) => entry.id)).toStrictEqual(['a']);
	});

	it('given skipped blank documents, when resolved, then numbering follows the documents that were actually shown', async () => {
		const resolve = createGroundedSourceResolver();
		const withBlank: RetrievedDocument[] = [
			{ id: 'blank', content: '   ' },
			{ id: 'real', content: 'Real text' }
		];

		expect(await resolve({ reply: 'see [1]', documents: withBlank, ctx: CTX })).toStrictEqual([
			{ marker: 1, id: 'real', title: 'real' }
		]);
		expect(await resolve({ reply: 'see [2]', documents: withBlank, ctx: CTX })).toStrictEqual([]);
	});

	it('given garbage inputs, when resolved, then it never throws and answers an empty list', async () => {
		const resolve = createGroundedSourceResolver();
		const throwing = {
			get content(): string {
				throw new Error('boom');
			},
			id: 'x'
		} as unknown as RetrievedDocument;

		expect(
			await resolve({ reply: '[1]', documents: null as unknown as RetrievedDocument[], ctx: CTX })
		).toStrictEqual([]);
		expect(await resolve({ reply: '[1]', documents: [throwing], ctx: CTX })).toStrictEqual([]);
		expect(
			await resolve({ reply: undefined as unknown as string, documents, ctx: CTX })
		).toStrictEqual([]);
	});

	it('given invalid options, when the resolver is created, then it throws a TypeError at creation', () => {
		expect(() => createGroundedSourceResolver({ maxDocuments: 0 })).toThrow(TypeError);
	});

	it('given prototype names as ids and concurrent calls, when resolved, then each call is independent and the results are plain data', async () => {
		const resolve = createGroundedSourceResolver();
		const protoDocs: RetrievedDocument[] = [
			{ id: '__proto__', content: 'one', title: 'constructor' },
			{ id: 'constructor', content: 'two' }
		];

		const results = await Promise.all([
			resolve({ reply: '[1]', documents: protoDocs, ctx: CTX }),
			resolve({ reply: '[2]', documents: protoDocs, ctx: CTX }),
			resolve({ reply: '[1][2]', documents: protoDocs, ctx: CTX })
		]);

		expect(results.map((list) => list.map((entry) => entry.id))).toStrictEqual([
			['__proto__'],
			['constructor'],
			['__proto__', 'constructor']
		]);
		results[2]![0]!.title = 'changed';
		expect(results[0]?.[0]?.title).toBe('constructor');
	});
});
