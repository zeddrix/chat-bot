import type { AnthropicOptions, ChatProvider } from './types.js';
export declare const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
export declare function anthropic(options?: AnthropicOptions): ChatProvider;
