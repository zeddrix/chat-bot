/**
 * Chat Store Factory
 * Creates a Svelte store for chat state management
 */
import type { ChatStoreConfig, ChatStoreState } from '../types/index.js';
/**
 * Create a chat store instance
 *
 * @param config - Store configuration
 * @returns Svelte store with chat state and actions
 */
export declare function createChatStore(config: ChatStoreConfig): {
    subscribe: (this: void, run: import("svelte/store").Subscriber<ChatStoreState>, invalidate?: import("svelte/store").Invalidator<ChatStoreState> | undefined) => import("svelte/store").Unsubscriber;
    open: () => void;
    close: () => void;
    toggle: () => void;
    sendMessage: (content: string) => Promise<void>;
    clearMessages: () => void;
    clearError: () => void;
    set: (this: void, value: ChatStoreState) => void;
    update: (this: void, updater: import("svelte/store").Updater<ChatStoreState>) => void;
};
/**
 * Type for the chat store returned by createChatStore
 */
export type ChatStoreInstance = ReturnType<typeof createChatStore>;
