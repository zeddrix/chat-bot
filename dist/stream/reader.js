import { createSseFrameParser } from './sse-frames.js';
import { parseWireEvent } from './wire.js';
function ignore() {
    return;
}
export async function* readWireEvents(body, signal) {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    const parser = createSseFrameParser();
    let onAbort;
    const aborted = new Promise((resolve) => {
        if (!signal)
            return;
        onAbort = () => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
        for (;;) {
            if (signal?.aborted)
                return;
            const next = await Promise.race([reader.read(), aborted]);
            if (next === 'aborted' || next.done)
                return;
            const chunk = decoder.decode(next.value, { stream: true });
            for (const frame of parser.push(chunk)) {
                const event = parseWireEvent(frame);
                if (event)
                    yield event;
            }
        }
    }
    finally {
        if (signal && onAbort)
            signal.removeEventListener('abort', onAbort);
        reader.cancel().catch(ignore);
    }
}
