import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import * as serverEntry from '$lib/server.js';
import type {
	ChatHandlerConfig,
	InjectionDetectionResult,
	KnowledgeBase as ServerKnowledgeBase,
	KnowledgeBaseLink as ServerKnowledgeBaseLink,
	KnowledgeFaqItem as ServerKnowledgeFaqItem,
	RateLimitConfig,
	RateLimitResult,
	RequestLocals
} from '$lib/server.js';
import type {
	ChatApiRequest,
	ChatApiResponse,
	ChatInputProps,
	ChatMessageProps,
	ChatMessageRole,
	ChatMessageType,
	ChatStore,
	ChatStoreActions,
	ChatStoreConfig,
	ChatStoreInstance,
	ChatStoreState,
	ChatWidgetProps,
	ContentSegment,
	KnowledgeBase,
	KnowledgeBaseLink,
	KnowledgeFaqItem
} from '$lib/index.js';

vi.mock('$lib/components/ChatWidget.svelte', () => ({ default: { name: 'ChatWidget' } }));
vi.mock('$lib/components/ChatMessage.svelte', () => ({ default: { name: 'ChatMessage' } }));
vi.mock('$lib/components/ChatInput.svelte', () => ({ default: { name: 'ChatInput' } }));

describe('public export surface characterization', () => {
	it('given the server entry, when its runtime exports are listed, then the five documented names exist as functions', () => {
		const documented = [
			'buildSystemPrompt',
			'createChatHandler',
			'createSupabaseRateLimiter',
			'detectPromptInjection',
			'sanitizeMessage'
		];
		expect(Object.keys(serverEntry)).toEqual(expect.arrayContaining(documented));
		for (const name of documented) {
			expect(typeof serverEntry[name as keyof typeof serverEntry]).toBe('function');
		}
	});

	it('given the client entry with its Svelte components mocked, when its runtime exports are listed, then the five documented names exist', async () => {
		const clientEntry = await import('$lib/index.js');

		expect(Object.keys(clientEntry)).toEqual(
			expect.arrayContaining([
				'ChatInput',
				'ChatMessage',
				'ChatWidget',
				'createChatStore',
				'parseMarkdown'
			])
		);
		expect(typeof clientEntry.createChatStore).toBe('function');
		expect(typeof clientEntry.parseMarkdown).toBe('function');
	});

	it('given the type exports of both entries, when they are imported, then every documented type name resolves with its documented shape', () => {
		expectTypeOf<KnowledgeBase>().toEqualTypeOf<ServerKnowledgeBase>();
		expectTypeOf<KnowledgeBaseLink>().toEqualTypeOf<ServerKnowledgeBaseLink>();
		expectTypeOf<KnowledgeFaqItem>().toEqualTypeOf<ServerKnowledgeFaqItem>();
		expectTypeOf<ChatHandlerConfig>().toHaveProperty('apiKey').toEqualTypeOf<string>();
		expectTypeOf<ChatHandlerConfig>().toHaveProperty('knowledgeBase');
		expectTypeOf<RequestLocals>().toHaveProperty('session');
		expectTypeOf<RateLimitConfig>().toHaveProperty('keyPrefix');
		expectTypeOf<RateLimitResult>().toHaveProperty('remainingHour').toEqualTypeOf<number>();
		expectTypeOf<InjectionDetectionResult>().toHaveProperty('isInjection').toEqualTypeOf<boolean>();
		expectTypeOf<ChatApiRequest>().toHaveProperty('message').toEqualTypeOf<string>();
		expectTypeOf<ChatApiResponse>().toHaveProperty('flagged');
		expectTypeOf<ChatMessageRole>().toEqualTypeOf<'user' | 'assistant' | 'system'>();
		expectTypeOf<ChatMessageType>().toHaveProperty('timestamp').toEqualTypeOf<Date>();
		expectTypeOf<ChatStoreConfig>().toHaveProperty('apiEndpoint').toEqualTypeOf<string>();
		expectTypeOf<ChatStoreState>().toHaveProperty('messages');
		expectTypeOf<ChatStoreActions>().toHaveProperty('sendMessage');
		expectTypeOf<ChatStore>().toHaveProperty('isOpen');
		expectTypeOf<ChatMessageProps>().toHaveProperty('message');
		expectTypeOf<ChatInputProps>().toHaveProperty('placeholder');
		expectTypeOf<ChatWidgetProps>().toHaveProperty('apiEndpoint').toEqualTypeOf<string>();
		expectTypeOf<ChatStoreInstance>().toHaveProperty('subscribe');
		expectTypeOf<ContentSegment>().toHaveProperty('type');
		expect(true).toBe(true);
	});
});
