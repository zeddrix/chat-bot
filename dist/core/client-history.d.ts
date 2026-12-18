import type { InjectionDetectionResult } from '../types/index.js';
import type { ClientHistoryOptions, ClientHistoryResult } from './types.js';
export declare function checkInjectionForms(raw: string, sanitized: string, detect?: (text: string) => InjectionDetectionResult): InjectionDetectionResult;
export declare function validateClientHistory(raw: unknown, options?: ClientHistoryOptions): ClientHistoryResult;
