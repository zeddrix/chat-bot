/**
 * Chat Store Factory
 * Creates a Svelte store for chat state management
 */
import { writable, get } from 'svelte/store';
/**
 * Generate a unique ID for messages
 */
function generateId() {
    return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}
/**
 * Create a chat store instance
 *
 * @param config - Store configuration
 * @returns Svelte store with chat state and actions
 */
export function createChatStore(config) {
    const { apiEndpoint } = config;
    // Initial state
    const initialState = {
        isOpen: false,
        messages: [],
        isLoading: false,
        error: null,
        remaining: null
    };
    // Create the writable store
    const { subscribe, set, update } = writable(initialState);
    // Actions
    function open() {
        update((state) => ({ ...state, isOpen: true }));
    }
    function close() {
        update((state) => ({ ...state, isOpen: false }));
    }
    function toggle() {
        update((state) => ({ ...state, isOpen: !state.isOpen }));
    }
    function clearMessages() {
        update((state) => ({ ...state, messages: [], error: null }));
    }
    function clearError() {
        update((state) => ({ ...state, error: null }));
    }
    async function sendMessage(content) {
        if (!content.trim())
            return;
        // Add user message
        const userMessage = {
            id: generateId(),
            role: 'user',
            content: content.trim(),
            timestamp: new Date()
        };
        update((state) => ({
            ...state,
            messages: [...state.messages, userMessage],
            isLoading: true,
            error: null
        }));
        try {
            // Get current messages for history
            const currentState = get({ subscribe });
            const history = currentState.messages
                .filter((m) => m.role !== 'system')
                .slice(0, -1) // Exclude the message we just added
                .map((m) => ({ role: m.role, content: m.content }));
            // Send to API
            const requestBody = {
                message: content.trim(),
                history
            };
            const response = await fetch(apiEndpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(requestBody)
            });
            const data = await response.json();
            if (data.success && data.message) {
                // Add assistant message
                const assistantMessage = {
                    id: generateId(),
                    role: 'assistant',
                    content: data.message,
                    timestamp: new Date()
                };
                update((state) => ({
                    ...state,
                    messages: [...state.messages, assistantMessage],
                    isLoading: false,
                    remaining: data.remaining ?? state.remaining
                }));
            }
            else {
                update((state) => ({
                    ...state,
                    isLoading: false,
                    error: data.error ?? 'Something went wrong.',
                    remaining: data.remaining ?? state.remaining
                }));
            }
        }
        catch (error) {
            console.error('Chat error:', error);
            update((state) => ({
                ...state,
                isLoading: false,
                error: 'Failed to send message. Please try again.'
            }));
        }
    }
    return {
        subscribe,
        open,
        close,
        toggle,
        sendMessage,
        clearMessages,
        clearError,
        // Expose set and update for advanced use cases
        set,
        update
    };
}
