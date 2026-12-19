import { StreamProtocolError } from './wire.js';
const DEFAULT_MAX_BUFFER_CHARS = 1_000_000;
export function createSseFrameParser(options = {}) {
    const maxBufferChars = options.maxBufferChars ?? DEFAULT_MAX_BUFFER_CHARS;
    let line = '';
    let eventName = '';
    let dataLines = [];
    let dataChars = 0;
    let skipLineFeed = false;
    function readField(text) {
        if (text.startsWith(':'))
            return;
        const colon = text.indexOf(':');
        const name = colon === -1 ? text : text.slice(0, colon);
        let value = colon === -1 ? '' : text.slice(colon + 1);
        if (value.startsWith(' '))
            value = value.slice(1);
        if (name === 'event') {
            eventName = value;
        }
        else if (name === 'data') {
            dataLines.push(value);
            dataChars += value.length + 1;
        }
    }
    function endLine(frames) {
        if (line !== '') {
            readField(line);
            line = '';
            return;
        }
        if (dataLines.length > 0) {
            frames.push({ event: eventName === '' ? 'message' : eventName, data: dataLines.join('\n') });
        }
        eventName = '';
        dataLines = [];
        dataChars = 0;
    }
    function push(text) {
        const frames = [];
        for (let index = 0; index < text.length; index += 1) {
            const char = text[index];
            if (skipLineFeed) {
                skipLineFeed = false;
                if (char === '\n')
                    continue;
            }
            if (char === '\r' || char === '\n') {
                skipLineFeed = char === '\r';
                endLine(frames);
                continue;
            }
            line += char;
            if (line.length + dataChars > maxBufferChars) {
                throw new StreamProtocolError('The event stream holds more unfinished data than allowed');
            }
        }
        return frames;
    }
    return { push };
}
