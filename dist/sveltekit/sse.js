export const DEFAULT_SSE_HEARTBEAT_MS = 15000;
export const MAX_SSE_HEARTBEAT_MS = 2_147_483_647;
export const SSE_HEARTBEAT_FRAME = ': keep-alive\n\n';
export const SSE_RESPONSE_HEADERS = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    'x-accel-buffering': 'no'
};
const EVENT_STREAM = 'text/event-stream';
const globalTimers = {
    setInterval: (handler, ms) => setInterval(handler, ms),
    clearInterval: (handle) => clearInterval(handle)
};
const TICK = Symbol('tick');
function ignore() {
    return;
}
export function acceptsEventStream(request) {
    let accept;
    try {
        const headers = request
            ?.headers;
        accept = headers?.get('accept');
    }
    catch {
        return false;
    }
    if (typeof accept !== 'string')
        return false;
    return accept.split(',').some((range) => {
        const [type, ...parameters] = range.split(';');
        if (type.trim().toLowerCase() !== EVENT_STREAM)
            return false;
        return !parameters.some((parameter) => {
            const [key, value] = parameter.split('=');
            return key.trim().toLowerCase() === 'q' && Number(value?.trim()) === 0;
        });
    });
}
export function encodeSseEvent(name, data) {
    const json = JSON.stringify(data);
    if (typeof json !== 'string')
        throw new TypeError('The event payload is not JSON serializable');
    const line = json.replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
    return `event: ${name}\ndata: ${line}\n\n`;
}
export function createSseStream(options) {
    const { iterator, wire, unavailable, signal } = options;
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
    const timers = options.timers ?? globalTimers;
    const encoder = new TextEncoder();
    let queued = options.first;
    let finished = false;
    let armed = false;
    let handle;
    let wake;
    let pending;
    let controller;
    function finish() {
        if (finished)
            return;
        finished = true;
        if (armed) {
            armed = false;
            timers.clearInterval(handle);
        }
        signal?.removeEventListener('abort', onAbort);
        try {
            Promise.resolve(iterator.return?.()).then(ignore, ignore);
        }
        catch {
            ignore();
        }
    }
    function onAbort() {
        finish();
        controller?.close();
    }
    function arm() {
        if (armed || heartbeatMs <= 0)
            return;
        armed = true;
        handle = timers.setInterval(() => wake?.(), heartbeatMs);
    }
    async function advance() {
        arm();
        const read = (pending ??= (async () => iterator.next())());
        const tick = new Promise((resolve) => {
            wake = () => resolve(TICK);
        });
        const outcome = await Promise.race([read, tick]);
        if (outcome !== TICK)
            pending = undefined;
        return outcome;
    }
    function frameOf(event) {
        try {
            const frame = wire(event);
            if (!frame)
                return undefined;
            return { text: encodeSseEvent(frame.name, frame.data), last: frame.last };
        }
        catch {
            return { text: encodeSseEvent(unavailable.name, unavailable.data), last: true };
        }
    }
    function write(output, text, last) {
        output.enqueue(encoder.encode(text));
        if (last) {
            finish();
            output.close();
        }
    }
    async function pull(output) {
        while (!finished) {
            let event;
            if (queued) {
                event = queued;
                queued = undefined;
            }
            else {
                let outcome;
                try {
                    outcome = await advance();
                }
                catch {
                    if (finished)
                        return;
                    write(output, encodeSseEvent(unavailable.name, unavailable.data), true);
                    return;
                }
                if (finished)
                    return;
                if (outcome === TICK) {
                    output.enqueue(encoder.encode(SSE_HEARTBEAT_FRAME));
                    return;
                }
                if (outcome.done) {
                    finish();
                    output.close();
                    return;
                }
                event = outcome.value;
            }
            const frame = frameOf(event);
            if (frame) {
                write(output, frame.text, frame.last);
                return;
            }
        }
    }
    return new ReadableStream({
        start(output) {
            controller = output;
            if (!signal)
                return;
            if (signal.aborted)
                onAbort();
            else
                signal.addEventListener('abort', onAbort, { once: true });
        },
        pull,
        cancel() {
            finish();
        }
    }, { highWaterMark: 0 });
}
