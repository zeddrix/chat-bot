import type { ChatProvider, ProviderRequest, ProviderStreamEvent } from './types.js';
export declare function streamViaGenerate(provider: ChatProvider, request: ProviderRequest): AsyncGenerator<ProviderStreamEvent, void, undefined>;
export declare function streamOf(provider: ChatProvider, request: ProviderRequest): AsyncIterable<ProviderStreamEvent>;
