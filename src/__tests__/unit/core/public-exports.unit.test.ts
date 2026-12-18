import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import * as core from '../../../lib/core/index.js';
import * as server from '../../../lib/server.js';
import * as sveltekit from '../../../lib/sveltekit/index.js';
import type {
	AccessDecision,
	ChatBudget,
	ChatEvent,
	ChatPipelineConfig,
	ChatPipelineResult,
	Limiter,
	SignedTurn,
	VerifiedHistory
} from '../../../lib/server.js';
import type { SvelteKitChatHandlerConfig } from '../../../lib/sveltekit/index.js';

const CORE_RUNTIME = [
	'createChatPipeline',
	'createSignedHistory',
	'issueChatSession',
	'readChatSession',
	'validateClientHistory',
	'checkInjectionForms'
];
const CORE_CONSTANTS = [
	'CHAT_HISTORY_MAX_TURNS',
	'CHAT_SESSION_TTL_MS',
	'DEFAULT_MAX_MESSAGE_CHARS'
];
const LEGACY = [
	'createChatHandler',
	'createSupabaseRateLimiter',
	'detectPromptInjection',
	'sanitizeMessage',
	'buildSystemPrompt'
];

describe('public exports', () => {
	it('given the core entry, when its runtime exports are listed, then the pipeline, signed history, session and history functions and constants exist', () => {
		for (const name of CORE_RUNTIME) {
			expect(typeof (core as Record<string, unknown>)[name], name).toBe('function');
		}
		for (const name of CORE_CONSTANTS) {
			expect(typeof (core as Record<string, unknown>)[name], name).toBe('number');
		}
	});

	it('given the sveltekit entry, when its runtime exports are listed, then the adapter, status mapping and default messages exist', () => {
		expect(typeof sveltekit.createSvelteKitChatHandler).toBe('function');
		expect(typeof sveltekit.chatErrorStatus).toBe('function');
		expect(typeof sveltekit.DEFAULT_CHAT_ERROR_MESSAGES).toBe('object');
	});

	it('given the server entry, when its runtime exports are listed, then the legacy names stay and the core and adapter names are added', () => {
		const names = Object.keys(server);
		expect(names).toEqual(
			expect.arrayContaining([
				...LEGACY,
				...CORE_RUNTIME,
				...CORE_CONSTANTS,
				'createSvelteKitChatHandler',
				'chatErrorStatus'
			])
		);
		expect(server.createChatPipeline).toBe(core.createChatPipeline);
		expect(server.createSvelteKitChatHandler).toBe(sveltekit.createSvelteKitChatHandler);
	});

	it('given package.json, when its exports map is read, then the core and sveltekit entries point at the packaged files and the old entries stay', () => {
		const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
			exports: Record<string, Record<string, string>>;
		};

		expect(pkg.exports['./core']).toEqual({
			types: './dist/core/index.d.ts',
			default: './dist/core/index.js'
		});
		expect(pkg.exports['./sveltekit']).toEqual({
			types: './dist/sveltekit/index.d.ts',
			default: './dist/sveltekit/index.js'
		});
		expect(Object.keys(pkg.exports)).toEqual(expect.arrayContaining(['.', './server']));
	});

	it('given the public types, when imported from the server entry, then they resolve with their documented shapes', () => {
		const turn: SignedTurn = { role: 'user', content: 'x', seq: 0, prev: '', sig: 's' };
		const decision: AccessDecision = { allow: false, reason: 'custom', detail: 'd' };

		expect(Object.keys(turn)).toEqual(['role', 'content', 'seq', 'prev', 'sig']);
		expect(decision).toMatchObject({ allow: false, detail: 'd' });
		expectTypeOf<SignedTurn>().toMatchTypeOf<{
			role: 'user' | 'assistant';
			content: string;
			seq: number;
			prev: string;
			sig: string;
		}>();
		expectTypeOf<VerifiedHistory>().toEqualTypeOf<{
			turns: Array<{ role: 'user' | 'assistant'; content: string }>;
			nextSeq: number;
			lastSig: string;
		}>();
		expectTypeOf<AccessDecision>().toMatchTypeOf<{ allow: boolean }>();
		expectTypeOf<Limiter['name']>().toBeString();
		expectTypeOf<ChatBudget>().toHaveProperty('consume');
		expectTypeOf<ChatEvent['kind']>().toEqualTypeOf<
			'completed' | 'rejected' | 'flagged' | 'suspicious' | 'budget' | 'unavailable'
		>();
		expectTypeOf<ChatPipelineConfig>().toHaveProperty('generate');
		expectTypeOf<ChatPipelineResult>().toHaveProperty('ok');
		expectTypeOf<SvelteKitChatHandlerConfig>().toHaveProperty('getContext');
	});
});
