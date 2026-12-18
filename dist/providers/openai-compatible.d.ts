import type { ChatProvider, OpenAICompatibleOptions } from './types.js';
export declare const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
export declare const DEFAULT_OPENAI_COMPATIBLE_TEMPERATURE = 0.2;
export declare function openAICompatible(options?: OpenAICompatibleOptions): ChatProvider;
