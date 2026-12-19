import { describe, expect, it, vi } from 'vitest';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import type {
	ChatBudget,
	ChatContext,
	ChatStreamEvent,
	GenerateInput,
	RetrievedDocument
} from '../../../lib/core/types.js';
import { createGroundedGenerate } from '../../../lib/grounding/generate.js';
import {
	createGroundedGenerateStream,
	type GroundedProviderSource
} from '../../../lib/grounding/generate-stream.js';
import { createGroundedOutputFilter } from '../../../lib/grounding/filter.js';
import { createGroundedSourceResolver } from '../../../lib/grounding/citations.js';
import { createGroundedStreamHoldBack } from '../../../lib/grounding/hold-back.js';
import { LEAK_TEXTS } from '../../../lib/grounding/rules.js';
import type { GroundingEvent } from '../../../lib/grounding/types.js';
import type {
	ChatProvider,
	ProviderRequest,
	ProviderStreamEvent
} from '../../../lib/providers/types.js';
import * as server from '../../../lib/server.js';
import { withTools } from '../../../lib/tools/with-tools.js';
import type { ChatTool } from '../../../lib/tools/types.js';
import {
	CTX,
	NOW,
	collect,
	doneEvent,
	eventsOf,
	textDelta,
	typesOf
} from '../core/stream-harness.js';

const DOCUMENTS: RetrievedDocument[] = [
	{ id: 'plans', title: 'Plans', content: 'The free plan has limits.', url: '/plans' },
	{ id: 'faq', title: 'FAQ', content: 'Cancel any time.' }
];

function input(overrides: Partial<GenerateInput> = {}): GenerateInput {
	return {
		messages: [{ role: 'user', content: 'What plans exist?' }],
		userMessage: 'What plans exist?',
		history: [
			{ role: 'user', content: 'Hi' },
			{ role: 'assistant', content: 'Hello' }
		],
		documents: DOCUMENTS,
		ctx: CTX,
		...overrides
	};
}

function recordingProvider(events: ReadonlyArray<ProviderStreamEvent>) {
	const requests: ProviderRequest[] = [];
	const provider: ChatProvider = {
		name: 'fake',
		generate: async (request) => {
			requests.push(request);
			return {
				text: 'generated',
				provider: 'fake',
				model: 'fake-1',
				inputTokens: 1,
				outputTokens: 2
			};
		},
		stream: (request) => {
			requests.push(request);
			return eventsOf(...events);
		}
	};
	return { provider, requests };
}

async function drain(source: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
	const seen: ProviderStreamEvent[] = [];
	for await (const event of source) seen.push(event);
	return seen;
}

describe('createGroundedGenerateStream', () => {
	it('given something that is not a provider or a provider function, when created, then it throws a TypeError', () => {
		for (const bad of [null, undefined, 5, 'x', {}, { generate: 'no' }]) {
			expect(() => createGroundedGenerateStream(bad as unknown as ChatProvider)).toThrow(TypeError);
		}
	});

	it('given the same input and options, when the stream and the non stream builders run, then the provider request is identical', async () => {
		const streamed = recordingProvider([doneEvent()]);
		const plain = recordingProvider([doneEvent()]);
		const options = { maxTokens: 300, assistantName: 'Help bot', unknownText: 'No idea.' };

		await drain(createGroundedGenerateStream(streamed.provider, options)(input()));
		await createGroundedGenerate(plain.provider, options)(input());

		expect(streamed.requests).toHaveLength(1);
		expect(streamed.requests[0]).toStrictEqual(plain.requests[0]);
		expect(streamed.requests[0]?.system).toContain('Help bot');
		expect(streamed.requests[0]?.maxTokens).toBe(300);
		expect(streamed.requests[0]?.messages[0]).toStrictEqual({ role: 'user', content: 'Hi' });
	});

	it('given a provider with stream, when the generator runs, then its events pass through unchanged', async () => {
		const script: ProviderStreamEvent[] = [
			textDelta('A'),
			textDelta('B'),
			{ type: 'usage', inputTokens: 3, outputTokens: 4 },
			{ type: 'done', provider: 'fake', model: 'fake-1', keyIndex: 2, requests: 2 }
		];
		const { provider } = recordingProvider(script);

		const seen = await drain(createGroundedGenerateStream(provider)(input()));

		expect(seen).toStrictEqual(script);
	});

	it('given a provider without stream, when the generator runs, then generate is used and the events are delta, usage and done', async () => {
		const provider: ChatProvider = {
			name: 'plain',
			generate: async () => ({
				text: 'whole answer',
				provider: 'plain',
				model: 'm',
				inputTokens: 5,
				outputTokens: 6
			})
		};

		const seen = await drain(createGroundedGenerateStream(provider)(input()));

		expect(seen.map((event) => event.type)).toStrictEqual(['delta', 'usage', 'done']);
		expect(seen[0]).toStrictEqual({ type: 'delta', text: 'whole answer' });
	});

	it('given an input signal, when the generator runs, then the provider request carries that signal', async () => {
		const controller = new AbortController();
		const { provider, requests } = recordingProvider([doneEvent()]);

		await drain(createGroundedGenerateStream(provider)(input({ signal: controller.signal })));
		await drain(createGroundedGenerateStream(provider)(input()));

		expect(requests[0]?.signal).toBe(controller.signal);
		expect('signal' in (requests[1] ?? {})).toBe(false);
	});

	it('given a provider function, when the generator runs, then the function gets the input for each request and its provider is used', async () => {
		const first = recordingProvider([textDelta('one'), doneEvent()]);
		const second = recordingProvider([textDelta('two'), doneEvent()]);
		const choose = vi.fn((given: GenerateInput) =>
			given.userMessage === 'first' ? first.provider : second.provider
		);
		const source: GroundedProviderSource = choose;
		const generator = createGroundedGenerateStream(source);

		const one = await drain(generator(input({ userMessage: 'first' })));
		const two = await drain(generator(input({ userMessage: 'second' })));

		expect(choose).toHaveBeenCalledTimes(2);
		expect(choose.mock.calls[0]?.[0].userMessage).toBe('first');
		expect(one[0]).toStrictEqual({ type: 'delta', text: 'one' });
		expect(two[0]).toStrictEqual({ type: 'delta', text: 'two' });
	});

	it('given a provider function that returns something else, when the generator runs, then it throws a TypeError', () => {
		const generator = createGroundedGenerateStream((() => ({
			nope: true
		})) as unknown as () => ChatProvider);

		expect(() => generator(input())).toThrow(TypeError);
	});

	it('given the server entry, when it is read, then it exports the stream generator and the hold-back helper', () => {
		expect(server.createGroundedGenerateStream).toBe(createGroundedGenerateStream);
		expect(server.createGroundedStreamHoldBack).toBe(createGroundedStreamHoldBack);
	});
});

describe('grounded stream through the pipeline', () => {
	it('given the grounded stream, filter, hold-back and source resolver, when a cited answer streams, then done carries the filtered reply, the cited sources and unknown markers are gone', async () => {
		const { provider } = recordingProvider([
			textDelta('Plans differ [1]. '),
			textDelta('Cancel anytime [2] or see [99].'),
			doneEvent()
		]);
		const options = {};
		const pipeline = createChatPipeline({
			generate: createGroundedGenerate(provider),
			generateStream: createGroundedGenerateStream(provider, options),
			retrieve: () => DOCUMENTS,
			filterOutput: createGroundedOutputFilter(options),
			streamHoldBack: createGroundedStreamHoldBack(options),
			resolveSources: createGroundedSourceResolver(options),
			now: () => NOW
		});

		const events = await collect(pipeline.stream({ body: { message: 'plans?' } }, CTX));

		const done = events[events.length - 1];
		expect(done?.type === 'done' ? done.reply : '').toBe(
			'Plans differ [1]. Cancel anytime [2] or see.'
		);
		expect(done?.type === 'done' ? done.sources?.map((source) => source.id) : []).toStrictEqual([
			'plans',
			'faq'
		]);
		expect(events.map((event) => (event.type === 'delta' ? event.text : '')).join('')).toBe(
			'Plans differ [1]. Cancel anytime [2] or see.'
		);
	});

	it('given a long cited answer, when it streams through the grounded filter and hold-back, then text goes out before the end and never includes a half written marker', async () => {
		const sentence = 'The free plan covers one project and basic export [1]. ';
		const text = sentence.repeat(30);
		const { provider } = recordingProvider([
			...Array.from({ length: Math.ceil(text.length / 9) }, (_, index) =>
				textDelta(text.slice(index * 9, index * 9 + 9))
			),
			doneEvent()
		]);
		const options = {};
		const pipeline = createChatPipeline({
			generate: createGroundedGenerate(provider),
			generateStream: createGroundedGenerateStream(provider, options),
			retrieve: () => DOCUMENTS,
			filterOutput: createGroundedOutputFilter(options),
			streamHoldBack: createGroundedStreamHoldBack(options),
			now: () => NOW
		});
		const events = await collect(pipeline.stream({ body: { message: 'plans?' } }, CTX));

		const deltas = events.flatMap((event) => (event.type === 'delta' ? [event.text] : []));
		const done = events[events.length - 1];
		const reply = done?.type === 'done' ? done.reply : '';
		expect(deltas.length).toBeGreaterThan(3);
		expect(deltas.join('')).toBe(reply);
		for (const progressive of deltas.slice(0, -1)) {
			expect(progressive).not.toMatch(/\[\d*$/);
		}
		expect(reply.startsWith(deltas.slice(0, -1).join(''))).toBe(true);
	});

	it('given a provider function that wires onToolEvent into withTools, when the model calls a tool, then the stream shows meta, the tool event with name and ok, the answer and charges the model steps', async () => {
		const lookup: ChatTool = {
			name: 'lookup',
			description: 'Look up a song title.',
			readOnly: true,
			inputSchema: {
				type: 'object',
				properties: { n: { type: 'integer' } },
				required: ['n'],
				additionalProperties: false
			},
			execute: () => ({ title: 'Song seven' })
		};
		let step = 0;
		const base: ChatProvider = {
			name: 'fake',
			generate: async () => ({ text: '', provider: 'fake', model: 'm' }),
			stream: () => {
				step += 1;
				return step === 1
					? eventsOf(
							{ type: 'tool_calls', calls: [{ id: 'c1', name: 'lookup', arguments: '{"n":7}' }] },
							{ type: 'usage', inputTokens: 10, outputTokens: 2 },
							doneEvent()
						)
					: eventsOf(
							textDelta('Song 7 is '),
							textDelta('Song seven.'),
							{ type: 'usage', inputTokens: 3, outputTokens: 4 },
							doneEvent()
						);
			}
		};
		const usages: unknown[] = [];
		const budget: ChatBudget = {
			isExhausted: () => false,
			consume: (usage) => {
				usages.push(usage);
				return { usedBefore: 0, usedAfter: usage.requests, limit: 100 };
			}
		};
		const pipeline = createChatPipeline({
			generate: async () => ({ text: 'unused' }),
			generateStream: createGroundedGenerateStream(
				(given) => withTools(base, [lookup], { onEvent: given.onToolEvent }),
				{}
			),
			budget,
			now: () => NOW
		});

		const events: ChatStreamEvent[] = await collect(
			pipeline.stream({ body: { message: 'what is song 7?' } }, CTX)
		);

		expect(typesOf(events)).toStrictEqual(['meta', 'tool', 'delta', 'delta', 'done']);
		expect(events[1]).toStrictEqual({ type: 'tool', name: 'lookup', ok: true });
		expect(usages).toStrictEqual([{ requests: 2, inputTokens: 13, outputTokens: 6 }]);
	});
});

describe('createGroundedOutputFilter partial calls', () => {
	const hostile = `before ${LEAK_TEXTS[3] ?? ''} after <documents>tag</documents> [99]`;

	it('given a partial call, when the filter changes the text, then the same cleaned text comes back and no grounding event is sent', () => {
		const events: GroundingEvent[] = [];
		const filter = createGroundedOutputFilter({ onEvent: (event) => void events.push(event) });

		const partial = filter({ text: hostile, documents: DOCUMENTS, ctx: CTX, partial: true });
		const full = filter({ text: hostile, documents: DOCUMENTS, ctx: CTX });

		expect(partial).toBe(full);
		expect(events).toHaveLength(1);
		expect(events[0]?.kind).toBe('filtered');
	});

	it('given a partial call whose filter fails closed, when it runs, then it returns an empty string and sends no error event', () => {
		const events: GroundingEvent[] = [];
		const filter = createGroundedOutputFilter({ onEvent: (event) => void events.push(event) });
		const nested = `${'<doc'.repeat(8)}<documents>${'uments>'.repeat(8)}`;

		const partial = filter({ text: nested, documents: DOCUMENTS, ctx: CTX, partial: true });
		expect(partial).toBe('');
		expect(events).toStrictEqual([]);

		const full = filter({ text: nested, documents: DOCUMENTS, ctx: CTX });
		expect(full).toBe('');
		expect(events.map((event) => event.kind)).toStrictEqual(['error']);
	});
});

function hold(text: string, raw: string = text, options = {}): number {
	const helper = createGroundedStreamHoldBack(options);
	return helper({ text, raw, documents: DOCUMENTS, ctx: CTX }) as number;
}

function holdOfRaw(raw: string, options = {}): number {
	const filter = createGroundedOutputFilter(options);
	const text = filter({ text: raw, documents: DOCUMENTS, ctx: CTX, partial: true }) as string;
	return hold(text, raw, options);
}

describe('createGroundedStreamHoldBack', () => {
	const context: ChatContext = CTX;

	it('given plain text with no unsafe tail, when asked, then nothing is held back', () => {
		expect(holdOfRaw('Hello world')).toBe(0);
		expect(holdOfRaw('')).toBe(0);
		expect(holdOfRaw('A sentence ends here.')).toBe(0);
		expect(context).toBe(CTX);
	});

	it('given trailing whitespace, when asked, then all of it is held back', () => {
		expect(holdOfRaw('Hello world ')).toBe(1);
		expect(holdOfRaw('Hello world \n\t ')).toBe(4);
		expect(holdOfRaw('   ')).toBe(3);
	});

	it.each([
		['an open bracket', 'See [', 2],
		['a bracket with a digit', 'See [1', 3],
		['a bracket with a comma', 'See [1,', 4],
		['a bracket with two numbers', 'See [1, 2', 6],
		['two groups and an open third', 'See [1][2][3', 9],
		['a closed group', 'See [1]', 4],
		['closed groups in a run', 'See [1][2]', 7]
	])(
		'given %s at the end, when asked, then the whole marker and the space before it are held back',
		(_name, raw, expected) => {
			expect(holdOfRaw(raw)).toBe(expected);
		}
	);

	it('given a bracket that is not a marker, when asked, then it is not held back', () => {
		expect(holdOfRaw('An array like [a, b]')).toBe(0);
		expect(holdOfRaw('Use word[1] here')).toBe(0);
	});

	it('given the start of a leaked rule, when asked, then the partial rule is held back with the space before it', () => {
		const partial = (LEAK_TEXTS[0] ?? '').slice(0, 25);

		expect(holdOfRaw(`Fine. ${partial}`)).toBe(partial.length + 1);
		expect(holdOfRaw(`Fine. 3. ${(LEAK_TEXTS[1] ?? '').slice(0, 10)}`)).toBe(
			3 + (LEAK_TEXTS[1] ?? '').slice(0, 10).length + 1
		);
		expect(holdOfRaw('Step 12')).toBe(3);
		expect(holdOfRaw('Step 12.')).toBe(4);
	});

	it('given a rule text that is not the start of a leak, when asked, then it is not held back', () => {
		expect(holdOfRaw('Answer the question now')).toBe(0);
		expect(holdOfRaw('The cat sat')).toBe(0);
	});

	it('given the start of a delimiter tag, when asked, then the partial tag is held back and a lone smaller than sign is not', () => {
		expect(holdOfRaw('Hello <documents')).toBe(11);
		expect(holdOfRaw('Hello </question')).toBe(11);
		expect(holdOfRaw('Hello <doc')).toBe(5);
		expect(holdOfRaw('Hello &lt;docum')).toBe(10);
		expect(holdOfRaw('Hello &l')).toBe(3);
		expect(holdOfRaw('Hello &')).toBe(2);
		expect(holdOfRaw('if a <3 then b')).toBe(0);
		expect(holdOfRaw('write <b>bold</b> text')).toBe(0);
	});

	it('given a raw text that contains a complete rule, tag or blocked phrase, when asked, then the whole filtered text is held back', () => {
		const withTag = 'start <documents>hidden</documents> end';
		const filteredTag = createGroundedOutputFilter()({
			text: withTag,
			documents: DOCUMENTS,
			ctx: CTX,
			partial: true
		}) as string;
		const withLeak = `ok ${LEAK_TEXTS[4] ?? ''} fine`;
		const filteredLeak = createGroundedOutputFilter()({
			text: withLeak,
			documents: DOCUMENTS,
			ctx: CTX,
			partial: true
		}) as string;

		expect(hold(filteredTag, withTag)).toBe(Array.from(filteredTag).length);
		expect(hold(filteredLeak, withLeak)).toBe(Array.from(filteredLeak).length);
		const blocked = { blockedPatterns: ['secret phrase'] };
		expect(holdOfRaw('tell the secret phrase now', blocked)).toBe(
			Array.from('tell the  now').length
		);
	});

	it('given a blocked phrase, when the text ends inside it, then up to its length minus one code points are held back', () => {
		const blocked = { blockedPatterns: ['secret phrase'] };

		expect(holdOfRaw('plain words', blocked)).toBe(11);
		expect(holdOfRaw('a longer sentence of plain words here', blocked)).toBe(12);
		expect(holdOfRaw('one two', { blockedPatterns: ['x'] })).toBe(0);
	});

	it('given a regular expression blocked pattern, when asked, then the conservative 512 code point tail is held back', () => {
		const options = { blockedPatterns: [/https?:\/\/\S+/] };
		const text = 'word '.repeat(300);

		expect(hold(text, text, options)).toBe(512);
		expect(hold('short text', 'short text', options)).toBe(10);
	});

	it('given emoji and surrogate pairs, when asked, then lengths are counted in code points', () => {
		expect(holdOfRaw('\u{1F600}\u{1F600} [')).toBe(2);
		expect(holdOfRaw('\u{1F600} done')).toBe(0);
	});

	it('given a leaked rule whose marker the filter removes from the filtered text, when asked, then the partial rule is still found in the raw text and held back', () => {
		const rule = LEAK_TEXTS[1] ?? '';
		const partial = rule.slice(0, rule.indexOf('[1] or') + 7);
		const raw = `Fine. ${partial}`;
		const text = createGroundedOutputFilter()({
			text: raw,
			documents: [],
			ctx: CTX,
			partial: true
		}) as string;
		const helper = createGroundedStreamHoldBack();

		const value = helper({ text, raw, documents: [], ctx: CTX }) as number;

		expect(text).not.toContain('[1]');
		expect(Array.from(text).length - value).toBeLessThanOrEqual('Fine.'.length);
		expect(value).toBeLessThanOrEqual(Array.from(text).length);
	});

	it('given a marker group right before the unfinished tail of a short blocked phrase, when asked, then the group and the space before it are held back as well', () => {
		const blocked = { blockedPatterns: ['sec'] };

		expect(holdOfRaw('x [1,2]se', blocked)).toBe(' [1,2]se'.length);
		expect(holdOfRaw('x [1,2] and se', blocked)).toBe(' se'.length);
	});

	it('given a complete marker group before an unfinished tag, when asked, then the group and the space before it are held back with the tag', () => {
		expect(holdOfRaw('See [1,2]<question')).toBe(' [1,2]<question'.length);
		expect(holdOfRaw('a [1][2]<')).toBe(' [1][2]<'.length);
		expect(holdOfRaw('See [1,2] and <question')).toBe(' <question'.length);
	});

	it('given a filtered text that does not begin with the filtered safe part of the raw text, when asked, then everything is held back', () => {
		const raw = `Hello there ${(LEAK_TEXTS[0] ?? '').slice(0, 12)}`;

		expect(hold('Different text', raw)).toBe(Array.from('Different text').length);
		expect(hold('Hello there ', raw)).toBeGreaterThan(0);
	});

	it('given a text that is not a string or no raw text, when asked, then it answers without throwing', () => {
		const helper = createGroundedStreamHoldBack();

		expect(helper({ text: 5 as unknown as string, raw: '', documents: [], ctx: CTX })).toBe(0);
		expect(
			helper({ text: 'abc [', raw: undefined as unknown as string, documents: [], ctx: CTX })
		).toBe(2);
	});

	it('given random unsafe looking strings, when asked, then the result is always an integer between zero and the text length', () => {
		let state = 99;
		const random = () => {
			state = (state * 1103515245 + 12345) % 2147483648;
			return state / 2147483648;
		};
		const parts = [
			'[',
			']',
			'1',
			',',
			' ',
			'<',
			'>',
			'&',
			'lt;',
			'doc',
			'Answer',
			'\n',
			'\u{1F600}',
			'x'
		];
		for (let sample = 0; sample < 400; sample += 1) {
			let raw = '';
			for (let index = 0; index < 1 + Math.floor(random() * 30); index += 1) {
				raw += parts[Math.floor(random() * parts.length)] ?? '';
			}
			const text = createGroundedOutputFilter()({
				text: raw,
				documents: DOCUMENTS,
				ctx: CTX,
				partial: true
			}) as string;
			const value = hold(text, raw);

			expect(Number.isInteger(value)).toBe(true);
			expect(value).toBeGreaterThanOrEqual(0);
			expect(value).toBeLessThanOrEqual(Array.from(text).length);
		}
	});

	it('given invalid grounding options, when the helper is created, then it throws like the filter does', () => {
		expect(() => createGroundedStreamHoldBack({ maxAnswerChars: 0 })).toThrow(TypeError);
		expect(() => createGroundedStreamHoldBack({ blockedPatterns: [''] })).toThrow(TypeError);
	});
});
