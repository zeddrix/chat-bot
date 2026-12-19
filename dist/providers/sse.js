const DEFAULT_MAX_SSE_LINE_CHARS = 65_536;
const DEFAULT_MAX_SSE_STREAM_BYTES = 8 * 1024 * 1024;
export class SseLimitError extends Error {
    code;
    constructor(code) {
        super(`SSE stream rejected: ${code}`);
        this.name = 'SseLimitError';
        this.code = code;
    }
}
function limit(value, fallback, label) {
    if (value === undefined)
        return fallback;
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new TypeError(`${label} must be a positive integer`);
    }
    return value;
}
export function createSseParser(options = {}) {
    const maxLineChars = limit(options.maxLineChars, DEFAULT_MAX_SSE_LINE_CHARS, 'maxLineChars');
    const maxStreamBytes = limit(options.maxStreamBytes, DEFAULT_MAX_SSE_STREAM_BYTES, 'maxStreamBytes');
    const decoder = new TextDecoder('utf-8');
    const terminator = /[\r\n]/g;
    let bytes = 0;
    let partial = '';
    let afterCarriageReturn = false;
    let dataLines = [];
    let eventName;
    let lastId;
    let output = [];
    function dispatch() {
        if (dataLines.length === 0) {
            eventName = undefined;
            return;
        }
        const message = { data: dataLines.join('\n') };
        if (eventName !== undefined && eventName !== '')
            message.event = eventName;
        if (lastId !== undefined && lastId !== '')
            message.id = lastId;
        output.push(message);
        dataLines = [];
        eventName = undefined;
    }
    function readLine(line) {
        if (line === '') {
            dispatch();
            return;
        }
        if (line.charCodeAt(0) === 0x3a)
            return;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.charCodeAt(0) === 0x20)
            value = value.slice(1);
        if (field === 'data')
            dataLines.push(value);
        else if (field === 'event')
            eventName = value;
        else if (field === 'id' && !value.includes('\0'))
            lastId = value;
    }
    function scan(text) {
        let start = 0;
        if (afterCarriageReturn && text !== '') {
            afterCarriageReturn = false;
            if (text.charCodeAt(0) === 0x0a)
                start = 1;
        }
        terminator.lastIndex = start;
        for (;;) {
            const found = terminator.exec(text);
            if (found === null)
                break;
            let at = found.index;
            const line = partial + text.slice(start, at);
            partial = '';
            if (line.length > maxLineChars)
                throw new SseLimitError('LINE_TOO_LONG');
            readLine(line);
            if (text.charCodeAt(at) === 0x0d) {
                if (at + 1 < text.length) {
                    if (text.charCodeAt(at + 1) === 0x0a)
                        at += 1;
                }
                else {
                    afterCarriageReturn = true;
                }
            }
            start = at + 1;
            terminator.lastIndex = start;
        }
        if (start < text.length) {
            partial += text.slice(start);
            if (partial.length > maxLineChars)
                throw new SseLimitError('LINE_TOO_LONG');
        }
    }
    function take() {
        const taken = output;
        output = [];
        return taken;
    }
    return {
        push(chunk) {
            if (!(chunk instanceof Uint8Array))
                throw new TypeError('SSE chunks must be bytes');
            bytes += chunk.byteLength;
            if (bytes > maxStreamBytes)
                throw new SseLimitError('STREAM_TOO_LARGE');
            scan(decoder.decode(chunk, { stream: true }));
            return take();
        },
        end() {
            const tail = decoder.decode();
            if (tail !== '')
                scan(tail);
            if (partial !== '') {
                const line = partial;
                partial = '';
                readLine(line);
            }
            dispatch();
            return take();
        }
    };
}
export async function* parseSse(source, options = {}) {
    const parser = createSseParser(options);
    for await (const chunk of source) {
        for (const message of parser.push(chunk))
            yield message;
    }
    for (const message of parser.end())
        yield message;
}
