import { describe, expect, it, vi } from 'vitest';
import { streamOf, streamViaGenerate } from '../../../lib/providers/stream-fallback.js';
import type {
	ChatProvider,
	ProviderRequest,
	ProviderResult,
	ProviderStreamEvent
} from '../../../lib/providers/types.js';
import { collect, text } from './stream-harness.js';

const REQUEST: ProviderRequest = { messages: [{ role: 'user', content: 'Where are settings?' }] };

function result(overrides: Partial<ProviderResult> = {}): ProviderResult {
	return { text: 'plain answer', provider: 'fake', model: 'm1', ...overrides };
}

function plain(name: string, reply: ProviderResult): ChatProvider {
	return { name, generate: vi.fn(async () => reply) };
}

function streaming(name: string, script: ReadonlyArray<ProviderStreamEvent>) {
	return {
		name,
		generate: vi.fn(async () => result({ provider: name })),
		stream: vi.fn(async function* () {
			yield* script;
		})
	};
}

function done(provider: string): ProviderStreamEvent {
	return { type: 'done', provider, model: 'm1' };
}

describe('stream fallback helpers', () => {
	it('given a generate result with every field, when streamViaGenerate runs, then it yields delta, tool_calls, usage and done in that order', async () => {
		const provider = plain(
			'fake',
			result({
				text: 'hi',
				toolCalls: [{ id: 'a', name: 'n', arguments: '{}' }],
				inputTokens: 1,
				outputTokens: 2,
				keyIndex: 3
			})
		);
		const { events } = await collect(streamViaGenerate(provider, REQUEST));
		expect(events.map((item) => item.type)).toEqual(['delta', 'tool_calls', 'usage', 'done']);
		expect(events.at(-1)).toEqual({ type: 'done', provider: 'fake', model: 'm1', keyIndex: 3 });
	});

	it('given a provider with and without stream, when streamOf picks, then it uses stream when present and generate otherwise', async () => {
		const withStream = streaming('a', [{ type: 'delta', text: 's' }, done('a')]);
		expect(text((await collect(streamOf(withStream, REQUEST))).events)).toBe('s');
		expect(withStream.generate).not.toHaveBeenCalled();
		const without = plain('b', result({ text: 'g', provider: 'b' }));
		expect(text((await collect(streamOf(without, REQUEST))).events)).toBe('g');
		expect(without.generate).toHaveBeenCalledTimes(1);
	});
});
