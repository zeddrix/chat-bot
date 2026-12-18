import { describe, expect, it } from 'vitest';
import { validateClientHistory } from '../../../lib/core/client-history.js';
import { createChatPipeline } from '../../../lib/core/pipeline.js';
import { DEFAULT_MAX_ASSISTANT_CHARS } from '../../../lib/core/signed-history.js';
import type {
	ChatContext,
	ChatPipelineConfig,
	ChatPipelineResult,
	GenerateInput
} from '../../../lib/core/types.js';

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const SECRET = 'history-caps-secret';
const CTX: ChatContext = { userId: 'user-cap', clientId: '192.0.2.8' };
const EMOJI = '\u{1F600}';
const codePoints = (text: string) => Array.from(text).length;
const hasLoneSurrogate = (text: string) =>
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

function ok(result: ChatPipelineResult) {
	if (!result.ok) throw new Error(`expected success, got ${result.code} at ${result.stage}`);
	return result;
}

function turnsOf(raw: unknown, maxTurnChars?: number) {
	const result = validateClientHistory(raw, maxTurnChars === undefined ? {} : { maxTurnChars });
	if (!result.ok) throw new Error(`expected valid history, got ${result.code}`);
	return result.turns;
}

describe('client history caps in code points', () => {
	it('given a turn of 1000 emoji, when validated with the default cap, then all 1000 are kept', () => {
		const content = EMOJI.repeat(1000);
		expect(turnsOf([{ role: 'user', content }])).toStrictEqual([{ role: 'user', content }]);
	});

	it('given a turn of 1001 emoji or 1001 letters, when validated, then each is capped to 1000 code points', () => {
		const [emoji, letters] = turnsOf([
			{ role: 'user', content: EMOJI.repeat(1001) },
			{ role: 'assistant', content: 'b'.repeat(1001) }
		]);
		expect(emoji.content).toBe(EMOJI.repeat(1000));
		expect(letters.content).toBe('b'.repeat(1000));
	});

	it('given a cap that falls inside an emoji in UTF-16 units, when validated, then no half emoji is left and the code-point count decides', () => {
		const content = 'a' + EMOJI.repeat(600);
		const [kept] = turnsOf([{ role: 'user', content }]);
		expect(kept.content).toBe(content);

		const [capped] = turnsOf([{ role: 'user', content: 'a' + EMOJI.repeat(10) }], 6);
		expect(capped.content).toBe('a' + EMOJI.repeat(5));
		expect(codePoints(capped.content)).toBe(6);
		expect(hasLoneSurrogate(capped.content)).toBe(false);
	});

	it('given control characters inside a capped turn, when validated, then they are removed after capping by code points', () => {
		const [turn] = turnsOf([{ role: 'user', content: `${EMOJI}\u0007${EMOJI}${EMOJI}` }], 3);
		expect(turn.content).toBe(EMOJI + EMOJI);
	});
});

describe('assistant replies within the signed-history cap', () => {
	function pipeline(reply: string, overrides: Partial<ChatPipelineConfig> = {}) {
		const seen: GenerateInput[] = [];
		return {
			seen,
			pipeline: createChatPipeline({
				generate: async (input) => {
					seen.push(input);
					return { text: reply };
				},
				now: () => NOW,
				...overrides
			})
		};
	}

	it('given a session and a reply longer than 4000 code points, when finalized, then the returned reply and the signed assistant turn are the same first 4000 code points', async () => {
		expect(DEFAULT_MAX_ASSISTANT_CHARS).toBe(4000);
		const { pipeline: chat } = pipeline(EMOJI.repeat(DEFAULT_MAX_ASSISTANT_CHARS + 1), {
			session: { secret: SECRET }
		});

		const result = ok(await chat.handle({ body: { message: 'long please' } }, CTX));

		expect(codePoints(result.reply)).toBe(DEFAULT_MAX_ASSISTANT_CHARS);
		expect(result.reply).toBe(EMOJI.repeat(DEFAULT_MAX_ASSISTANT_CHARS));
		expect(result.turns?.[1]).toMatchObject({ role: 'assistant', content: result.reply });
	});

	it('given an over-long reply was capped, when its signed turns come back, then both turns verify and the chain continues', async () => {
		const { pipeline: chat, seen } = pipeline('x'.repeat(5000), { session: { secret: SECRET } });

		const first = ok(await chat.handle({ body: { message: 'one' } }, CTX));
		const second = ok(
			await chat.handle(
				{ body: { message: 'two', sessionToken: first.sessionToken, history: first.turns } },
				CTX
			)
		);

		expect(seen[1].history).toStrictEqual([
			{ role: 'user', content: 'one' },
			{ role: 'assistant', content: 'x'.repeat(4000) }
		]);
		expect(second.turns?.map((t) => t.seq)).toEqual([2, 3]);
		expect(second.turns?.[0].prev).toBe(first.turns?.[1].sig);
	});

	it('given a custom maxAssistantChars, when a longer reply is finalized, then it is capped there and a reply at the cap is unchanged', async () => {
		const capped = pipeline('abcdefghijkl', { session: { secret: SECRET, maxAssistantChars: 10 } });
		const exact = pipeline(EMOJI.repeat(10), {
			session: { secret: SECRET, maxAssistantChars: 10 }
		});

		const long = ok(await capped.pipeline.handle({ body: { message: 'q' } }, CTX));
		const atCap = ok(await exact.pipeline.handle({ body: { message: 'q' } }, CTX));

		expect(long.reply).toBe('abcdefghij');
		expect(long.turns?.[1].content).toBe('abcdefghij');
		expect(atCap.reply).toBe(EMOJI.repeat(10));
	});

	it('given an output filter, when a reply is finalized with a session, then the cap applies to the filtered text and the signed turn matches it', async () => {
		const session = { secret: SECRET, maxAssistantChars: 10 };
		const grown = pipeline('x'.repeat(100), {
			session,
			filterOutput: ({ text }) => `${text.slice(0, 4)}${'y'.repeat(20)}`
		});
		const shrunk = pipeline('x'.repeat(100), { session, filterOutput: () => 'short' });

		const long = ok(await grown.pipeline.handle({ body: { message: 'q' } }, CTX));
		const short = ok(await shrunk.pipeline.handle({ body: { message: 'q' } }, CTX));

		expect(long.reply).toBe('xxxxyyyyyy');
		expect(long.turns?.[1].content).toBe('xxxxyyyyyy');
		expect(short.reply).toBe('short');
		expect(short.turns?.[1].content).toBe('short');
	});

	it('given no session, when a long reply is finalized, then it is returned unchanged because nothing is signed', async () => {
		const { pipeline: chat } = pipeline(EMOJI.repeat(4001));

		const result = ok(await chat.handle({ body: { message: 'long please' } }, CTX));

		expect(result.reply).toBe(EMOJI.repeat(4001));
		expect(result.turns).toBeUndefined();
	});
});
