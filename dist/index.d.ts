/**
 * @zeddrix/chat-bot
 * AI-powered support chatbot for SvelteKit projects
 *
 * Client-side exports (components, stores, types)
 */
export { default as ChatWidget } from './components/ChatWidget.svelte';
export { default as ChatMessage } from './components/ChatMessage.svelte';
export { default as ChatInput } from './components/ChatInput.svelte';
export { createChatStore, type ChatStoreInstance } from './stores/chatStore.js';
export type { KnowledgeBase, KnowledgeBaseLink, KnowledgeFaqItem, ChatMessage as ChatMessageType, ChatMessageRole, ChatApiRequest, ChatApiResponse, ChatStoreConfig, ChatStoreState, ChatStoreActions, ChatStore, ChatMessageProps, ChatInputProps, ChatWidgetProps } from './types/index.js';
export { parseMarkdown, type ContentSegment } from './utils/markdown.js';
