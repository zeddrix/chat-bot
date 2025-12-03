/**
 * @zeddrix/chat-bot
 * AI-powered support chatbot for SvelteKit projects
 *
 * Client-side exports (components, stores, types)
 */

// Components
export { default as ChatWidget } from './components/ChatWidget.svelte';
export { default as ChatMessage } from './components/ChatMessage.svelte';
export { default as ChatInput } from './components/ChatInput.svelte';

// Store
export { createChatStore, type ChatStoreInstance } from './stores/chatStore.js';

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
} from './types/index.js';

// Utilities
export { parseMarkdown, type ContentSegment } from './utils/markdown.js';
