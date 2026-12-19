import { createRunSettings, handleRequest, isPlainObject } from './run.js';
import { streamRequest } from './stream.js';
export const DEFAULT_MAX_MESSAGE_CHARS = 1000;
function validateConfig(config) {
    if (!isPlainObject(config) || typeof config.generate !== 'function') {
        throw new TypeError('createChatPipeline needs a generate function');
    }
    const max = config.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS;
    if (!Number.isSafeInteger(max) || max <= 0) {
        throw new TypeError('maxMessageChars must be a positive integer');
    }
    if (config.session !== undefined &&
        (typeof config.session.secret !== 'string' || !config.session.secret)) {
        throw new TypeError('session.secret must be a non-empty string');
    }
    if (config.verifyHuman && !config.session) {
        throw new TypeError('verifyHuman needs session.secret to issue chat session tokens');
    }
    if (config.generateStream !== undefined && typeof config.generateStream !== 'function') {
        throw new TypeError('generateStream must be a function');
    }
    if (config.streamHoldBack !== undefined && typeof config.streamHoldBack !== 'function') {
        throw new TypeError('streamHoldBack must be a function');
    }
}
export function createChatPipeline(config) {
    validateConfig(config);
    const settings = createRunSettings(config, config.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS);
    function handle(request, ctx) {
        return handleRequest(settings, request, ctx);
    }
    function stream(request, ctx) {
        return streamRequest(settings, request, ctx);
    }
    return { handle, stream };
}
