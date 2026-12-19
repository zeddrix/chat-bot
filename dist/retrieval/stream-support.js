import { createStreamIterator } from '../core/stream-iterator.js';
import { isRecord } from './util.js';
function ignore() {
    return;
}
export function createStreamHandle() {
    let closed = false;
    const callbacks = [];
    return {
        isClosed: () => closed,
        close() {
            closed = true;
            for (const callback of callbacks.splice(0)) {
                try {
                    callback();
                }
                catch {
                    ignore();
                }
            }
        },
        onClose(callback) {
            if (closed)
                callback();
            else
                callbacks.push(callback);
        }
    };
}
export function openStream(iterable) {
    if (!isRecord(iterable) ||
        typeof iterable[Symbol.asyncIterator] !==
            'function') {
        throw new TypeError('the provider stream must be an async iterable');
    }
    return iterable[Symbol.asyncIterator]();
}
export function releaseStream(iterator) {
    if (!iterator || typeof iterator.return !== 'function')
        return;
    try {
        Promise.resolve(iterator.return()).then(ignore, ignore);
    }
    catch {
        ignore();
    }
}
export async function* forwardStream(start, handle) {
    if (handle.isClosed())
        return;
    const iterator = openStream(await start());
    handle.onClose(() => releaseStream(iterator));
    if (handle.isClosed())
        return;
    let finished = false;
    try {
        for (;;) {
            let step;
            try {
                step = await iterator.next();
            }
            catch (error) {
                finished = true;
                throw error;
            }
            if (step.done) {
                finished = true;
                return;
            }
            yield step.value;
        }
    }
    finally {
        if (!finished)
            handle.close();
    }
}
export function hitEvents(text, provider) {
    return [
        ...(text === '' ? [] : [{ type: 'delta', text }]),
        { type: 'done', provider, model: provider }
    ];
}
export function emitSafely(onEvent, event) {
    try {
        const pending = onEvent?.(event);
        if (pending && typeof pending.then === 'function')
            pending.then(undefined, ignore);
    }
    catch {
        ignore();
    }
}
export function closableStream(body, handle) {
    return createStreamIterator(body, () => handle.close());
}
