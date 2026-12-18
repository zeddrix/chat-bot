import type { ChatSession } from './types.js';
export declare const CHAT_SESSION_TTL_MS: number;
export declare function issueChatSession(userId: string | null, secret: string, nowMs?: number, ttlMs?: number): Promise<string>;
export declare function readChatSession(token: unknown, userId: string | null, secret: string, nowMs?: number): Promise<ChatSession | null>;
