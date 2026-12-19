import type { GenerateInput } from '../core/types.js';
import type { ProviderStreamEvent } from '../providers/types.js';
export type GenerateStreamFunction = (input: GenerateInput) => AsyncIterable<ProviderStreamEvent> | Promise<AsyncIterable<ProviderStreamEvent>>;
export interface StreamHandle {
    isClosed(): boolean;
    close(): void;
    onClose(callback: () => void): void;
}
export declare function createStreamHandle(): StreamHandle;
export declare function openStream(iterable: unknown): AsyncIterator<ProviderStreamEvent>;
export declare function releaseStream(iterator: AsyncIterator<ProviderStreamEvent> | undefined): void;
export declare function forwardStream(start: () => AsyncIterable<ProviderStreamEvent> | Promise<AsyncIterable<ProviderStreamEvent>>, handle: StreamHandle): AsyncGenerator<ProviderStreamEvent, void, undefined>;
export declare function hitEvents(text: string, provider: string): ProviderStreamEvent[];
export declare function emitSafely<E>(onEvent: ((event: E) => void | Promise<void>) | undefined, event: E): void;
export declare function closableStream(body: AsyncGenerator<ProviderStreamEvent, void, undefined>, handle: StreamHandle): AsyncIterableIterator<ProviderStreamEvent>;
