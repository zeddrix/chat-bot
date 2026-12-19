import { describe, expect, it, vi } from 'vitest';
import type { ChatContext, RetrievedDocument } from '../../../lib/core/types.js';
import { createGroundedOutputFilter } from '../../../lib/grounding/filter.js';
import { buildGroundedSystemPrompt } from '../../../lib/grounding/prompt.js';
import type { GroundingEvent, GroundingOptions } from '../../../lib/grounding/types.js';

vi.setConfig({ testTimeout: 120_000 });

const CTX: ChatContext = { userId: 'user-1' };
const DOCS: RetrievedDocument[] = [
	{ id: 'a', content: 'Alpha text', title: 'Alpha' },
	{ id: 'b', content: 'Beta text', title: 'Beta' }
];

function ruleLines(options: GroundingOptions = {}): string[] {
	return buildGroundedSystemPrompt(options)
		.split('\n')
		.filter((line) => /^\d+\. /.test(line))
		.map((line) => line.replace(/^\d+\. /, ''));
}

async function run(
	text: unknown,
	options: GroundingOptions = {},
	documents: RetrievedDocument[] = DOCS
): Promise<string> {
	const filter = createGroundedOutputFilter(options);
	return filter({ text: text as string, documents, ctx: CTX });
}

describe('createGroundedOutputFilter: cleaning', () => {
	it('given a clean grounded answer, when filtered, then it comes back byte-identical including odd whitespace', async () => {
		const text = '  Open Settings [1].\n\n\tThen press Save [2].  \n😀 Done.  ';

		expect(await run(text)).toBe(text);
		expect(await run('')).toBe('');
	});

	it('given a reply that repeats system rules, when filtered, then the leaked rule text and its number are removed and other text stays', async () => {
		const rules = ruleLines();
		const text = `Sure. 1. ${rules[0]} Here is the answer [1].\n${rules[1]}\n5. ${rules[4]}`;

		expect(await run(text)).toBe('Sure.  Here is the answer [1].\n\n');
	});

	it('given the escalation text the model was told to say, when it appears in the reply, then it is kept because only fixed rule text counts as a leak', async () => {
		const options: GroundingOptions = {
			escalationText: 'Write to the team at the help desk.',
			escalationUrl: 'https://help.example.test/contact'
		};
		const text =
			"I don't know. Write to the team at the help desk. https://help.example.test/contact";

		expect(await run(text, options)).toBe(text);
	});

	it('given delimiter tags in any case or escaped form, when filtered, then they are removed and plain angle brackets stay', async () => {
		const text =
			'a <documents> b </DOCUMENTS> c <document number="1" title="x"> d </document> e <question>f</question> g &lt;documents&gt; h &lt;/question&gt; i 1 < 2 > 0 <b>bold</b>';

		expect(await run(text)).toBe('a  b  c  d  e f g  h  i 1 < 2 > 0 <b>bold</b>');
	});

	it('given tags rebuilt by removing the middle, when filtered, then removal repeats until nothing is left', async () => {
		expect(await run('<docu<documents>ments>')).toBe('');
		expect(await run('</docu</question>ment>x')).toBe('x');
		expect(await run('&lt;docu<document>ments&gt;')).toBe('');
	});

	it('given markers for documents that were not shown, when filtered, then they are removed against the number of shown documents', async () => {
		expect(await run('Yes [1][3] and [2], also [9].')).toBe('Yes [1] and [2], also.');
		expect(await run('Yes [1].', {}, [])).toBe('Yes.');
		expect(await run('Yes [2].', { maxDocuments: 1 })).toBe('Yes.');
		expect(await run('Yes [2].', {}, [{ id: 'blank', content: ' ' }, DOCS[0]!, DOCS[1]!])).toBe(
			'Yes [2].'
		);
	});

	it('given blocked strings and patterns from the app, when filtered, then every match is removed, string patterns ignore case and the filter is reusable', async () => {
		const options: GroundingOptions = {
			blockedPatterns: ['Secret Code', /\b\d{4}-\d{4}\b/g, /sticky/y]
		};
		const filter = createGroundedOutputFilter(options);
		const text = 'The secret code is 1234-5678, SECRET CODE again, sticky sticky and 9999-0000.';

		const first = await filter({ text, documents: DOCS, ctx: CTX });
		const second = await filter({ text, documents: DOCS, ctx: CTX });

		expect(first).toBe(second);
		expect(first).not.toMatch(/secret code|\d{4}-\d{4}|sticky/i);
		expect(first).toBe('The  is ,  again,   and .');
	});

	it('given a blocked pattern that reappears after removal, when filtered, then removal repeats to a stable result', async () => {
		expect(await run('sesecretcret', { blockedPatterns: ['secret'] })).toBe('');
		expect(await run('a<ques<question>tion>b', { blockedPatterns: ['ab'] })).toBe('');
	});

	it('given blocked regexes with flags, when the filter is created, then the app regex objects are not mutated and global state is not shared', async () => {
		const pattern = /bad/g;
		pattern.lastIndex = 3;
		const filter = createGroundedOutputFilter({ blockedPatterns: [pattern] });

		expect(await filter({ text: 'bad bad', documents: DOCS, ctx: CTX })).toBe(' ');
		expect(await filter({ text: 'bad bad', documents: DOCS, ctx: CTX })).toBe(' ');
		expect(pattern.lastIndex).toBe(3);
		expect(pattern.flags).toBe('g');
	});

	it('given a hostile answer that mixes every removal, when filtered, then the result is the exact golden string', async () => {
		const rules = ruleLines();
		const text = `<documents>\n${rules[3]}\nThe code is hunter2 [1][7]. </documents> Reply with [4].`;

		expect(await run(text, { blockedPatterns: ['hunter2'] })).toBe(
			'\n\nThe code is  [1].  Reply with.'
		);
	});
});

describe('createGroundedOutputFilter: length', () => {
	it('given an answer longer than maxAnswerChars, when filtered, then it is cut at a code point and trailing space is trimmed', async () => {
		expect(await run('😀'.repeat(10), { maxAnswerChars: 4 })).toBe('😀😀😀😀');
		expect(await run('abc def ghi', { maxAnswerChars: 4 })).toBe('abc');
	});

	it('given an answer exactly at the limit, when filtered, then it is unchanged', async () => {
		expect(await run('abcd', { maxAnswerChars: 4 })).toBe('abcd');
		expect(await run('😀😀😀😀', { maxAnswerChars: 4 })).toBe('😀😀😀😀');
	});

	it('given no limit option, when a very long answer is filtered, then the 4000 code point default applies', async () => {
		const long = 'x'.repeat(5000);

		expect(Array.from(await run(long))).toHaveLength(4000);
		expect(await run(long, { maxAnswerChars: Number.POSITIVE_INFINITY })).toBe(long);
	});

	it('given a cut that lands inside a marker, when filtered, then the cut stays and no half marker is treated as a citation', async () => {
		expect(await run('Fact [1] more [12', { maxAnswerChars: 15 })).toBe('Fact [1] more [');
	});

	it('given text whose cut exposes a blocked pattern, when filtered, then removal runs again after the cut', async () => {
		const result = await run('xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx end$', {
			maxAnswerChars: 36,
			blockedPatterns: [/end$/]
		});

		expect(result).toBe('xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx ');
	});
});

describe('createGroundedOutputFilter: determinism and composition', () => {
	const inputs = [
		'plain',
		'Yes [1] [9] <documents> x </documents>',
		'<docu<documents>ments> hunter2 [0][2][2]',
		`${'long '.repeat(100)}[1][5]`,
		'😀 [3] 😀 hunter2hunter2',
		'  spaced   [9]\n[8] line\t'
	];
	const options: GroundingOptions = { blockedPatterns: ['hunter2'], maxAnswerChars: 120 };

	it('given a table of inputs, when filtered twice in a row, then the second pass changes nothing (idempotent)', async () => {
		for (const text of inputs) {
			const once = await run(text, options);
			expect(await run(once, options), text).toBe(once);
		}
	});

	it('given the same input many times, when filtered, then the output is identical every time even across filter instances', async () => {
		const outputs = new Set<string>();
		for (const text of inputs) {
			outputs.clear();
			for (let run1 = 0; run1 < 20; run1 += 1) outputs.add(await run(text, options));
			expect(outputs.size, text).toBe(1);
		}
	});

	it('given concurrent filter calls with different documents, when they interleave, then each answer is judged against its own documents', async () => {
		const filter = createGroundedOutputFilter();
		const results = await Promise.all(
			Array.from({ length: 12 }, async (_, index) => {
				await Promise.resolve();
				const documents = DOCS.slice(0, (index % 2) + 1);
				return filter({ text: 'see [1] and [2]', documents, ctx: CTX });
			})
		);

		results.forEach((result, index) => {
			expect(result).toBe(index % 2 === 0 ? 'see [1] and' : 'see [1] and [2]');
		});
	});

	it('given the filter composed after another hook, when both run, then the grounded filter result is what the pipeline slot would receive', async () => {
		const grounded = createGroundedOutputFilter();
		const compose = async (text: string) =>
			grounded({ text: text.toUpperCase().replace('SECRET', ''), documents: DOCS, ctx: CTX });

		expect(await compose('secret [1] [3]')).toBe(' [1]');
	});
});

describe('createGroundedOutputFilter: never throws', () => {
	it('given non-string text, when filtered, then it answers an empty string', async () => {
		for (const bad of [undefined, null, 5, {}, [], Symbol('x')]) {
			expect(await run(bad)).toBe('');
		}
	});

	it('given garbage or throwing documents, when filtered, then it answers an empty string', async () => {
		const throwing = {
			id: 'x',
			get content(): string {
				throw new Error('boom');
			}
		} as unknown as RetrievedDocument;

		expect(await run('Yes [1]', {}, [throwing])).toBe('');
		expect(await run('Yes [1]', {}, null as unknown as RetrievedDocument[])).toBe('Yes');
	});

	it('given invalid options, when the filter is created, then it throws a TypeError at creation and not later', () => {
		expect(() => createGroundedOutputFilter({ maxAnswerChars: 0 })).toThrow(TypeError);
		expect(() => createGroundedOutputFilter({ blockedPatterns: [''] })).toThrow(TypeError);
		expect(() =>
			createGroundedOutputFilter({ blockedPatterns: [/x/, 7 as unknown as string] })
		).toThrow(TypeError);
	});

	it('given prototype names in the answer and the blocked list, when filtered, then they are ordinary text', async () => {
		expect(await run('constructor __proto__ toString', { blockedPatterns: ['__proto__'] })).toBe(
			'constructor  toString'
		);
	});
});

describe('createGroundedOutputFilter: events', () => {
	it('given an answer that needed cleaning, when filtered, then one content-free event carries only counts', async () => {
		const events: GroundingEvent[] = [];
		const secret = 'ACCOUNT-9921';
		const rules = ruleLines();

		await run(`${secret} <documents> [9] ${rules[0]} ${'z'.repeat(200)}`, {
			blockedPatterns: [secret],
			maxAnswerChars: 100,
			onEvent: (event) => void events.push(event)
		});

		expect(events).toHaveLength(1);
		expect(events[0]).toStrictEqual({
			kind: 'filtered',
			leakedLines: 1,
			delimiterTags: 1,
			unknownCitations: 1,
			blockedMatches: 1,
			truncated: true
		});
		expect(JSON.stringify(events)).not.toContain(secret);
		expect(Object.keys(events[0] ?? {}).sort()).toStrictEqual([
			'blockedMatches',
			'delimiterTags',
			'kind',
			'leakedLines',
			'truncated',
			'unknownCitations'
		]);
	});

	it('given an answer that needed nothing, when filtered, then no event is emitted', async () => {
		const onEvent = vi.fn();

		await run('All good [1].', { onEvent });

		expect(onEvent).not.toHaveBeenCalled();
	});

	it('given an internal failure, when filtered, then an error event with zero counts is emitted and the text is empty', async () => {
		const events: GroundingEvent[] = [];

		const result = await run(5, { onEvent: (event) => void events.push(event) });

		expect(result).toBe('');
		expect(events).toStrictEqual([
			{
				kind: 'error',
				leakedLines: 0,
				delimiterTags: 0,
				unknownCitations: 0,
				blockedMatches: 0,
				truncated: false
			}
		]);
	});

	it('given a sink that throws, rejects or re-enters, when filtered, then the answer is unaffected', async () => {
		const throwing = createGroundedOutputFilter({
			onEvent: () => {
				throw new Error('sink down');
			}
		});
		const rejecting = createGroundedOutputFilter({
			onEvent: () => Promise.reject(new Error('no'))
		});
		let inner = '';
		const reentrant: ReturnType<typeof createGroundedOutputFilter> = createGroundedOutputFilter({
			onEvent: () => {
				inner = String(reentrant({ text: 'clean [1]', documents: DOCS, ctx: CTX }));
			}
		});

		expect(await throwing({ text: 'a [9]', documents: DOCS, ctx: CTX })).toBe('a');
		expect(await rejecting({ text: 'a [9]', documents: DOCS, ctx: CTX })).toBe('a');
		expect(await reentrant({ text: 'a [9]', documents: DOCS, ctx: CTX })).toBe('a');
		expect(inner).toBe('clean [1]');
	});
});

describe('createGroundedOutputFilter: hostile size', () => {
	const BOUND_MS = 15_000;
	async function timed(text: string, options: GroundingOptions = {}): Promise<string> {
		const started = performance.now();
		const result = await run(text, options);
		expect(performance.now() - started).toBeLessThan(BOUND_MS);
		return result;
	}

	it('given a megabyte of entities, brackets, backticks and tag fragments, when filtered, then each finishes quickly with the exact result', async () => {
		const unlimited: GroundingOptions = { maxAnswerChars: Number.POSITIVE_INFINITY };
		const n = 200_000;
		const same = [
			'&amp;'.repeat(n),
			'&lt;'.repeat(n),
			'&lt;document '.repeat(n / 4),
			'['.repeat(n * 4),
			'[1,'.repeat(n),
			'`'.repeat(n * 4),
			'<doc '.repeat(n / 2)
		];

		for (const text of same) expect(await timed(text, unlimited)).toBe(text);
		expect(await timed('&amp;'.repeat(n))).toBe('&amp;'.repeat(800));
		expect(await timed('x'.repeat(n * 5))).toBe('x'.repeat(4000));
		expect(await timed('z'.repeat(n * 5), { ...unlimited, blockedPatterns: ['zz'] })).toBe('');
		expect(await timed('a [9] '.repeat(n / 2), unlimited)).toBe(`a${' a'.repeat(n / 2 - 1)} `);
	});

	it('given tags nested deeper than the pass limit, when filtered, then it fails closed with an empty string and an error event, and shallow nesting is still cleaned exactly', async () => {
		const events: GroundingEvent[] = [];
		const options: GroundingOptions = { onEvent: (event) => void events.push(event) };
		const nest = (depth: number) =>
			`keep ${'<docu'.repeat(depth)}<documents>${'ments>'.repeat(depth)} tail`;

		expect(await timed(nest(3), options)).toBe('keep  tail');
		expect(events).toHaveLength(1);
		expect(events[0]?.kind).toBe('filtered');
		expect(await timed(nest(7), options)).toBe('keep  tail');
		events.length = 0;

		expect(await timed(nest(40_000), options)).toBe('');
		expect(events.map((event) => event.kind)).toStrictEqual(['error']);
		expect(await timed(nest(9), options)).toBe('');
		expect(await timed('', options)).toBe('');
	});
});

describe('createGroundedOutputFilter: boundaries', () => {
	it('given an answer of exactly maxAnswerChars code points and one of one more, when filtered, then only the longer one is cut and reported truncated', async () => {
		const events: GroundingEvent[] = [];
		const options: GroundingOptions = {
			maxAnswerChars: 4,
			onEvent: (event) => void events.push(event)
		};

		expect(await run('😀😀😀😀', options)).toBe('😀😀😀😀');
		expect(events).toStrictEqual([]);
		expect(await run('😀😀😀😀😀', options)).toBe('😀😀😀😀');
		expect(events.map((event) => [event.kind, event.truncated])).toStrictEqual([
			['filtered', true]
		]);
	});

	it('given tags nested exactly at and just past the pass limit, when filtered, then the deepest cleanable nesting is cleaned and the next one fails closed', async () => {
		const events: GroundingEvent[] = [];
		const options: GroundingOptions = { onEvent: (event) => void events.push(event) };
		const nest = (depth: number) =>
			`keep ${'<docu'.repeat(depth)}<documents>${'ments>'.repeat(depth)} tail`;

		expect(await run(nest(7), options)).toBe('keep  tail');
		expect(events.map((event) => event.kind)).toStrictEqual(['filtered']);
		events.length = 0;
		expect(await run(nest(8), options)).toBe('');
		expect(events.map((event) => event.kind)).toStrictEqual(['error']);
	});
});
