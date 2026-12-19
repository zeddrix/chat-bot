import type { StreamChatLabels } from './types.js';

export const DEFAULT_STREAM_CHAT_LABELS: StreamChatLabels = {
	open: 'Open chat',
	close: 'Close chat',
	title: 'Support Chat',
	welcome: 'Hi! How can I help you today?',
	messages: 'Chat messages',
	input: 'Chat message input',
	placeholder: 'Type a message...',
	send: 'Send message',
	stop: 'Stop generating',
	retry: 'Try again',
	loading: 'The assistant is replying',
	sources: 'Sources',
	tools: 'Tools used',
	toolDone: 'Done',
	toolFailed: 'Failed',
	humanCheck: 'Human check',
	remaining: (count) => `${count} ${count === 1 ? 'message' : 'messages'} remaining`
};

export function resolveLabels(labels: Partial<StreamChatLabels> | undefined): StreamChatLabels {
	return { ...DEFAULT_STREAM_CHAT_LABELS, ...labels };
}
