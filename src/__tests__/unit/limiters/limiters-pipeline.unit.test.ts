import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as core from '$lib/core/index.js';
import * as limiters from '$lib/limiters/index.js';
import * as server from '$lib/server.js';
import type { ChatContext, ChatPipelineFailure } from '$lib/core/types.js';

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const SECRET = 'pipeline-secret-0123456789';
const CANARY = 'CANARY-limiter-detail';
const USER: ChatContext = { userId: 'user-1', clientId: '203.0.113.9' };

const RUNTIME = [
	'createMemoryLimiter',
	'createSupabaseLimiter',
	'hashLimiterKey',
	'LimiterUnavailableError',
	'DEFAULT_MEMORY_LIMITER_MAX_KEYS',
	'DEFAULT_LIMITER_TIMEOUT_MS',
	'LIMITER_NAME_PATTERN',
	'MAX_LIMITER_KEY_CHARS',
	'MAX_LIMITER_LIMIT',
	'MAX_LIMITER_WINDOW_MS',
	'MIN_LIMITER_SECRET_CHARS',
	'MAX_CLEANUP_BATCH',
	'MAX_LIMITER_TIMEOUT_MS'
];

function message(text = 'hello') {
	return { body: { message: text } };
}

describe('limiters in the chat pipeline', () => {
	it('given a memory limiter with its own ip key, when one client sends four messages, then the fourth is RATE_LIMITED naming the limiter with the reset as retryAfterMs and another ip is unaffected', async () => {
		let clock = NOW;
		const pipeline = core.createChatPipeline({
			now: () => clock,
			limiters: [
				limiters.createMemoryLimiter({
					name: 'chat-ip',
					limit: 3,
					windowMs: 60_000,
					now: () => clock,
					key: (ctx) => `ip:${ctx.clientId}`
				})
			],
			generate: async () => ({ text: 'ok' })
		});

		const results = [];
		for (let i = 0; i < 4; i += 1) {
			clock += 1_000;
			results.push(await pipeline.handle(message(), USER));
		}
		const other = await pipeline.handle(message(), { userId: 'user-1', clientId: '198.51.100.7' });

		expect(results.map((r) => r.ok)).toEqual([true, true, true, false]);
		expect(results[3]).toMatchObject({
			ok: false,
			code: 'RATE_LIMITED',
			stage: 'limit',
			limiter: 'chat-ip',
			remaining: 0,
			retryAfterMs: 57_000
		});
		expect(results[0]).toMatchObject({ ok: true, remaining: 2 });
		expect(other.ok).toBe(true);
	});

	it('given two limiters keyed differently, when the pipeline runs, then the lowest remaining wins and each limiter counts its own key', async () => {
		const byUser = limiters.createMemoryLimiter({
			name: 'by-user',
			limit: 5,
			windowMs: 60_000,
			now: () => NOW,
			key: (ctx) => `user:${ctx.userId}`
		});
		const byIp = limiters.createMemoryLimiter({
			name: 'by-ip',
			limit: 2,
			windowMs: 60_000,
			now: () => NOW,
			key: (ctx) => `ip:${ctx.clientId}`
		});
		const pipeline = core.createChatPipeline({
			now: () => NOW,
			limiters: [byUser, byIp],
			generate: async () => ({ text: 'ok' })
		});

		const first = await pipeline.handle(message(), USER);
		const second = await pipeline.handle(message(), { userId: 'user-2', clientId: '203.0.113.9' });
		const third = await pipeline.handle(message(), { userId: 'user-3', clientId: '203.0.113.9' });

		expect(first).toMatchObject({ ok: true, remaining: 1 });
		expect(second).toMatchObject({ ok: true, remaining: 0 });
		expect(third).toMatchObject({ ok: false, code: 'RATE_LIMITED', limiter: 'by-ip' });
		expect(byUser.size()).toBe(3);
	});

	it('given the pipeline limitKey and a limiter without its own key, when it runs, then the pipeline key is used', async () => {
		const memory = limiters.createMemoryLimiter({
			name: 'shared',
			limit: 1,
			windowMs: 60_000,
			now: () => NOW
		});
		const pipeline = core.createChatPipeline({
			now: () => NOW,
			limiters: [memory],
			limitKey: (ctx) => `tenant:${ctx.clientId}`,
			generate: async () => ({ text: 'ok' })
		});

		const a = await pipeline.handle(message(), { userId: 'u1', clientId: 't1' });
		const b = await pipeline.handle(message(), { userId: 'u2', clientId: 't1' });
		const c = await pipeline.handle(message(), { userId: 'u3', clientId: 't2' });

		expect([a.ok, b.ok, c.ok]).toEqual([true, false, true]);
	});

	it('given a fail-closed supabase limiter whose rpc errors, when a message arrives, then the pipeline answers CHAT_UNAVAILABLE at the limit stage, never generates, and nothing leaks into the result', async () => {
		let generated = 0;
		const limiter = limiters.createSupabaseLimiter({
			name: 'chat-hour',
			limit: 3,
			windowMs: 60_000,
			secret: SECRET,
			client: { rpc: async () => ({ data: null, error: { message: CANARY } }) }
		});
		const pipeline = core.createChatPipeline({
			now: () => NOW,
			limiters: [limiter],
			generate: async () => {
				generated += 1;
				return { text: 'ok' };
			}
		});

		const result = (await pipeline.handle(message(), USER)) as ChatPipelineFailure;

		expect(result).toMatchObject({ ok: false, code: 'CHAT_UNAVAILABLE', stage: 'limit' });
		expect(result.cause).toBeInstanceOf(limiters.LimiterUnavailableError);
		expect(generated).toBe(0);
		const { cause: _cause, ...visible } = result;
		void _cause;
		expect(JSON.stringify(visible)).not.toContain(CANARY);
		expect(JSON.stringify(result.cause) + String((result.cause as Error).stack)).not.toContain(
			CANARY
		);
	});

	it('given a fail-open supabase limiter whose rpc errors, when a message arrives, then the pipeline answers and reports no remaining', async () => {
		const limiter = limiters.createSupabaseLimiter({
			name: 'chat-hour',
			limit: 3,
			windowMs: 60_000,
			secret: SECRET,
			failure: 'open',
			client: { rpc: async () => ({ data: null, error: { message: CANARY } }) }
		});
		const pipeline = core.createChatPipeline({
			now: () => NOW,
			limiters: [limiter],
			generate: async () => ({ text: 'ok' })
		});

		const result = await pipeline.handle(message(), USER);

		expect(result.ok).toBe(true);
		expect((result as { remaining?: number }).remaining).toBeUndefined();
	});

	it('given events from a failed limiter, when the pipeline reports them, then no event carries the cause or the client key', async () => {
		const events: unknown[] = [];
		const limiter = limiters.createSupabaseLimiter({
			name: 'chat-hour',
			limit: 3,
			windowMs: 60_000,
			secret: SECRET,
			client: { rpc: async () => ({ data: null, error: { message: CANARY } }) }
		});
		const pipeline = core.createChatPipeline({
			now: () => NOW,
			limiters: [limiter],
			onEvent: (event) => {
				events.push(event);
			},
			generate: async () => ({ text: 'ok' })
		});

		await pipeline.handle(message(), USER);

		expect(events.length).toBeGreaterThan(0);
		expect(JSON.stringify(events)).not.toContain(CANARY);
		expect(JSON.stringify(events)).not.toContain('203.0.113.9');
	});
});

describe('limiter exports', () => {
	it('given the limiters entry, when its runtime exports are listed, then exactly the documented names exist', () => {
		expect(Object.keys(limiters).sort()).toEqual([...RUNTIME].sort());
		expect(typeof limiters.createMemoryLimiter).toBe('function');
		expect(typeof limiters.createSupabaseLimiter).toBe('function');
		expect(typeof limiters.hashLimiterKey).toBe('function');
	});

	it('given the server entry, when its exports are read, then every limiter name is the same value and the core entry gains none', () => {
		const entry = server as Record<string, unknown>;
		for (const name of RUNTIME) {
			expect(entry[name], name).toBe((limiters as Record<string, unknown>)[name]);
		}
		for (const name of RUNTIME) {
			expect((core as Record<string, unknown>)[name], name).toBeUndefined();
		}
		expect(typeof entry.createSupabaseRateLimiter).toBe('function');
	});

	it('given package.json, when its exports map is read, then ./limiters points at the packaged files, the earlier entries stay and the migration ships', () => {
		const pkg = JSON.parse(
			readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')
		) as { exports: Record<string, unknown>; files: string[] };

		expect(pkg.exports['./limiters']).toStrictEqual({
			types: './dist/limiters/index.d.ts',
			default: './dist/limiters/index.js'
		});
		expect(Object.keys(pkg.exports)).toEqual(
			expect.arrayContaining([
				'.',
				'./server',
				'./core',
				'./providers',
				'./retrieval',
				'./sveltekit'
			])
		);
		expect(pkg.files).toContain('migrations');
	});
});
