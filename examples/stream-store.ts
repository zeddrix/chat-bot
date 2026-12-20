import { createStreamChatStore } from '@zeddrix/chat-bot/stream';
import type { StreamChatState } from '@zeddrix/chat-bot/stream';

export const chat = createStreamChatStore({ apiEndpoint: '/api/chat' });

export function describe(state: StreamChatState): string {
	if (state.gate?.kind === 'human-check') return 'waiting for the human check';
	if (state.error) return state.error.message;
	return state.phase;
}

export async function ask(question: string): Promise<void> {
	await chat.sendMessage(question);
}
