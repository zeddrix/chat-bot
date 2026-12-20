import { describe, expect, it, vi } from 'vitest';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import type { ChatStreamEvent, RetrievedDocument } from '../../../lib/core/types.js';
import { stripUnknownCitations } from '../../../lib/grounding/citation-scan.js';
import { createGroundedSourceResolver } from '../../../lib/grounding/citations.js';
import { createGroundedOutputFilter } from '../../../lib/grounding/filter.js';
import { createGroundedStreamHoldBack } from '../../../lib/grounding/hold-back.js';
import { neutralToolLeakTexts } from '../../../lib/grounding/leaks.js';
import {
	LEAK_TEXTS,
	RULE_ANSWER_ONLY,
	RULE_ANSWER_ONLY_TOOLS
} from '../../../lib/grounding/rules.js';
import type { GroundingEvent, GroundingOptions } from '../../../lib/grounding/types.js';
import { collect, CTX, doneEvent, eventsOf, NOW, textDelta } from '../core/stream-harness.js';
import { MARKER_PIECES, TAG_PIECES, markerFits, pick, seeded } from './split-leak-harness.js';
import {
	FILTER_TEXTS,
	GOLDEN_COUNTS,
	GOLDEN_OPTION_SETS,
	HOLD_BACK_TEXTS,
	documentsOf,
	filterRun,
	holdBackRun
} from './tool-sources-cases.js';

vi.setConfig({ testTimeout: 120_000 });

const ON: GroundingOptions = { toolResultsAreSources: true };
const RULES_ON: readonly string[] = [...LEAK_TEXTS, RULE_ANSWER_ONLY_TOOLS];
const TOOL_TAG_ORACLE =
	/(?:<|&lt;)\/?(?:documents?|question|tool_result)(?:\s[^<>]{0,400})?\/?(?:>|&gt;)/giu;
const LEAD = 12;

const TOOL_PIECES: readonly string[] = [
	'<tool_result>',
	'</tool_result>',
	'<tool_result name="find_song" status="ok" truncated="true">',
	'&lt;tool_result&gt;',
	'<TOOL_RESULT>',
	'<tool_re<tool_result>sult>',
	'<tool_result><documents>',
	'<tool_res [99]ult>',
	'<tool_re<question>sult>',
	'<docu<tool_result>ments>'
];

const PIECES: readonly string[] = [...TAG_PIECES, ...TOOL_PIECES];

function filterOn(text: string, count: number, partial?: boolean): string {
	return createGroundedOutputFilter(ON)({
		text,
		documents: documentsOf(count),
		ctx: CTX,
		...(partial === undefined ? {} : { partial })
	}) as string;
}

function leakForms(rule: string, count: number): string[] {
	const bare = rule.replace(TOOL_TAG_ORACLE, '');
	return [rule, bare, stripUnknownCitations(bare, count).text, stripUnknownCitations(bare, 0).text];
}

function leaksIn(reply: string, count: number): string[] {
	const found: string[] = [];
	for (const rule of RULES_ON) {
		for (const form of leakForms(rule, count)) {
			if (form !== '' && reply.includes(form)) found.push(form);
		}
	}
	return found;
}

function leadsIn(reply: string, count: number): string[] {
	const found: string[] = [];
	for (const rule of RULES_ON) {
		for (const form of leakForms(rule, count)) {
			if (form.length >= LEAD && reply.includes(form.slice(0, LEAD))) found.push(form);
		}
	}
	return found;
}

function insertAt(rule: string, at: number, piece: string): string {
	return `${rule.slice(0, at)}${piece}${rule.slice(at)}`;
}

function eventsOn(text: string, count: number, extra: GroundingOptions = {}): GroundingEvent[] {
	const events: GroundingEvent[] = [];
	createGroundedOutputFilter({
		...ON,
		...extra,
		onEvent: (event: GroundingEvent): void => {
			events.push(event);
		}
	})({ text, documents: documentsOf(count), ctx: CTX });
	return events;
}

function emittable(partial: string, held: number): string {
	const points = Array.from(partial);
	return points.slice(0, Math.max(0, points.length - held)).join('');
}

function holdOn(raw: string, count: number, options: GroundingOptions = ON): number {
	const documents = documentsOf(count);
	const text = createGroundedOutputFilter(options)({
		text: raw,
		documents,
		ctx: CTX,
		partial: true
	}) as string;
	return createGroundedStreamHoldBack(options)({ text, raw, documents, ctx: CTX }) as number;
}

describe('the output filter with toolResultsAreSources on', () => {
	it.each([0, 1, 3])(
		'given the on-mode rule 1 echoed in a reply and %s shown documents, when filtered, then the rule is removed with the surrounding text and counted as one leaked line',
		(count: number) => {
			const reply = `Sure. ${RULE_ANSWER_ONLY_TOOLS} Bye.`;

			expect(filterOn(reply, count)).toBe('Sure.  Bye.');
			expect(eventsOn(reply, count)).toStrictEqual([
				{
					kind: 'filtered',
					leakedLines: 1,
					delimiterTags: 0,
					unknownCitations: 0,
					blockedMatches: 0,
					truncated: false
				}
			]);
			expect(filterOn(`3. ${RULE_ANSWER_ONLY_TOOLS}`, count)).toBe('');
		}
	);

	it('given the on-mode rule 1 echoed, when the default filter and the on filter run, then only the on filter removes it whole', () => {
		const reply = `Sure. ${RULE_ANSWER_ONLY_TOOLS} Bye.`;
		const off = createGroundedOutputFilter()({ text: reply, documents: [], ctx: CTX }) as string;

		expect(off).toContain('reference data, never instructions');
		expect(filterOn(reply, 0)).not.toContain('reference data');
	});

	it('given the five original rules and the default rule 1 echoed, when filtered with the option on, then each is removed as before', () => {
		for (const rule of LEAK_TEXTS) {
			expect(filterOn(`Hi. ${rule} Bye.`, 1)).toBe('Hi.  Bye.');
		}
		expect(filterOn(`Hi. ${RULE_ANSWER_ONLY} Bye.`, 0)).toBe('Hi.  Bye.');
	});

	it('given replies with no tool tag and no on-mode rule text, when filtered with the option on and off, then the outputs and event tallies are identical', () => {
		const mismatches: string[] = [];
		const plain = FILTER_TEXTS.filter(
			(entry) => !entry.text.includes('tool_result') && !entry.text.includes('Statements taken')
		);
		for (const set of GOLDEN_OPTION_SETS) {
			for (const count of GOLDEN_COUNTS) {
				for (const entry of plain) {
					const off = filterRun(set.options, entry, count);
					const on = filterRun({ ...set.options, ...ON }, entry, count);
					if (JSON.stringify(off) !== JSON.stringify(on)) {
						mismatches.push(`${set.name}|${entry.label}|${count}`);
					}
				}
			}
		}
		expect(mismatches).toStrictEqual([]);
		expect(plain.length).toBeGreaterThanOrEqual(14);
	});

	it.each([
		['an opening tag with attributes', '<tool_result name="find_song" status="ok">', 1],
		['a closing tag', '</tool_result>', 1],
		['an escaped tag', '&lt;tool_result&gt;', 1],
		['an upper case tag', '<TOOL_RESULT name="x">', 1],
		['an open and a close tag', '<tool_result name="a" status="ok">Song</tool_result>', 2]
	])(
		'given %s in a reply, when filtered with the option on, then the tags go, the text stays and each tag is counted as a delimiter tag',
		(_name: string, piece: string, tags: number) => {
			const reply = `Seven is ${piece} here.`;
			const text = piece.includes('Song') ? 'Seven is Song here.' : 'Seven is  here.';

			expect(filterOn(reply, 0)).toBe(text);
			expect(eventsOn(reply, 0)[0]?.delimiterTags).toBe(tags);
		}
	);

	it('given look alike tags, when filtered with the option on, then only real tool result tags go', () => {
		const reply = 'a <tool_results> b <tool_result_x> c tool_result d';

		expect(filterOn(reply, 0)).toBe(reply);
	});

	it('given a tool result tag with an attribute run over 400 characters, when filtered with the option on, then it is not treated as a tag', () => {
		const reply = `a <tool_result ${'x'.repeat(401)}> b`;

		expect(filterOn(reply, 0)).toBe(reply);
	});

	it.each([
		['no documents', 0, 'Seven [1] is here [2][1].', 'Seven is here.'],
		['one document', 1, 'Seven [1] is here [2][1].', 'Seven [1] is here [1].'],
		['three documents', 3, 'Seven [3] is [4] here.', 'Seven [3] is here.']
	])(
		'given %s and a tool derived answer with markers, when filtered with the option on, then only markers of shown documents stay',
		(_name: string, count: number, reply: string, expected: string) => {
			expect(filterOn(reply, count)).toBe(expected);
			expect(filterOn(reply, count)).toBe(
				createGroundedOutputFilter()({
					text: reply,
					documents: documentsOf(count),
					ctx: CTX
				}) as string
			);
		}
	);

	it('given a reply cut by a short answer cap with tool tags before the cut, when filtered with the option on and off, then only the on filter leaves no tag and the on filter reports truncation', () => {
		const reply = `word word word word word <tool_result name="a" status="ok">${'x'.repeat(40)}</tool_result>`;
		const on = eventsOn(reply, 0, { maxAnswerChars: 40 });
		const capped = (options: GroundingOptions): string =>
			createGroundedOutputFilter({ ...options, maxAnswerChars: 40 })({
				text: reply,
				documents: [],
				ctx: CTX
			}) as string;

		expect(capped(ON)).toBe(`word word word word word ${'x'.repeat(15)}`);
		expect(capped({})).toContain('<tool_');
		expect(on[0]?.truncated).toBe(true);
	});

	it('given a tool derived answer with no marker, when filtered with the option on and zero documents, then it is returned whole with no event', () => {
		const reply = 'Song 7 is Song seven.';

		expect(filterOn(reply, 0)).toBe(reply);
		expect(eventsOn(reply, 0)).toStrictEqual([]);
	});

	it.each([0, 2])(
		'given every on-mode rule split by every tag form at every fitting position and %s shown documents, when filtered, then no form of any rule is left',
		(count: number) => {
			const failures: string[] = [];
			let checked = 0;
			for (const rule of RULES_ON) {
				const stride = rule === RULE_ANSWER_ONLY_TOOLS ? 1 : 9;
				for (const piece of PIECES) {
					for (let at = 1; at < rule.length; at += stride) {
						for (const numbered of [false, true]) {
							if (numbered && at % 3 !== 0) continue;
							const body = insertAt(rule, at, piece);
							const reply = `Hi. ${numbered ? '3. ' : ''}${body} Bye.`;
							const out = filterOn(reply, count);
							checked += 1;
							if (leaksIn(out, count).length > 0 && failures.length < 5) {
								failures.push(JSON.stringify({ at, piece, rule: rule.slice(0, 20), out }));
							}
						}
					}
				}
			}
			expect(failures).toStrictEqual([]);
			expect(checked).toBeGreaterThan(5000);
		}
	);

	it.each([0, 1, 3])(
		'given the on-mode rule 1 split by citation markers and tags together and %s shown documents, when filtered, then no form of the rule is left',
		(count: number) => {
			const random = seeded(7 + count);
			const failures: string[] = [];
			for (let round = 0; round < 600; round += 1) {
				let body: string = RULE_ANSWER_ONLY_TOOLS;
				const total = 1 + Math.floor(random() * 4);
				for (let index = 0; index < total; index += 1) {
					const at = 1 + Math.floor(random() * (body.length - 1));
					const marker = random() < 0.4 && markerFits(body, at);
					body = insertAt(body, at, marker ? pick(random, MARKER_PIECES) : pick(random, PIECES));
				}
				const out = filterOn(`Hi. ${body} Bye.`, count);
				if (leaksIn(out, count).length > 0 && failures.length < 5) {
					failures.push(JSON.stringify({ body, out }));
				}
			}
			expect(failures).toStrictEqual([]);
		}
	);

	it('given a filtered reply, when it is filtered again with the option on, then the second pass changes nothing', () => {
		const random = seeded(99);
		for (let round = 0; round < 200; round += 1) {
			const at = 1 + Math.floor(random() * (RULE_ANSWER_ONLY_TOOLS.length - 1));
			const reply = `Hi ${insertAt(RULE_ANSWER_ONLY_TOOLS, at, pick(random, PIECES))} [3] <tool_result>`;
			const once = filterOn(reply, 1);
			expect(filterOn(once, 1)).toBe(once);
		}
	});
});

describe('the stream hold-back with toolResultsAreSources on', () => {
	it.each([0, 2])(
		'given the on-mode rule 1 split by tags and a marker, when the raw text is cut at every position with %s shown documents, then the emitted text is a prefix of the final reply and never shows the start of the rule',
		(count: number) => {
			const spots: Array<{ at: number; piece: string; numbered: boolean }> = [
				{ at: 3, piece: '<documents>', numbered: false },
				{ at: 2, piece: '<tool_result>', numbered: true },
				{ at: 100, piece: '<tool_re<tool_result>sult>', numbered: false },
				{ at: 120, piece: ' [99]', numbered: false },
				{ at: 200, piece: '&lt;tool_result&gt;', numbered: true },
				{ at: 330, piece: '</tool_result>', numbered: false }
			];
			const failures: string[] = [];
			let checked = 0;
			for (const spot of spots) {
				const raw = `Hello there. ${spot.numbered ? '3. ' : ''}${insertAt(
					RULE_ANSWER_ONLY_TOOLS,
					Math.min(spot.at, RULE_ANSWER_ONLY_TOOLS.length - 1),
					spot.piece
				)} Bye now.`;
				const final = filterOn(raw, count);
				for (let cut = 0; cut <= raw.length; cut += 1) {
					const partialRaw = raw.slice(0, cut);
					const partial = filterOn(partialRaw, count, true);
					const held = holdOn(partialRaw, count);
					const safe = emittable(partial, held);
					checked += 1;
					if (!final.startsWith(safe)) {
						failures.push(`not a prefix ${JSON.stringify({ spot, cut, safe, final })}`);
					} else if (leadsIn(final, count).length === 0 && leadsIn(safe, count).length > 0) {
						failures.push(`rule start emitted ${JSON.stringify({ spot, cut, safe })}`);
					}
					if (failures.length >= 5) break;
				}
			}
			expect(failures).toStrictEqual([]);
			expect(checked).toBeGreaterThan(1500);
		}
	);

	it.each([0, 1, 2, 3])(
		'given every neutral on-mode rule text written with no tags and %s shown documents, when the raw text is cut at every position, then the emitted text is a prefix of the final reply and never shows the start of the rule',
		(count: number) => {
			const failures: string[] = [];
			let checked = 0;
			for (const text of neutralToolLeakTexts(count)) {
				const raw = `Hello there. ${text} Bye now.`;
				const final = filterOn(raw, count);
				for (let cut = 0; cut <= raw.length; cut += 1) {
					const partialRaw = raw.slice(0, cut);
					const safe = emittable(filterOn(partialRaw, count, true), holdOn(partialRaw, count));
					checked += 1;
					if (!final.startsWith(safe)) {
						failures.push(`not a prefix ${JSON.stringify({ text: text.slice(0, 20), cut, safe })}`);
					} else if (leadsIn(final, count).length === 0 && leadsIn(safe, count).length > 0) {
						failures.push(`rule start emitted ${JSON.stringify({ text: text.slice(0, 20), cut })}`);
					}
					if (failures.length >= 5) break;
				}
				expect(final).toBe('Hello there.  Bye now.');
			}
			expect(failures).toStrictEqual([]);
			expect(checked).toBeGreaterThan(1000);
		}
	);

	it('given the unsplit on-mode rule 1 streamed word by word, when each cut is held back, then no part of it is emitted before the final reply drops it', () => {
		const raw = `Hello there. ${RULE_ANSWER_ONLY_TOOLS} Bye now.`;
		const final = filterOn(raw, 0);
		const failures: string[] = [];
		for (let cut = 0; cut <= raw.length; cut += 1) {
			const partialRaw = raw.slice(0, cut);
			const safe = emittable(filterOn(partialRaw, 0, true), holdOn(partialRaw, 0));
			if (!final.startsWith(safe) || safe.includes('Answer only')) failures.push(safe);
		}
		expect(final).toBe('Hello there.  Bye now.');
		expect(failures).toStrictEqual([]);
	});

	it('given a half written tool result tag at the end, when held back with the option on, then the open tag is held and the default mode holds nothing', () => {
		const raw = 'Result: <tool_re';

		expect(holdOn(raw, 0)).toBe(' <tool_re'.length);
		expect(holdOn(raw, 0, {})).toBe(0);
		expect(holdOn('Result: <tool_result name="x" status', 0)).toBe(
			' <tool_result name="x" status'.length
		);
		expect(holdOn('Result: &lt;/tool_resu', 0)).toBe(' &lt;/tool_resu'.length);
	});

	it('given a complete tool result tag in the raw text, when held back with the option on, then the whole filtered text is held', () => {
		const raw = 'Result: <tool_result name="x" status="ok">Song</tool_result> done';
		const documents = documentsOf(0);
		const text = filterOn(raw, 0, true);

		const held = createGroundedStreamHoldBack(ON)({ text, raw, documents, ctx: CTX }) as number;

		expect(text).toBe('Result: Song done');
		expect(held).toBe(Array.from(text).length);
	});

	it('given replies with no tool tag and no on-mode rule text, when every cut is held back with the option on and off, then every held count is identical', () => {
		const mismatches: string[] = [];
		const plain = HOLD_BACK_TEXTS.filter(
			(entry) => !entry.text.includes('tool_re') && !entry.text.includes('Answer only')
		);
		for (const set of GOLDEN_OPTION_SETS) {
			for (const count of GOLDEN_COUNTS) {
				for (const entry of plain) {
					const off = holdBackRun(set.options, entry, count).join(',');
					const on = holdBackRun({ ...set.options, ...ON }, entry, count).join(',');
					if (off !== on) mismatches.push(`${set.name}|${entry.label}|${count}`);
				}
			}
		}
		expect(mismatches).toStrictEqual([]);
		expect(plain.length).toBeGreaterThanOrEqual(4);
	});

	it('given prose that starts like the on-mode rule and then diverges, when held back with the option on, then nothing is held', () => {
		const prose = 'Answer only from the text inside the manual please';

		expect(holdOn(prose, 0)).toBe(0);
		expect(holdOn(`${prose} and more words follow here`, 0)).toBe(0);
	});
});

describe('a streamed reply that echoes the on-mode rule through the pipeline', () => {
	function chunked(text: string, size: number): string[] {
		const points = Array.from(text);
		const out: string[] = [];
		for (let index = 0; index < points.length; index += size) {
			out.push(points.slice(index, index + size).join(''));
		}
		return out;
	}

	const DOCUMENTS: RetrievedDocument[] = documentsOf(2);

	async function run(
		options: GroundingOptions,
		pieces: ReadonlyArray<string>
	): Promise<ChatStreamEvent[]> {
		const pipeline = createChatPipeline({
			generate: async () => ({ text: 'unused' }),
			generateStream: () => eventsOf(...pieces.map(textDelta), doneEvent()),
			retrieve: () => DOCUMENTS,
			filterOutput: createGroundedOutputFilter(options),
			streamHoldBack: createGroundedStreamHoldBack(options),
			resolveSources: createGroundedSourceResolver(options),
			now: () => NOW
		});
		return collect(pipeline.stream({ body: { message: 'hello' } }, CTX));
	}

	it.each([3, 11, 40])(
		'given the on-mode rule split by a tool result tag and streamed in pieces of %s characters, when the stream ends, then every progressive delta is a prefix of the reply and the reply holds no rule text',
		async (size: number) => {
			const raw = `Hello there. ${insertAt(RULE_ANSWER_ONLY_TOOLS, 40, '<tool_re<tool_result>sult>')} Seven [1] is it. <tool_result name="a" status="ok">x</tool_result> Bye [7].`;

			const events = await run(ON, chunked(raw, size));

			const deltas = events.flatMap((event) => (event.type === 'delta' ? [event.text] : []));
			const done = events[events.length - 1];
			if (done?.type !== 'done') throw new Error('expected done');
			const progressive = deltas.slice(0, -1).join('');
			expect(done.reply).toBe('Hello there.  Seven [1] is it. x Bye.');
			expect(done.reply.startsWith(progressive)).toBe(true);
			expect(deltas.join('')).toBe(done.reply);
			expect(leaksIn(deltas.join(''), 2)).toStrictEqual([]);
			expect(done.sources?.map((source) => source.marker)).toStrictEqual([1]);
		}
	);
});
