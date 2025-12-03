/**
 * Prompt Builder
 * Builds system prompts from structured KnowledgeBase config
 */
import type { KnowledgeBase } from '../types/index.js';
/**
 * Build a system prompt from a structured KnowledgeBase config
 *
 * @param kb - The knowledge base configuration
 * @returns Formatted system prompt string
 */
export declare function buildSystemPrompt(kb: KnowledgeBase): string;
