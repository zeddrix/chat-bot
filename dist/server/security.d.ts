/**
 * Security Utilities
 * Prompt injection detection and message sanitization
 */
import type { InjectionDetectionResult } from '../types/index.js';
/**
 * Check if message contains prompt injection attempts
 *
 * @param message - The user message to check
 * @returns Detection result with isInjection, isSuspicious, and matched pattern
 */
export declare function detectPromptInjection(message: string): InjectionDetectionResult;
/**
 * Sanitize user message for safety
 *
 * @param message - The user message to sanitize
 * @param maxLength - Maximum allowed length (default: 1000)
 * @returns Sanitized message
 */
export declare function sanitizeMessage(message: string, maxLength?: number): string;
