import type { SvelteKitChatHandlerConfig } from '../../../lib/sveltekit/handler.js';
import { NOW } from './sse-handler-harness.js';

interface ParityGolden {
	status: number;
	headers: Array<[string, string]>;
	text: string;
}

interface ParityScenario {
	label: string;
	config: Partial<SvelteKitChatHandlerConfig>;
	body: unknown;
	aborted: boolean;
}

function scenario(
	label: string,
	config: Partial<SvelteKitChatHandlerConfig>,
	body: unknown,
	aborted = false
): ParityScenario {
	return { label, config, body, aborted };
}

const SECRET = 'parity-secret-0123456789';

export const PARITY_SCENARIOS: ParityScenario[] = [
	scenario('success', {}, { message: 'hi' }),
	scenario(
		'success with remaining',
		{ limiters: [{ name: 'm', consume: () => ({ allowed: true, remaining: 2 }) }] },
		{ message: 'hi' }
	),
	scenario(
		'success with sources',
		{ resolveSources: () => [{ marker: 1, id: 'a', title: 'A', url: '/help/a' }] },
		{ message: 'hi' }
	),
	scenario(
		'success with session token, turns, remaining and sources',
		{
			session: { secret: SECRET },
			limiters: [{ name: 'm', consume: () => ({ allowed: true, remaining: 7 }) }],
			resolveSources: () => [{ marker: 1, id: 'a', title: 'A' }]
		},
		{ message: 'hi' }
	),
	scenario('malformed body', {}, 'not json'),
	scenario('body that is not an object', {}, ['x']),
	scenario('message that is not a string', {}, { message: 5 }),
	scenario('empty message', {}, { message: '   ' }),
	scenario('message too long', {}, { message: 'x'.repeat(2000) }),
	scenario('invalid history', { session: { secret: SECRET } }, { message: 'hi', history: 'x' }),
	scenario(
		'access cooldown with detail and retry',
		{
			checkAccess: () => ({ allow: false, reason: 'cooldown', retryAfterMs: 1200, detail: 'd' })
		},
		{ message: 'hi' }
	),
	scenario(
		'access banned',
		{ checkAccess: () => ({ allow: false, reason: 'banned' }) },
		{
			message: 'hi'
		}
	),
	scenario(
		'access custom detail',
		{ checkAccess: () => ({ allow: false, reason: 'custom', detail: 'trial_expired' }) },
		{ message: 'hi' }
	),
	scenario(
		'limiter with retry',
		{
			limiters: [
				{ name: 'day', consume: () => ({ allowed: false, remaining: 0, resetAt: NOW + 1200 }) }
			]
		},
		{ message: 'hi' }
	),
	scenario('flagged', {}, { message: 'jailbreak please' }),
	scenario(
		'flagged with cooldown and session token',
		{
			session: { secret: SECRET },
			verifyHuman: () => true,
			onFlagged: () => ({ cooldown: true, retryAfterMs: 4100 })
		},
		{ message: 'jailbreak', humanProof: 'ok' }
	),
	scenario(
		'human check required',
		{ session: { secret: SECRET }, verifyHuman: () => true },
		{ message: 'hi' }
	),
	scenario(
		'budget exhausted',
		{
			budget: {
				isExhausted: () => true,
				consume: () => ({ usedBefore: 0, usedAfter: 1, limit: 1 })
			}
		},
		{ message: 'hi' }
	),
	scenario(
		'generate throws',
		{
			generate: () => {
				throw new Error('boom');
			}
		},
		{ message: 'hi' }
	),
	scenario(
		'getContext throws',
		{
			getContext: () => {
				throw new Error('ctx');
			}
		},
		{ message: 'hi' }
	),
	scenario(
		'status override and custom wording',
		{ statusFor: () => 451, errorMessages: { EMPTY_MESSAGE: 'Say something.' } },
		{ message: '' }
	),
	scenario('request aborted before it is read', {}, { message: 'hi' }, true)
];

export function stripVolatile(text: string): string {
	return text
		.replace(/"sessionToken":"[^"]*"/g, '"sessionToken":"<token>"')
		.replace(/"prev":"[^"]*"/g, '"prev":"<prev>"')
		.replace(/"sig":"[^"]*"/g, '"sig":"<sig>"');
}

export const PARITY_GOLDEN: Record<string, ParityGolden> = {
	success: {
		status: 200,
		headers: [['content-type', 'application/json']],
		text: '{"success":true,"message":"echo hi"}'
	},
	'success with remaining': {
		status: 200,
		headers: [['content-type', 'application/json']],
		text: '{"success":true,"message":"echo hi","remaining":2}'
	},
	'success with sources': {
		status: 200,
		headers: [['content-type', 'application/json']],
		text: '{"success":true,"message":"echo hi","sources":[{"marker":1,"id":"a","title":"A","url":"/help/a"}]}'
	},
	'success with session token, turns, remaining and sources': {
		status: 200,
		headers: [['content-type', 'application/json']],
		text: '{"success":true,"message":"echo hi","sources":[{"marker":1,"id":"a","title":"A"}],"remaining":7,"sessionToken":"<token>","turns":[{"role":"user","content":"hi","seq":0,"prev":"<prev>","sig":"<sig>"},{"role":"assistant","content":"echo hi","seq":1,"prev":"<prev>","sig":"<sig>"}]}'
	},
	'malformed body': {
		status: 400,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"INVALID_BODY","error":"Invalid request body."}'
	},
	'body that is not an object': {
		status: 400,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"INVALID_BODY","error":"Invalid request body."}'
	},
	'message that is not a string': {
		status: 400,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"INVALID_MESSAGE","error":"Please enter a message."}'
	},
	'empty message': {
		status: 400,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"EMPTY_MESSAGE","error":"Please enter a message."}'
	},
	'message too long': {
		status: 400,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"MESSAGE_TOO_LONG","error":"Your message is too long."}'
	},
	'invalid history': {
		status: 400,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"INVALID_HISTORY","error":"Invalid conversation history."}'
	},
	'access cooldown with detail and retry': {
		status: 429,
		headers: [
			['content-type', 'application/json'],
			['retry-after', '2']
		],
		text: '{"success":false,"code":"ACCESS_DENIED","error":"You do not have access to support chat.","reason":"cooldown","detail":"d","retryAfterMs":1200}'
	},
	'access banned': {
		status: 403,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"ACCESS_DENIED","error":"You do not have access to support chat.","reason":"banned"}'
	},
	'access custom detail': {
		status: 403,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"ACCESS_DENIED","error":"You do not have access to support chat.","reason":"custom","detail":"trial_expired"}'
	},
	'limiter with retry': {
		status: 429,
		headers: [
			['content-type', 'application/json'],
			['retry-after', '2']
		],
		text: '{"success":false,"code":"RATE_LIMITED","error":"Rate limit exceeded. Please try again later.","limiter":"day","remaining":0,"retryAfterMs":1200}'
	},
	flagged: {
		status: 400,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"FLAGGED","error":"I can only help with questions about this service.","flagged":true}'
	},
	'flagged with cooldown and session token': {
		status: 400,
		headers: [
			['content-type', 'application/json'],
			['retry-after', '5']
		],
		text: '{"success":false,"code":"FLAGGED","error":"I can only help with questions about this service.","reason":"cooldown","retryAfterMs":4100,"flagged":true,"sessionToken":"<token>"}'
	},
	'human check required': {
		status: 403,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"HUMAN_CHECK_REQUIRED","error":"Please complete the human check."}'
	},
	'budget exhausted': {
		status: 503,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"BUDGET_EXHAUSTED","error":"Support chat is not available at the moment. Please try again later."}'
	},
	'generate throws': {
		status: 503,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"CHAT_UNAVAILABLE","error":"Support chat is not available at the moment. Please try again later."}'
	},
	'getContext throws': {
		status: 503,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"CHAT_UNAVAILABLE","error":"Support chat is not available at the moment. Please try again later."}'
	},
	'status override and custom wording': {
		status: 451,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"EMPTY_MESSAGE","error":"Say something."}'
	},
	'request aborted before it is read': {
		status: 503,
		headers: [['content-type', 'application/json']],
		text: '{"success":false,"code":"CHAT_UNAVAILABLE","error":"Support chat is not available at the moment. Please try again later."}'
	}
};
