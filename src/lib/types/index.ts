/**
 * Chat Bot Package Types
 * All TypeScript interfaces and types for the @zeddrix/chat-bot package
 */

import type { SupabaseClient } from '@supabase/supabase-js';

// ============================================================================
// Knowledge Base Types
// ============================================================================

/**
 * Link entry for important pages in the knowledge base
 */
export interface KnowledgeBaseLink {
	/** Display label for the link */
	label: string;
	/** URL path (relative or absolute) */
	url: string;
	/** Optional description of what this link is for */
	description?: string;
}

/**
 * FAQ item for the knowledge base
 */
export interface KnowledgeFaqItem {
	/** The question */
	question: string;
	/** The answer */
	answer: string;
}

/**
 * Structured knowledge base configuration
 * The package builds the system prompt from this config
 */
export interface KnowledgeBase {
	/** Name of the support bot (e.g., "JW Tabs Support") */
	name: string;
	/** Short description of the bot's purpose */
	description: string;
	/** Detailed about section for the app/service */
	aboutSection: string;
	/** Important links the bot should reference */
	importantLinks?: KnowledgeBaseLink[];
	/** FAQ items the bot should know about */
	faqItems?: KnowledgeFaqItem[];
	/** Custom response rules for the bot */
	responseRules?: string[];
	/** Additional sections to include in the prompt (key: section name, value: content) */
	customSections?: Record<string, string>;
}

// ============================================================================
// Rate Limiting Types
// ============================================================================

/**
 * Rate limiting configuration for Supabase-based rate limiting
 */
export interface RateLimitConfig {
	/** Maximum messages per hour (default: 20) */
	maxPerHour?: number;
	/** Maximum messages per day (default: 50) */
	maxPerDay?: number;
	/** Key prefix for rate limit entries (default: 'chat') */
	keyPrefix?: string;
}

/**
 * Result of a rate limit check
 */
export interface RateLimitResult {
	/** Whether the request is allowed */
	allowed: boolean;
	/** Remaining requests in the current hour */
	remainingHour: number;
	/** Remaining requests in the current day */
	remainingDay: number;
	/** Error message if rate limited */
	error?: string;
}

// ============================================================================
// Chat Handler Types
// ============================================================================

/**
 * Request locals type for SvelteKit
 */
export interface RequestLocals {
	supabase?: SupabaseClient;
	session?: {
		user?: {
			id: string;
		};
	};
	[key: string]: unknown;
}

/**
 * Configuration for createChatHandler()
 */
export interface ChatHandlerConfig {
	// Required
	/** Groq API key */
	apiKey: string;
	/** Structured knowledge base config - package builds system prompt from this */
	knowledgeBase: KnowledgeBase;

	// Supabase rate limiting (optional)
	/** Function to get Supabase client from request locals */
	getSupabase?: (locals: RequestLocals) => SupabaseClient | undefined;
	/** Rate limiting configuration */
	rateLimitConfig?: RateLimitConfig;

	// Optional callbacks
	/** Check if user has access to chat (return true to allow) */
	checkAccess?: (userId: string | null, locals: RequestLocals) => Promise<boolean>;
	/** Called after a message is successfully sent */
	onMessageSent?: (message: string, userId: string | null) => void;

	// Optional AI customization
	/** Groq model to use (default: 'llama-3.3-70b-versatile') */
	model?: string;
	/** Temperature for AI responses (default: 0.7) */
	temperature?: number;
	/** Maximum tokens in response (default: 500) */
	maxTokens?: number;
	/** Maximum conversation history messages to include (default: 10) */
	maxHistoryMessages?: number;
}

// ============================================================================
// Chat Message Types
// ============================================================================

/**
 * Role of a chat message
 */
export type ChatMessageRole = 'user' | 'assistant' | 'system';

/**
 * Chat message structure
 */
export interface ChatMessage {
	/** Unique message ID */
	id: string;
	/** Message role */
	role: ChatMessageRole;
	/** Message content */
	content: string;
	/** Timestamp of the message */
	timestamp: Date;
}

/**
 * Chat API request body
 */
export interface ChatApiRequest {
	/** User's message */
	message: string;
	/** Conversation history */
	history?: Array<{
		role: ChatMessageRole;
		content: string;
	}>;
}

/**
 * Chat API response
 */
export interface ChatApiResponse {
	/** Whether the request was successful */
	success: boolean;
	/** Assistant's response message */
	message?: string;
	/** Error message if unsuccessful */
	error?: string;
	/** Whether the message was flagged for injection */
	flagged?: boolean;
	/** Remaining messages this hour (if rate limiting enabled) */
	remaining?: number;
	code?: string;
}

// ============================================================================
// Chat Store Types
// ============================================================================

/**
 * Configuration for createChatStore()
 */
export interface ChatStoreConfig {
	/** API endpoint to send messages to */
	apiEndpoint: string;
}

/**
 * Chat store state
 */
export interface ChatStoreState {
	/** Whether the chat widget is open */
	isOpen: boolean;
	/** Chat messages */
	messages: ChatMessage[];
	/** Whether a message is being sent/received */
	isLoading: boolean;
	/** Current error message */
	error: string | null;
	/** Remaining messages this hour (if rate limiting enabled) */
	remaining: number | null;
}

/**
 * Chat store actions
 */
export interface ChatStoreActions {
	/** Open the chat widget */
	open: () => void;
	/** Close the chat widget */
	close: () => void;
	/** Toggle the chat widget open/closed */
	toggle: () => void;
	/** Send a message */
	sendMessage: (message: string) => Promise<void>;
	/** Clear all messages */
	clearMessages: () => void;
	/** Clear error */
	clearError: () => void;
}

/**
 * Chat store type (state + actions)
 */
export type ChatStore = ChatStoreState & ChatStoreActions;

// ============================================================================
// Security Types
// ============================================================================

/**
 * Result of prompt injection detection
 */
export interface InjectionDetectionResult {
	/** Whether the message is an injection attempt */
	isInjection: boolean;
	/** Whether the message is suspicious (but not blocked) */
	isSuspicious: boolean;
	/** Pattern that matched (if any) */
	pattern?: string;
}

// ============================================================================
// Component Props Types
// ============================================================================

/**
 * Props for ChatMessage component
 */
export interface ChatMessageProps {
	/** The message to display */
	message: ChatMessage;
	/** Additional CSS class */
	class?: string;
}

/**
 * Props for ChatInput component
 */
export interface ChatInputProps {
	/** Whether the input is disabled */
	disabled?: boolean;
	/** Placeholder text */
	placeholder?: string;
	/** Additional CSS class */
	class?: string;
}

/**
 * Props for ChatWidget component
 */
export interface ChatWidgetProps {
	/** API endpoint to send messages to */
	apiEndpoint: string;
	/** Additional CSS class */
	class?: string;
}
