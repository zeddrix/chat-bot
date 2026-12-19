import { createStreamIterator } from './stream-iterator.js';
import { StageError, abortReason, capCodePoints, checkGenerated, createRun, isPlainObject, malformed, modelRequests, raceAbort, readSignal } from './run.js';
const DEFAULT_STREAM_HOLD_BACK = 512;
const MIN_ATTEMPT_STEP = 16;
const MAX_STREAM_CHARS = 262_144;
const MAX_TOOL_EVENTS = 64;
const MAX_TOOL_NAME_CHARS = 64;
const TOOL_CODE = /^[A-Z_]{1,32}$/;
function ignore() {
    return;
}
function endsInsidePair(text) {
    const last = text.charCodeAt(text.length - 1);
    return last >= 0xd800 && last <= 0xdbff;
}
function finiteCount(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function toError(failure) {
    return {
        type: 'error',
        code: failure.code,
        stage: failure.stage,
        ...(failure.reason !== undefined ? { reason: failure.reason } : {}),
        ...(failure.detail !== undefined ? { detail: failure.detail } : {}),
        ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
        ...(failure.limiter !== undefined ? { limiter: failure.limiter } : {}),
        ...(failure.remaining !== undefined ? { remaining: failure.remaining } : {}),
        ...(failure.flag !== undefined ? { flag: failure.flag } : {}),
        ...(failure.sessionToken !== undefined ? { sessionToken: failure.sessionToken } : {}),
        ...('cause' in failure ? { cause: failure.cause } : {})
    };
}
function toDone(result) {
    return {
        type: 'done',
        reply: result.reply,
        userMessage: result.userMessage,
        documents: result.documents,
        ...(result.sources !== undefined ? { sources: result.sources } : {}),
        ...(result.remaining !== undefined ? { remaining: result.remaining } : {}),
        ...(result.sessionToken !== undefined ? { sessionToken: result.sessionToken } : {}),
        ...(result.turns !== undefined ? { turns: result.turns } : {})
    };
}
export function streamRequest(settings, request, ctx) {
    const { config } = settings;
    const controller = new AbortController();
    const signal = controller.signal;
    const requestSignal = readSignal(request.signal);
    const run = createRun(settings, request, ctx, signal);
    let detach = ignore;
    function attach() {
        if (!requestSignal)
            return;
        if (requestSignal.aborted) {
            controller.abort(requestSignal.reason);
            return;
        }
        const onAbort = () => controller.abort(requestSignal.reason);
        requestSignal.addEventListener('abort', onAbort, { once: true });
        detach = () => requestSignal.removeEventListener('abort', onAbort);
    }
    async function* produce() {
        let settled = false;
        let succeeded = false;
        let iterator;
        const toolQueue = [];
        let toolsSeen = 0;
        let notify;
        let metaSent = false;
        let raw = '';
        let emitted = '';
        let emittedPoints = 0;
        let carry = '';
        let lastAttempt = 0;
        let inputTokens;
        let outputTokens;
        let requests;
        function sink(event) {
            if (!isPlainObject(event))
                return;
            if (event.kind !== 'tool' ||
                typeof event.tool !== 'string' ||
                typeof event.ok !== 'boolean') {
                return;
            }
            if (toolsSeen >= MAX_TOOL_EVENTS)
                return;
            toolsSeen += 1;
            toolQueue.push({
                type: 'tool',
                name: capCodePoints(event.tool, MAX_TOOL_NAME_CHARS),
                ok: event.ok,
                ...(typeof event.code === 'string' && TOOL_CODE.test(event.code)
                    ? { code: event.code }
                    : {})
            });
            notify?.();
        }
        function waitForTool() {
            if (toolQueue.length > 0)
                return Promise.resolve();
            return new Promise((resolve) => {
                notify = resolve;
            });
        }
        function meta() {
            const token = run.sessionToken();
            const left = run.remaining();
            return {
                type: 'meta',
                ...(token ? { sessionToken: token } : {}),
                ...(left !== undefined ? { remaining: left } : {})
            };
        }
        function interrupted() {
            if (signal.aborted)
                throw new StageError('generate', abortReason(signal));
        }
        async function candidate(prepared, text) {
            const filtering = config.filterOutput !== undefined;
            let filtered = text;
            let hold = 0;
            try {
                if (filtering) {
                    filtered = await raceAbort(run.filterPartial(prepared, text), signal);
                    hold = DEFAULT_STREAM_HOLD_BACK;
                    if (config.streamHoldBack) {
                        const value = await raceAbort(config.streamHoldBack({
                            text: filtered,
                            raw: text,
                            documents: prepared.documents,
                            ctx
                        }), signal);
                        hold = Number.isSafeInteger(value) && value >= 0 ? value : Number.POSITIVE_INFINITY;
                    }
                }
            }
            catch {
                return '';
            }
            const points = Array.from(filtered);
            let limit = Math.max(0, points.length - hold);
            if (settings.sessionCap !== undefined)
                limit = Math.min(limit, settings.sessionCap);
            let next = points.slice(0, limit).join('');
            if (endsInsidePair(next))
                next = next.slice(0, -1);
            if (next.length > emitted.length && next.startsWith(emitted)) {
                const piece = next.slice(emitted.length);
                emitted = next;
                return piece;
            }
            return '';
        }
        function passThrough(text) {
            let value = carry + text;
            carry = '';
            if (endsInsidePair(value)) {
                carry = value.slice(-1);
                value = value.slice(0, -1);
            }
            if (settings.sessionCap === undefined) {
                emitted += value;
                return value;
            }
            const points = Array.from(value);
            const room = Math.max(0, settings.sessionCap - emittedPoints);
            const piece = points.slice(0, room).join('');
            emittedPoints += Math.min(points.length, room);
            emitted += piece;
            return piece;
        }
        function releaseSource() {
            const open = iterator;
            iterator = undefined;
            if (open && typeof open.return === 'function') {
                try {
                    Promise.resolve(open.return()).then(ignore, ignore);
                }
                catch {
                    ignore();
                }
            }
        }
        function cleanup() {
            detach();
            if (!succeeded && !signal.aborted) {
                controller.abort(new DOMException('The stream ended early.', 'AbortError'));
            }
            releaseSource();
        }
        try {
            attach();
            const prepared = await run.gates();
            if (!prepared.ok) {
                settled = true;
                cleanup();
                yield toError(prepared);
                return;
            }
            const input = { ...run.generateInput(prepared), onToolEvent: sink };
            const generateStream = config.generateStream;
            let generated;
            if (generateStream) {
                const source = await run.stage('generate', async () => {
                    const iterable = await generateStream(input);
                    if (typeof iterable !== 'object' ||
                        iterable === null ||
                        typeof iterable[Symbol.asyncIterator] !==
                            'function') {
                        return malformed('generateStream');
                    }
                    return iterable[Symbol.asyncIterator]();
                });
                iterator = source;
                let pending;
                const readItem = () => {
                    if (toolQueue.length > 0)
                        return Promise.resolve({ kind: 'tool' });
                    pending ??= source.next();
                    const read = pending;
                    return Promise.race([
                        read.then((result) => ({ kind: 'event', result })),
                        waitForTool().then(() => ({ kind: 'tool' }))
                    ]);
                };
                let finished = false;
                while (!finished) {
                    const item = await run.stage('generate', readItem);
                    if (item.kind === 'event')
                        pending = undefined;
                    if (!metaSent) {
                        metaSent = true;
                        yield meta();
                        interrupted();
                    }
                    while (toolQueue.length > 0) {
                        const event = toolQueue.shift();
                        if (event)
                            yield event;
                        interrupted();
                    }
                    if (item.kind === 'tool')
                        continue;
                    if (item.result.done) {
                        throw new StageError('generate', new Error('the stream ended before done'));
                    }
                    const event = item.result.value;
                    if (!isPlainObject(event))
                        continue;
                    if (event.type === 'delta' && typeof event.text === 'string' && event.text !== '') {
                        raw += event.text;
                        if (raw.length > MAX_STREAM_CHARS) {
                            throw new StageError('generate', new RangeError('the stream output limit was reached'));
                        }
                        let piece = '';
                        if (!config.filterOutput) {
                            piece = passThrough(event.text);
                        }
                        else if (raw.length - lastAttempt >=
                            Math.max(MIN_ATTEMPT_STEP, Math.ceil(lastAttempt / 8))) {
                            lastAttempt = raw.length;
                            piece = await candidate(prepared, raw);
                        }
                        if (piece) {
                            yield { type: 'delta', text: piece };
                            interrupted();
                        }
                    }
                    else if (event.type === 'usage') {
                        inputTokens = finiteCount(event.inputTokens) ?? inputTokens;
                        outputTokens = finiteCount(event.outputTokens) ?? outputTokens;
                    }
                    else if (event.type === 'done') {
                        requests = event.requests;
                        finished = true;
                    }
                }
                releaseSource();
                generated = {
                    text: raw,
                    requests: modelRequests(requests),
                    ...(inputTokens !== undefined ? { inputTokens } : {}),
                    ...(outputTokens !== undefined ? { outputTokens } : {})
                };
            }
            else {
                generated = await run.stage('generate', async () => checkGenerated(await config.generate(input)));
                yield meta();
                interrupted();
            }
            const result = await run.finish(prepared, generated);
            succeeded = true;
            settled = true;
            cleanup();
            if (result.reply.length > emitted.length && result.reply.startsWith(emitted)) {
                yield { type: 'delta', text: result.reply.slice(emitted.length) };
            }
            if (result.sources)
                yield { type: 'sources', sources: result.sources };
            yield toDone(result);
        }
        catch (error) {
            if (!settled) {
                settled = true;
                cleanup();
                const failure = await run.fail(error);
                yield toError(failure);
            }
        }
        finally {
            cleanup();
            if (!settled) {
                settled = true;
                await run.fail(new StageError('generate', abortReason(signal)));
            }
        }
    }
    return createStreamIterator(produce(), () => {
        detach();
        controller.abort(new DOMException('The stream was closed by the consumer.', 'AbortError'));
    });
}
