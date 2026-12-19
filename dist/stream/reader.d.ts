import type { StreamWireEvent } from './wire.js';
export declare function readWireEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<StreamWireEvent, void, undefined>;
