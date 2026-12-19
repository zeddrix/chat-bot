import { closableStream, createStreamHandle, emitSafely, forwardStream, hitEvents } from './stream-support.js';
export function withFaqShortCircuitStream(generateStream, matcher, options = {}) {
    if (typeof generateStream !== 'function') {
        throw new TypeError('withFaqShortCircuitStream needs a generateStream function');
    }
    if (typeof matcher !== 'function') {
        throw new TypeError('withFaqShortCircuitStream needs a matcher');
    }
    return (input) => {
        const handle = createStreamHandle();
        async function* body() {
            if (handle.isClosed())
                return;
            let match = null;
            let failed = false;
            try {
                match = matcher(input.userMessage);
            }
            catch {
                failed = true;
                emitSafely(options.onEvent, { kind: 'error' });
            }
            if (match) {
                emitSafely(options.onEvent, { kind: 'faq', id: match.id, score: match.score });
                yield* hitEvents(match.answer, 'faq');
                return;
            }
            if (!failed)
                emitSafely(options.onEvent, { kind: 'miss' });
            yield* forwardStream(() => generateStream(input), handle);
        }
        return closableStream(body(), handle);
    };
}
