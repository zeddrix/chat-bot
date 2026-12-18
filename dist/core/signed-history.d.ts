import type { ChatSession, SignedHistory, SignedHistoryOptions } from './types.js';
export declare const CHAT_HISTORY_MAX_TURNS = 10;
export declare const DEFAULT_MAX_ASSISTANT_CHARS = 4000;
export declare function createSignedHistory(session: Pick<ChatSession, 'sessionId'>, secret: string, options?: SignedHistoryOptions): SignedHistory;
