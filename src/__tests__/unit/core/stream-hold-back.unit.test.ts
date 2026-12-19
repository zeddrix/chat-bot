import { describe, expect, it, vi } from 'vitest';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import type {
	ChatPipelineConfig,
	ChatStreamDoneEvent,
	ChatStreamEvent,
	RetrievedDocument
} from '../../../lib/core/types.js';
import { createGroundedOutputFilter } from '../../../lib/grounding/filter.js';
import { createGroundedStreamHoldBack } from '../../../lib/grounding/hold-back.js';
import { LEAK_TEXTS } from '../../../lib/grounding/rules.js';
import type { GroundingOptions } from '../../../lib/grounding/types.js';
import {
	CTX,
	NOW,
	SECRET,
	collect,
	doneEvent,
	eventsOf,
	textDelta,
	typesOf
} from './stream-harness.js';

const DOCUMENTS: RetrievedDocument[] = [
	{ id: 'a', title: 'Alpha', content: 'Alpha text', url: '/alpha' },
	{ id: 'b', title: 'Beta', content: 'Beta text', url: '/beta' },
	{ id: 'c', title: 'Gamma', content: 'Gamma text' }
];

function pipelineFor(pieces: ReadonlyArray<string>, overrides: Partial<ChatPipelineConfig> = {}) {
	return createChatPipeline({
		generate: async () => ({ text: 'unused' }),
		generateStream: () => eventsOf(...pieces.map(textDelta), doneEvent()),
		retrieve: () => DOCUMENTS,
		now: () => NOW,
		...overrides
	});
}

async function run(
	pieces: ReadonlyArray<string>,
	overrides: Partial<ChatPipelineConfig> = {}
): Promise<ChatStreamEvent[]> {
	return collect(pipelineFor(pieces, overrides).stream({ body: { message: 'hello' } }, CTX));
}

function deltasOf(events: ReadonlyArray<ChatStreamEvent>): string[] {
	return events.flatMap((event) => (event.type === 'delta' ? [event.text] : []));
}

function doneOf(events: ReadonlyArray<ChatStreamEvent>): ChatStreamDoneEvent {
	const last = events[events.length - 1];
	if (last?.type !== 'done') throw new Error(`expected done, got ${last?.type}`);
	return last;
}

function progressive(events: ReadonlyArray<ChatStreamEvent>): string {
	return deltasOf(events).slice(0, -1).join('');
}

function chunked(text: string, size: number): string[] {
	const points = Array.from(text);
	const out: string[] = [];
	for (let index = 0; index < points.length; index += size) {
		out.push(points.slice(index, index + size).join(''));
	}
	return out;
}

const ESC = String.fromCharCode(27);
const ESCAPE_SEQUENCE = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

const identity: NonNullable<ChatPipelineConfig['filterOutput']> = ({ text }) => text;

describe('stream hold-back in the pipeline', () => {
	it('given a filter and no hook, when a 700 character answer streams, then at most 188 characters go out before the end and the final delta completes the reply', async () => {
		const text = 'abcdefghij'.repeat(70);

		const events = await run(chunked(text, 14), { filterOutput: identity });

		const deltas = deltasOf(events);
		expect(deltas.length).toBeGreaterThan(1);
		expect(progressive(events).length).toBeLessThanOrEqual(188);
		expect(progressive(events).length).toBeGreaterThan(0);
		expect(deltas[deltas.length - 1]?.length).toBeGreaterThanOrEqual(512);
		expect(deltas.join('')).toBe(text);
		expect(doneOf(events).reply).toBe(text);
	});

	it('given a short answer and a filter, when it streams, then the only delta is the final flush after the filter ran', async () => {
		const events = await run(['Hello ', 'there'], { filterOutput: identity });

		expect(typesOf(events)).toStrictEqual(['meta', 'delta', 'done']);
		expect(deltasOf(events)).toStrictEqual(['Hello there']);
	});

	it('given a hook that holds back 10 code points, when an answer streams, then progressive text stops 10 code points before the end and the rest comes at the end', async () => {
		const hook = vi.fn(() => 10);
		const text = 'x'.repeat(400);

		const events = await run(chunked(text, 20), { filterOutput: identity, streamHoldBack: hook });

		expect(progressive(events).length).toBeGreaterThan(300);
		expect(progressive(events).length).toBeLessThanOrEqual(390);
		expect(deltasOf(events).join('')).toBe(text);
		const call = hook.mock.calls[0] as unknown as [
			{ text: string; documents: unknown; ctx: unknown }
		];
		expect(typeof call[0].text).toBe('string');
		expect(call[0].documents).toStrictEqual(DOCUMENTS);
		expect(call[0].ctx).toBe(CTX);
	});

	it('given a hook that returns zero, when an answer streams, then everything the filter returned is emitted progressively', async () => {
		const text = 'y'.repeat(300);

		const events = await run(chunked(text, 20), {
			filterOutput: identity,
			streamHoldBack: () => 0
		});

		const deltas = deltasOf(events);
		expect(deltas.join('')).toBe(text);
		expect(progressive(events).length).toBeGreaterThan(200);
	});

	it.each([
		['NaN', () => Number.NaN],
		['a negative number', () => -1],
		['a fraction', () => 1.5],
		['a string', () => 'ten' as unknown as number],
		['infinity', () => Number.POSITIVE_INFINITY],
		[
			'a throw',
			() => {
				throw new Error('hook failed');
			}
		],
		['a rejection', () => Promise.reject(new Error('hook rejected'))]
	])(
		'given a hook that returns %s, when an answer streams, then nothing is emitted progressively and the final delta carries the whole reply',
		async (_name, hook) => {
			const text = 'z'.repeat(300);

			const events = await run(chunked(text, 20), { filterOutput: identity, streamHoldBack: hook });

			expect(deltasOf(events)).toStrictEqual([text]);
			expect(doneOf(events).reply).toBe(text);
		}
	);

	it('given a hook that holds back more than the text, when an answer streams, then only the final delta is sent', async () => {
		const events = await run(chunked('w'.repeat(200), 20), {
			filterOutput: identity,
			streamHoldBack: () => 10_000
		});

		expect(deltasOf(events)).toStrictEqual(['w'.repeat(200)]);
	});

	it('given no filter, when an answer streams, then deltas pass through one to one, the hook is never called and no hold-back applies', async () => {
		const hook = vi.fn(() => 500);

		const events = await run(['one ', 'two ', 'three'], { streamHoldBack: hook });

		expect(deltasOf(events)).toStrictEqual(['one ', 'two ', 'three']);
		expect(hook).not.toHaveBeenCalled();
	});

	it('given a filter, when the answer streams, then every progressive call is marked partial and exactly one final call is not', async () => {
		const calls: Array<boolean | undefined> = [];
		const filterOutput: NonNullable<ChatPipelineConfig['filterOutput']> = ({ text, partial }) => {
			calls.push(partial);
			return text;
		};

		await run(chunked('q'.repeat(400), 25), { filterOutput, streamHoldBack: () => 0 });

		expect(calls.slice(0, -1).every((flag) => flag === true)).toBe(true);
		expect(calls.slice(0, -1).length).toBeGreaterThan(3);
		expect(calls[calls.length - 1]).toBeUndefined();
		expect(calls.filter((flag) => flag === undefined)).toHaveLength(1);
	});

	it('given a filter that fails only on partial text, when the answer streams, then those attempts are skipped and the final reply is complete', async () => {
		const filterOutput: NonNullable<ChatPipelineConfig['filterOutput']> = ({ text, partial }) => {
			if (partial) throw new Error('not ready');
			return text;
		};

		const events = await run(chunked('v'.repeat(200), 20), {
			filterOutput,
			streamHoldBack: () => 0
		});

		expect(deltasOf(events)).toStrictEqual(['v'.repeat(200)]);
	});

	it('given a filter that fails on the final text, when the answer streams, then an error at output follows and one unavailable event is sent', async () => {
		const seen: string[] = [];
		const filterOutput: NonNullable<ChatPipelineConfig['filterOutput']> = ({ text, partial }) => {
			if (!partial) throw new Error('final failure');
			return text;
		};

		const events = await run(chunked('u'.repeat(100), 20), {
			filterOutput,
			onEvent: (event) => {
				seen.push(event.kind);
			}
		});

		const last = events[events.length - 1];
		expect(last?.type === 'error' ? last.stage : '').toBe('output');
		expect(seen).toStrictEqual(['unavailable']);
	});

	it('given a filter that rewrites earlier text, when the answer streams, then text already sent is never retracted and the done reply stays authoritative', async () => {
		const text = '0123456789'.repeat(30);
		const filterOutput: NonNullable<ChatPipelineConfig['filterOutput']> = ({
			text: given,
			partial
		}) => (partial ? given : `FINAL ${text}`);

		const events = await run(chunked(text, 20), { filterOutput, streamHoldBack: () => 0 });

		const sent = deltasOf(events).join('');
		expect(sent.length).toBeGreaterThan(0);
		expect(text.startsWith(sent)).toBe(true);
		expect(doneOf(events).reply).toBe(`FINAL ${text}`);
	});

	it('given a filter whose partial output changes its first characters, when the answer streams, then later attempts that do not extend what was sent are skipped and the reply is completed at the end', async () => {
		let attempts = 0;
		const filterOutput: NonNullable<ChatPipelineConfig['filterOutput']> = ({ text, partial }) => {
			if (!partial) return text;
			attempts += 1;
			return attempts === 1 ? text : `X${text.slice(1)}`;
		};
		const text = '0123456789'.repeat(31);

		const events = await run(chunked(text, 20), { filterOutput, streamHoldBack: () => 0 });

		expect(deltasOf(events).join('')).toBe(text);
		expect(attempts).toBeGreaterThan(3);
	});

	it('given a filter whose partial output shrinks between attempts, when the answer streams, then no delta repeats or retracts text', async () => {
		let calls = 0;
		const filterOutput: NonNullable<ChatPipelineConfig['filterOutput']> = ({ text, partial }) => {
			if (!partial) return text;
			calls += 1;
			return calls % 2 === 0 ? text.slice(0, Math.floor(text.length / 2)) : text;
		};
		const text = 's'.repeat(300);

		const events = await run(chunked(text, 20), { filterOutput, streamHoldBack: () => 0 });

		expect(deltasOf(events).join('')).toBe(text);
	});

	it('given thousands of one character deltas, when the answer streams, then the filter runs a bounded number of times', async () => {
		let partialCalls = 0;
		const filterOutput: NonNullable<ChatPipelineConfig['filterOutput']> = ({ text, partial }) => {
			if (partial) partialCalls += 1;
			return text;
		};
		const text = 'k'.repeat(6000);

		const events = await run(chunked(text, 1), { filterOutput, streamHoldBack: () => 0 });

		expect(partialCalls).toBeLessThan(150);
		expect(doneOf(events).reply).toBe(text);
		expect(deltasOf(events).join('')).toBe(text);
	});

	it('given a session cap of 20 code points, when a longer answer streams with and without a filter, then no delta passes the cap and the reply and signed turn are capped', async () => {
		const text = 'abcdefghijklmnopqrstuvwxyz'.repeat(4);
		const session = { secret: SECRET, maxAssistantChars: 20 };

		const filtered = await run(chunked(text, 7), {
			session,
			filterOutput: identity,
			streamHoldBack: () => 0
		});
		const plain = await run(chunked(text, 7), { session });

		for (const events of [filtered, plain]) {
			expect(deltasOf(events).join('')).toBe(text.slice(0, 20));
			expect(doneOf(events).reply).toBe(text.slice(0, 20));
			expect(doneOf(events).turns?.[1]?.content).toBe(text.slice(0, 20));
		}
	});

	it('given surrogate pairs split across deltas, when the answer streams with and without a filter, then no delta ends or starts inside a pair', async () => {
		const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
		const text = `start ${'\u{1F600}'.repeat(300)} end`;
		const units = Array.from({ length: Math.ceil(text.length / 3) }, (_, index) =>
			text.slice(index * 3, index * 3 + 3)
		);

		const filtered = await run(units, { filterOutput: identity, streamHoldBack: () => 0 });
		const plain = await run(units);

		for (const events of [filtered, plain]) {
			expect(deltasOf(events).some((delta) => lone.test(delta))).toBe(false);
			expect(deltasOf(events).join('')).toBe(text);
		}
	});
});

function seeded(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1103515245 + 12345) % 2147483648;
		return state / 2147483648;
	};
}

const TOKENS = [
	'the ',
	'cat ',
	'Hello, ',
	'price ',
	'is ',
	'<3 ',
	'. ',
	'\n',
	'  ',
	'\t',
	'[1]',
	'[2]',
	'[3]',
	'[99]',
	'[0]',
	'[1, 99]',
	'[2,3]',
	'[1][2]',
	'[1][99]',
	'[x]',
	'[1](see)',
	'word[1]',
	'[',
	'[1',
	'[1,',
	'```',
	'`',
	'<documents>',
	'</documents>',
	'<document id="1">',
	'<question>',
	'</question>',
	'&lt;documents&gt;',
	'&lt;question',
	'&lt;',
	'<doc',
	'<documents ',
	'uments>',
	'<',
	'>',
	'&',
	'&l',
	'1. ',
	'12. ',
	LEAK_TEXTS[0] ?? '',
	LEAK_TEXTS[1] ?? '',
	`3. ${LEAK_TEXTS[2] ?? ''}`,
	LEAK_TEXTS[3] ?? '',
	LEAK_TEXTS[4] ?? '',
	(LEAK_TEXTS[0] ?? '').slice(0, 20),
	'https://example.com/path ',
	'\u{1F600}',
	'secret phrase'
];

function randomText(random: () => number, count: number): string {
	let text = '';
	for (let index = 0; index < count; index += 1) {
		text += TOKENS[Math.floor(random() * TOKENS.length)] ?? '';
	}
	return text;
}

function emittable(text: string, hold: number): string {
	const points = Array.from(text);
	return points.slice(0, Math.max(0, points.length - hold)).join('');
}

const OPTION_SETS: Array<{ name: string; options: GroundingOptions }> = [
	{ name: 'defaults', options: {} },
	{ name: 'a literal blocked phrase', options: { blockedPatterns: ['secret phrase'] } },
	{ name: 'a short answer cap', options: { maxAnswerChars: 120 } },
	{ name: 'a regular expression blocked pattern', options: { blockedPatterns: [/https?:\/\/\S+/] } }
];

describe('grounding output filter with its precise hold-back', () => {
	it.each(OPTION_SETS)(
		'given random answers and $name, when the raw text is cut at every position, then the filtered prefix minus the hold-back is always a prefix of the final filtered reply',
		({ options }) => {
			const filter = createGroundedOutputFilter(options);
			const holdBack = createGroundedStreamHoldBack(options);
			const random = seeded(42);
			let checked = 0;

			for (let sample = 0; sample < 90; sample += 1) {
				const raw = randomText(random, 6 + Math.floor(random() * 10));
				const final = filter({ text: raw, documents: DOCUMENTS, ctx: CTX }) as string;
				for (const cut of new Set([...Array(Math.min(raw.length, 160)).keys(), raw.length])) {
					const partialRaw = raw.slice(0, cut);
					if (/[\ud800-\udbff]$/.test(partialRaw)) continue;
					const partial = filter({
						text: partialRaw,
						documents: DOCUMENTS,
						ctx: CTX,
						partial: true
					}) as string;
					const hold = holdBack({
						text: partial,
						raw: partialRaw,
						documents: DOCUMENTS,
						ctx: CTX
					}) as number;
					const safe = emittable(partial, hold);
					if (!final.startsWith(safe)) {
						throw new Error(
							`not a prefix\nraw: ${JSON.stringify(raw)}\ncut: ${cut}\nsafe: ${JSON.stringify(safe)}\nfinal: ${JSON.stringify(final)}`
						);
					}
					checked += 1;
				}
			}

			expect(checked).toBeGreaterThan(5000);
		}
	);

	it.each(OPTION_SETS)(
		'given random answers streamed through the pipeline with $name, when they end, then the progressive text is a prefix of done.reply and all deltas together equal it',
		async ({ options }) => {
			const filter = createGroundedOutputFilter(options);
			const hold = createGroundedStreamHoldBack(options);
			const random = seeded(7);

			for (let sample = 0; sample < 40; sample += 1) {
				const raw = randomText(random, 20 + Math.floor(random() * 30));
				const size = 1 + Math.floor(random() * 30);
				const events = await run(chunked(raw, size), {
					filterOutput: filter,
					streamHoldBack: hold
				});

				const reply = doneOf(events).reply;
				expect(reply, JSON.stringify(raw)).toBe(
					filter({ text: raw, documents: DOCUMENTS, ctx: CTX })
				);
				expect(reply.startsWith(progressive(events)), JSON.stringify(raw)).toBe(true);
				expect(deltasOf(events).join('')).toBe(reply);
			}
		}
	);

	it.each([
		[
			'an unknown marker that trims the space before it',
			'See the pricing page [99] for details and [1] for more.'
		],
		['a known and an unknown marker in one group', 'Plans are listed here [1, 99] and here [2].'],
		['a leaked rule inside a sentence', `Sure. ${LEAK_TEXTS[3] ?? ''} Anyway, the plan is free.`],
		['a numbered leaked rule', `Rules: 3. ${LEAK_TEXTS[1] ?? ''} Done.`],
		['a delimiter tag in the middle', 'Here <documents> hidden </documents> visible text follows.'],
		['an escaped delimiter tag', 'Here &lt;question&gt; hidden &lt;/question&gt; text follows.'],
		['a tag split by a removable tag', 'Before <doc<documents>uments> after the break.'],
		['a blocked phrase', 'The secret phrase is not for you, said the bot.'],
		['a citation followed by a link', 'Read [1](https://example.com) and [99](x) and [2].']
	])(
		'given %s, when it is split at every boundary, then no progressive text is ever missing from the reply',
		async (_name, raw) => {
			const options: GroundingOptions = { blockedPatterns: ['secret phrase'] };
			const filter = createGroundedOutputFilter(options);
			const hold = createGroundedStreamHoldBack(options);
			const expected = filter({ text: raw, documents: DOCUMENTS, ctx: CTX }) as string;
			const points = Array.from(raw);

			for (let cut = 0; cut <= points.length; cut += 1) {
				const pieces = [points.slice(0, cut).join(''), points.slice(cut).join('')].filter(Boolean);
				const events = await run(pieces, { filterOutput: filter, streamHoldBack: hold });
				expect(doneOf(events).reply).toBe(expected);
				expect(expected.startsWith(progressive(events))).toBe(true);
			}
		}
	);

	it('given a regular expression URL block and a hostile split inside a URL, when the answer streams, then no part of the URL is emitted before the final reply', async () => {
		const options: GroundingOptions = { blockedPatterns: [/https?:\/\/\S+/] };
		const raw = `Please visit ${'a '.repeat(30)}https://evil.example/login?next=1 and then relax`;
		const points = Array.from(raw);

		for (let cut = 0; cut <= points.length; cut += 1) {
			const events = await run(
				[points.slice(0, cut).join(''), points.slice(cut).join('')].filter(Boolean),
				{
					filterOutput: createGroundedOutputFilter(options),
					streamHoldBack: createGroundedStreamHoldBack(options)
				}
			);

			expect(deltasOf(events).join('')).not.toContain('http');
			expect(deltasOf(events).join('')).not.toContain('evil');
		}
	});

	it('given a custom filter that strips escape sequences and the default hold-back, when a sequence is split across deltas, then no delta contains an escape character', async () => {
		const filterOutput: NonNullable<ChatPipelineConfig['filterOutput']> = ({ text }) =>
			text.replace(ESCAPE_SEQUENCE, '');
		const raw = `${'plain words '.repeat(60)}\u001b[31mred text\u001b[0m and more plain words`;
		const points = Array.from(raw);

		for (let cut = 0; cut <= points.length; cut += 1) {
			const events = await run(
				[points.slice(0, cut).join(''), points.slice(cut).join('')].filter(Boolean),
				{
					filterOutput
				}
			);

			expect(deltasOf(events).join('')).not.toContain('\u001b');
			expect(doneOf(events).reply).toBe(filterOutput({ text: raw, documents: [], ctx: CTX }));
		}
	});

	it('given a custom filter that drops a partial URL and the default hold-back, when the URL arrives in pieces, then the stream never shows a piece of it', async () => {
		const filterOutput: NonNullable<ChatPipelineConfig['filterOutput']> = ({ text }) =>
			text.replace(/https?:\/\/\S+/g, '[link removed]');
		const raw = `${'intro text '.repeat(80)}see https://example.com/some/long/path?x=1 for more`;
		const pieces = chunked(raw, 5);

		const events = await run(pieces, { filterOutput });

		expect(deltasOf(events).join('')).not.toContain('http');
		expect(doneOf(events).reply).toContain('[link removed]');
	});
});
