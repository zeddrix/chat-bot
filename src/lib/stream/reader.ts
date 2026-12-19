import { createSseFrameParser } from './sse-frames.js';
import { parseWireEvent } from './wire.js';
import type { StreamWireEvent } from './wire.js';

function ignore(): void {
	return;
}

export async function* readWireEvents(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal
): AsyncGenerator<StreamWireEvent, void, undefined> {
	const reader = body.getReader();
	const decoder = new TextDecoder('utf-8');
	const parser = createSseFrameParser();
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<'aborted'>((resolve) => {
		if (!signal) return;
		onAbort = () => resolve('aborted');
		signal.addEventListener('abort', onAbort, { once: true });
	});
	try {
		for (;;) {
			if (signal?.aborted) return;
			const next = await Promise.race([reader.read(), aborted]);
			if (next === 'aborted' || next.done) return;
			const chunk = decoder.decode(next.value, { stream: true });
			for (const frame of parser.push(chunk)) {
				const event = parseWireEvent(frame);
				if (event) yield event;
			}
		}
	} finally {
		if (signal && onAbort) signal.removeEventListener('abort', onAbort);
		reader.cancel().catch(ignore);
	}
}
