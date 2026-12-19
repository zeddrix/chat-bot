import { describe, expect, it, vi } from 'vitest';
import { createMemoryAnswerCache, withAnswerCache } from '../../../lib/retrieval/answer-cache.js';
import { createFaqMatcher, withFaqShortCircuit } from '../../../lib/retrieval/faq.js';
import type { GenerateInput, GenerateResult } from '../../../lib/core/types.js';
import type { FaqEntry, FaqEvent } from '../../../lib/retrieval/types.js';

const FAQ: FaqEntry[] = [
	{
		id: 'cancel',
		question: 'How do I cancel my plan?',
		answer: 'Open billing and press cancel.\n\nYour data stays safe.',
		aliases: ['stop my subscription', 'end my plan']
	},
	{
		id: 'guests',
		question: 'Can guests join without an account?',
		answer: 'Yes, with the join link.'
	},
	{ question: 'Where are my receipts?', answer: 'In billing, under receipts.' }
];

function input(question: string, history: GenerateInput['history'] = []): GenerateInput {
	return {
		messages: [...history, { role: 'user', content: question }],
		userMessage: question,
		history,
		documents: [],
		ctx: { userId: 'u1' }
	};
}

describe('createFaqMatcher', () => {
	it('given a question equal after normalizing, when matched, then the entry comes back with score 1 and the answer verbatim', () => {
		const match = createFaqMatcher(FAQ);

		expect(match('  HOW do I cancel my plan??? 🙂')).toStrictEqual({
			id: 'cancel',
			question: 'How do I cancel my plan?',
			answer: 'Open billing and press cancel.\n\nYour data stays safe.',
			score: 1,
			exact: true
		});
	});

	it('given a question that shares most words, when matched, then it matches at the default threshold of 0.8 by token overlap', () => {
		const match = createFaqMatcher(FAQ);

		const near = match('how do i cancel my plan please');
		const far = match('how cancel plan');

		expect(near).toMatchObject({ id: 'cancel', exact: false });
		expect(near?.score).toBeCloseTo(6 / 7, 12);
		expect(far).toBeNull();
	});

	it('given a threshold option, when matched, then a lower one accepts looser matches and 1 accepts only exact ones', () => {
		const loose = createFaqMatcher(FAQ, { threshold: 0.5 });
		const strict = createFaqMatcher(FAQ, { threshold: 1 });

		expect(loose('how cancel plan')).toMatchObject({ id: 'cancel' });
		expect(strict('how do i cancel my plan please')).toBeNull();
		expect(strict('how do i cancel my plan')).toMatchObject({ id: 'cancel', score: 1 });
	});

	it('given the default threshold, when the overlap is exactly 4 of 5 tokens, then it matches and 3 of 4 does not', () => {
		const match = createFaqMatcher([
			{ id: 'four', question: 'alpha beta gamma delta', answer: 'four' },
			{ id: 'three', question: 'red green blue', answer: 'three' }
		]);

		expect(match('alpha beta gamma delta epsilon')).toMatchObject({ id: 'four', exact: false });
		expect(match('alpha beta gamma delta epsilon')?.score).toBe(0.8);
		expect(match('red green blue yellow')).toBeNull();
	});

	it('given a question and entries named like Object prototype members, when matched, then they behave like any other text', () => {
		const match = createFaqMatcher([
			{ id: '__proto__', question: 'constructor', answer: 'about constructors' },
			{
				id: 'constructor',
				question: 'toString',
				answer: 'about strings',
				aliases: ['hasOwnProperty']
			}
		]);

		expect(match('constructor')).toMatchObject({ id: '__proto__', score: 1 });
		expect(match('__proto__')).toBeNull();
		expect(match('hasOwnProperty')).toMatchObject({ id: 'constructor' });
		expect(match('valueOf')).toBeNull();
	});

	it('given aliases, when a question matches an alias, then the entry answers and the best of its phrasings counts', () => {
		const match = createFaqMatcher(FAQ);

		expect(match('stop my subscription')).toMatchObject({ id: 'cancel', score: 1, exact: true });
		expect(createFaqMatcher(FAQ, { threshold: 0.7 })('end my plan now')).toMatchObject({
			id: 'cancel',
			exact: false
		});
	});

	it('given two entries that match equally well, when matched, then the first listed wins, and the better score wins otherwise', () => {
		const match = createFaqMatcher([
			{ id: 'one', question: 'open the door', answer: 'one' },
			{ id: 'two', question: 'open the door', answer: 'two' },
			{ id: 'three', question: 'open the big door now', answer: 'three' }
		]);

		expect(match('open the door')?.id).toBe('one');
		expect(match('open the big door now')?.id).toBe('three');
	});

	it('given entries without an id, when matched, then a positional id is assigned', () => {
		const match = createFaqMatcher(FAQ);

		expect(match('where are my receipts')?.id).toBe('faq-2');
	});

	it('given no entries, an empty question or symbols only, when matched, then nothing matches', () => {
		expect(createFaqMatcher([])('anything')).toBeNull();
		const match = createFaqMatcher(FAQ);
		expect(match('')).toBeNull();
		expect(match('🙂 ???')).toBeNull();
	});

	it('given the entry list changed after creation, when matched, then the matcher keeps what it was given', () => {
		const entries: FaqEntry[] = [{ id: 'a', question: 'open the door', answer: 'first' }];
		const match = createFaqMatcher(entries);

		entries[0]!.answer = 'changed';
		entries.push({ id: 'b', question: 'close the door', answer: 'new' });

		expect(match('open the door')?.answer).toBe('first');
		expect(match('close the door')).toBeNull();
	});

	it('given bad entries or options, when created, then it throws a TypeError', () => {
		expect(() => createFaqMatcher('nope' as unknown as FaqEntry[])).toThrow(TypeError);
		expect(() => createFaqMatcher([{ question: 'q', answer: '' }])).toThrow(TypeError);
		expect(() => createFaqMatcher([{ question: '', answer: 'a' }])).toThrow(TypeError);
		expect(() => createFaqMatcher([{ question: 'q' } as unknown as FaqEntry])).toThrow(TypeError);
		expect(() =>
			createFaqMatcher([{ question: 'q', answer: 'a', aliases: [5] as unknown as string[] }])
		).toThrow(TypeError);
		expect(() =>
			createFaqMatcher([
				{ id: 'x', question: 'q one', answer: 'a' },
				{ id: 'x', question: 'q two', answer: 'b' }
			])
		).toThrow(TypeError);
		for (const threshold of [0, -0.1, 1.1, Number.NaN]) {
			expect(() => createFaqMatcher(FAQ, { threshold }), String(threshold)).toThrow(TypeError);
		}
	});

	it('given the same question twice, when matched, then the matches are equal', () => {
		const match = createFaqMatcher(FAQ);

		expect(match('how do i cancel my plan please')).toStrictEqual(
			match('how do i cancel my plan please')
		);
	});
});

describe('withFaqShortCircuit', () => {
	function setup() {
		const generate = vi.fn(async (item: GenerateInput): Promise<GenerateResult> => ({
			text: `model: ${item.userMessage}`
		}));
		const events: FaqEvent[] = [];
		const wrapped = withFaqShortCircuit(generate, createFaqMatcher(FAQ), {
			onEvent: (event) => {
				events.push(event);
			}
		});
		return { generate, events, wrapped };
	}

	it('given a question that matches an entry, when answered, then the stored answer comes back and the provider is never called', async () => {
		const { generate, wrapped } = setup();

		const result = await wrapped(input('how do i cancel my plan?'));

		expect(result).toStrictEqual({
			text: 'Open billing and press cancel.\n\nYour data stays safe.'
		});
		expect(generate).not.toHaveBeenCalled();
	});

	it('given a question with no match, when answered, then the provider answers with the same input', async () => {
		const { generate, wrapped } = setup();
		const item = input('what is the weather');

		const result = await wrapped(item);

		expect(result.text).toBe('model: what is the weather');
		expect(generate).toHaveBeenCalledWith(item);
	});

	it('given a hit and a miss, when events are reported, then they carry the entry id and score but never the question or answer text', async () => {
		const { events, wrapped } = setup();

		await wrapped(input('how do i cancel my plan'));
		await wrapped(input('private question about the weather'));

		expect(events).toStrictEqual([{ kind: 'faq', id: 'cancel', score: 1 }, { kind: 'miss' }]);
		expect(JSON.stringify(events)).not.toContain('weather');
		expect(JSON.stringify(events)).not.toContain('billing');
	});

	it('given a matcher that throws, when answered, then the provider answers and an error event is reported', async () => {
		const generate = vi.fn(async (): Promise<GenerateResult> => ({ text: 'model' }));
		const events: FaqEvent[] = [];
		const wrapped = withFaqShortCircuit(
			generate,
			() => {
				throw new Error('matcher broke');
			},
			{
				onEvent: (event) => {
					events.push(event);
				}
			}
		);

		expect((await wrapped(input('q one'))).text).toBe('model');
		expect(events).toStrictEqual([{ kind: 'error' }]);
	});

	it('given an event sink that throws, when answered, then the answer is unaffected', async () => {
		const generate = vi.fn(async (): Promise<GenerateResult> => ({ text: 'model' }));
		const wrapped = withFaqShortCircuit(generate, createFaqMatcher(FAQ), {
			onEvent: () => {
				throw new Error('sink');
			}
		});

		expect((await wrapped(input('how do i cancel my plan'))).text).toContain('Open billing');
		expect((await wrapped(input('something else'))).text).toBe('model');
	});

	it('given a follow-up turn with history, when it matches an entry, then the stored answer is still used', async () => {
		const { generate, wrapped } = setup();

		const result = await wrapped(
			input('can guests join without an account', [
				{ role: 'user', content: 'hi' },
				{ role: 'assistant', content: 'hello' }
			])
		);

		expect(result.text).toBe('Yes, with the join link.');
		expect(generate).not.toHaveBeenCalled();
	});

	it('given the FAQ in front of the answer cache, when the same questions repeat, then FAQ matches skip both and other questions are generated once and cached', async () => {
		const generate = vi.fn(async (item: GenerateInput): Promise<GenerateResult> => ({
			text: `model: ${item.userMessage}`
		}));
		const cached = withAnswerCache(generate, {
			cache: createMemoryAnswerCache(),
			ttlMs: 60_000,
			corpusVersion: 'c'
		});
		const wrapped = withFaqShortCircuit(cached, createFaqMatcher(FAQ));

		await wrapped(input('how do i cancel my plan'));
		await wrapped(input('opening hours today'));
		await wrapped(input('opening hours today'));

		expect(generate).toHaveBeenCalledTimes(1);
	});

	it('given bad arguments, when created, then it throws a TypeError', () => {
		const generate = async (): Promise<GenerateResult> => ({ text: 'x' });

		expect(() => withFaqShortCircuit(generate, 'nope' as never)).toThrow(TypeError);
		expect(() => withFaqShortCircuit('nope' as never, createFaqMatcher(FAQ))).toThrow(TypeError);
	});
});
