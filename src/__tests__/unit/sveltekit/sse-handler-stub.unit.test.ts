import type { RequestHandler } from '@sveltejs/kit';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatPipeline, ChatStreamEvent } from '../../../lib/core/types.js';
import { createSvelteKitChatHandler } from '../../../lib/sveltekit/handler.js';
import type { SvelteKitChatHandlerConfig } from '../../../lib/sveltekit/handler.js';
import {
	NOW,
	SSE_ACCEPT,
	post,
	readSse,
	respond,
	payloadsOf,
	namesOf
} from './sse-handler-harness.js';
import {
	bodyOf,
	controlledEvents,
	deltaOf,
	metaOf,
	parseEventStream,
	settle,
	textReader,
	unhandledRejections
} from './sse-harness.js';
import type { ControlledEvents } from './sse-harness.js';

const pipelines = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock('../../../lib/core/pipeline.js', () => ({
	createChatPipeline: pipelines.create,
	DEFAULT_MAX_MESSAGE_CHARS: 1000
}));

vi.setConfig({ testTimeout: 30_000 });

const guard = unhandledRejections();
afterAll(() => {
	guard.stop();
});

let script: ControlledEvents;

function handler(overrides: Partial<SvelteKitChatHandlerConfig> = {}): RequestHandler {
	return createSvelteKitChatHandler({
		generate: async () => ({ text: 'unused' }),
		now: () => NOW,
		sse: { heartbeatMs: 0 },
		...overrides
	});
}

beforeEach(() => {
	script = controlledEvents();
	const pipeline: ChatPipeline = {
		handle: vi.fn(async () => {
			throw new Error('handle must not run for an SSE request');
		}),
		stream: vi.fn(() => script)
	};
	pipelines.create.mockReset();
	pipelines.create.mockReturnValue(pipeline);
});

function raw(event: object): ChatStreamEvent {
	return event as unknown as ChatStreamEvent;
}

const HOSTILE = {
	cause: { secret: 'CAUSE-CANARY' },
	detail: 'DETAIL-CANARY',
	flag: { source: 'message', rule: 'RULE-CANARY' }
};

describe('SSE handler with a scripted pipeline', () => {
	it('given a pipeline stream that ends at once, when an SSE request is posted, then it answers the 503 JSON failure', async () => {
		script.end();

		const response = await respond(handler(), post({ message: 'hi' }, SSE_ACCEPT));

		expect(response.status).toBe(503);
		expect(response.headers.get('content-type')).toBe('application/json');
		expect(await response.json()).toMatchObject({ success: false, code: 'CHAT_UNAVAILABLE' });
	});

	it('given a pipeline stream that rejects its first read, when an SSE request is posted, then it answers the 503 JSON failure without the error text', async () => {
		script.fail(new Error('FIRST-READ-CANARY'));

		const response = await respond(handler(), post({ message: 'hi' }, SSE_ACCEPT));
		const text = await response.text();

		expect(response.status).toBe(503);
		expect(JSON.parse(text)).toMatchObject({ success: false, code: 'CHAT_UNAVAILABLE' });
		expect(text).not.toContain('CANARY');
	});

	it('given a first error event with detail, cause and flag, when it is the first event, then the JSON failure carries the public detail exactly as the JSON path does and never the cause or flag', async () => {
		script.push(
			raw({ type: 'error', code: 'ACCESS_DENIED', stage: 'access', reason: 'custom', ...HOSTILE })
		);

		const response = await respond(handler(), post({ message: 'hi' }, SSE_ACCEPT));
		const text = await response.text();

		expect(response.status).toBe(403);
		expect(JSON.parse(text)).toStrictEqual({
			success: false,
			code: 'ACCESS_DENIED',
			error: 'You do not have access to support chat.',
			reason: 'custom',
			detail: 'DETAIL-CANARY'
		});
		expect(text).not.toContain('CAUSE-CANARY');
		expect(text).not.toContain('RULE-CANARY');
		expect(script.returned).toBe(1);
	});

	it('given an error event after the first event with every public field and hostile internals, when it is sent, then the wire has the public fields only', async () => {
		script.push(metaOf());
		script.push(
			raw({
				type: 'error',
				code: 'FLAGGED',
				stage: 'moderation',
				reason: 'cooldown',
				limiter: 'day',
				remaining: 0,
				retryAfterMs: 1500,
				sessionToken: 'tok-1',
				...HOSTILE
			})
		);

		const response = await respond(handler(), post({ message: 'hi' }, SSE_ACCEPT));
		const text = await response.text();
		const payloads = payloadsOf(parseEventStream(text));

		expect(payloads.map((item) => item.event)).toEqual(['meta', 'error']);
		expect(payloads[1].data).toStrictEqual({
			success: false,
			code: 'FLAGGED',
			error: 'I can only help with questions about this service.',
			reason: 'cooldown',
			limiter: 'day',
			remaining: 0,
			retryAfterMs: 1500,
			flagged: true,
			sessionToken: 'tok-1',
			status: 400
		});
		for (const secret of ['CAUSE-CANARY', 'DETAIL-CANARY', 'RULE-CANARY', 'moderation', 'stage']) {
			expect(text).not.toContain(secret);
		}
		expect(script.returned).toBe(1);
	});

	it('given an error event whose cause cannot be serialized, when it is sent, then the frame is clean because the cause is never touched', async () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const trap = {
			get secret(): never {
				throw new Error('getter-canary');
			}
		};
		script.push(metaOf());
		script.push(
			raw({
				type: 'error',
				code: 'CHAT_UNAVAILABLE',
				stage: 'generate',
				cause: circular,
				flag: trap
			})
		);

		const parsed = await readSse(await respond(handler(), post({ message: 'hi' }, SSE_ACCEPT)));

		expect(namesOf(parsed)).toEqual(['meta', 'error']);
		expect(payloadsOf(parsed)[1].data).toMatchObject({ code: 'CHAT_UNAVAILABLE', status: 503 });
		expect(parsed.incomplete).toBe(false);
	});

	it('given a done event with internal fields, when it is sent, then only the JSON body fields go on the wire', async () => {
		script.push(metaOf());
		script.push(
			raw({
				type: 'done',
				reply: 'final',
				userMessage: 'USER-CANARY',
				documents: [{ id: 'd', content: 'DOC-CANARY' }],
				sources: [{ marker: 1, id: 'a', title: 'A' }],
				remaining: 4,
				sessionToken: 'tok',
				turns: [{ role: 'user', content: 'q', seq: 0, prev: '', sig: 's' }],
				internal: 'INTERNAL-CANARY'
			})
		);

		const response = await respond(handler(), post({ message: 'hi' }, SSE_ACCEPT));
		const text = await response.text();
		const done = payloadsOf(parseEventStream(text)).at(-1);

		expect(done?.data).toStrictEqual({
			success: true,
			message: 'final',
			sources: [{ marker: 1, id: 'a', title: 'A' }],
			remaining: 4,
			sessionToken: 'tok',
			turns: [{ role: 'user', content: 'q', seq: 0, prev: '', sig: 's' }]
		});
		expect(text).not.toContain('CANARY');
	});

	it('given events of unknown types or with unexpected extra fields, when they stream, then unknown types are skipped and known ones carry only their fields', async () => {
		script.push(metaOf());
		script.push(raw({ type: 'bogus', secret: 'BOGUS-CANARY' }));
		script.push(raw({ type: 'delta', text: 'hi', secret: 'DELTA-CANARY' }));
		script.push(
			raw({ type: 'tool', name: 'lookup', ok: true, secret: 'TOOL-CANARY', code: 'E_X' })
		);
		script.push(raw({ type: 'sources', sources: [], secret: 'SOURCES-CANARY' }));
		script.push(raw({ type: 'meta', sessionToken: 'tok', remaining: 2, secret: 'META-CANARY' }));
		script.push(raw({ type: 'done', reply: 'hi', userMessage: 'q', documents: [] }));

		const response = await respond(handler(), post({ message: 'hi' }, SSE_ACCEPT));
		const text = await response.text();
		const payloads = payloadsOf(parseEventStream(text));

		expect(payloads.map((item) => item.event)).toEqual([
			'meta',
			'delta',
			'tool',
			'sources',
			'meta',
			'done'
		]);
		expect(payloads[1].data).toStrictEqual({ text: 'hi' });
		expect(payloads[2].data).toStrictEqual({ name: 'lookup', ok: true, code: 'E_X' });
		expect(payloads[3].data).toStrictEqual({ sources: [] });
		expect(payloads[4].data).toStrictEqual({ sessionToken: 'tok', remaining: 2 });
		expect(text).not.toContain('CANARY');
	});

	it('given the pipeline stream rejects after the first event, when it streams, then the last frame is the generic unavailable event and the error text never reaches the wire', async () => {
		script.push(metaOf());
		const response = await respond(handler(), post({ message: 'hi' }, SSE_ACCEPT));
		const reader = textReader(bodyOf(response));
		await reader.read();
		const pending = reader.read();
		script.push(deltaOf('one'));
		await pending;
		const last = reader.read();
		script.fail(new Error('LATE-CANARY'));

		const frame = await last;

		expect(frame).toBe(
			`event: error\ndata: ${JSON.stringify({
				success: false,
				code: 'CHAT_UNAVAILABLE',
				error: 'Support chat is not available at the moment. Please try again later.',
				status: 503
			})}\n\n`
		);
		expect(await reader.read()).toBeUndefined();
		expect(script.returned).toBe(1);
		await settle();
		expect(guard.seen).toEqual([]);
	});

	it('given the pipeline is only asked once per request, when SSE and JSON requests mix, then stream serves the SSE one and handle the JSON one', async () => {
		const handle = vi.fn(async () => ({
			ok: true as const,
			reply: 'json',
			userMessage: 'q',
			documents: []
		}));
		const stream = vi.fn(() => script);
		pipelines.create.mockReturnValue({ handle, stream });
		script.push(metaOf());
		script.push(raw({ type: 'done', reply: 'sse', userMessage: 'q', documents: [] }));
		const instance = handler();

		const json = await respond(instance, post({ message: 'hi' }, {}));
		const sse = await readSse(await respond(instance, post({ message: 'hi' }, SSE_ACCEPT)));

		expect(await json.json()).toStrictEqual({ success: true, message: 'json' });
		expect(namesOf(sse)).toEqual(['meta', 'done']);
		expect(handle).toHaveBeenCalledTimes(1);
		expect(stream).toHaveBeenCalledTimes(1);
	});
});
