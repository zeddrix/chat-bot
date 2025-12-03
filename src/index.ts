/**
 * @zeddrix/chat-bot
 * AI-powered support chatbot for SvelteKit projects
 *
 * Client-side exports (components, stores, types)
 */

// Components
export { default as ChatWidget } from './lib/components/ChatWidget.svelte';
export { default as ChatMessage } from './lib/components/ChatMessage.svelte';
export { default as ChatInput } from './lib/components/ChatInput.svelte';

// Store
export { createChatStore, type ChatStoreInstance } from './lib/stores/chatStore.js';

// Types
export type {
	// Knowledge Base
	KnowledgeBase,
	KnowledgeBaseLink,
	KnowledgeFaqItem,
	// Chat Messages
	ChatMessage as ChatMessageType,
	ChatMessageRole,
	ChatApiRequest,
	ChatApiResponse,
	// Store
	ChatStoreConfig,
	ChatStoreState,
	ChatStoreActions,
	ChatStore,
	// Components
	ChatMessageProps,
	ChatInputProps,
	ChatWidgetProps
} from './lib/types/index.js';

// Utilities
export { parseMarkdown, type ContentSegment } from './lib/utils/markdown.js';
