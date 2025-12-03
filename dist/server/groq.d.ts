/**
 * Groq API Client
 * Handles communication with Groq's chat completion API
 */
import type { ChatMessageRole } from '../types/index.js';
/**
 * Message format for Groq API
 */
interface GroqMessage {
    role: ChatMessageRole;
    content: string;
}
/**
 * Configuration for Groq API call
 */
interface GroqConfig {
    apiKey: string;
    model?: string;
    temperature?: number;
    maxTokens?: number;
}
/**
 * Response from Groq API
 */
interface GroqResponse {
    success: boolean;
    message?: string;
    error?: string;
}
/**
 * Send messages to Groq API and get completion
 *
 * @param messages - Array of messages to send
 * @param config - Groq configuration
 * @returns Response with success status and message or error
 */
export declare function sendToGroq(messages: GroqMessage[], config: GroqConfig): Promise<GroqResponse>;
export {};
