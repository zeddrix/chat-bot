import { hmacSign, hmacVerify, importHmacKey } from './hmac.js';
export const CHAT_HISTORY_MAX_TURNS = 10;
const DEFAULT_PURPOSE = 'chat-bot:turn:v1';
const DEFAULT_MAX_USER_CHARS = 1000;
export const DEFAULT_MAX_ASSISTANT_CHARS = 4000;
function isPosition(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
export function createSignedHistory(session, secret, options = {}) {
    if (!secret)
        throw new TypeError('A signing secret is required');
    const maxTurns = options.maxTurns ?? CHAT_HISTORY_MAX_TURNS;
    const purpose = options.purpose ?? DEFAULT_PURPOSE;
    const maxUserChars = options.maxUserChars ?? DEFAULT_MAX_USER_CHARS;
    const maxAssistantChars = options.maxAssistantChars ?? DEFAULT_MAX_ASSISTANT_CHARS;
    const keyPromise = importHmacKey(secret);
    function message(seq, turn, prev) {
        return JSON.stringify([purpose, session.sessionId, seq, turn.role, turn.content, prev]);
    }
    function candidate(entry) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
            return null;
        const { role, content, seq, prev, sig } = entry;
        if (role !== 'user' && role !== 'assistant')
            return null;
        if (typeof content !== 'string' || typeof prev !== 'string' || typeof sig !== 'string') {
            return null;
        }
        if (!isPosition(seq))
            return null;
        const cap = role === 'user' ? maxUserChars : maxAssistantChars;
        if (content.length > cap * 2 || Array.from(content).length > cap)
            return null;
        return { role, content, seq, prev, sig };
    }
    async function sign(turn, seq, prev = '') {
        if (!isPosition(seq))
            throw new RangeError('seq must be a non-negative integer');
        const sig = await hmacSign(await keyPromise, message(seq, turn, prev));
        return { role: turn.role, content: turn.content, seq, prev, sig };
    }
    async function verify(history) {
        const empty = { turns: [], nextSeq: 0, lastSig: '' };
        if (!Array.isArray(history) || maxTurns <= 0)
            return empty;
        const key = await keyPromise;
        const kept = [];
        for (const entry of history.slice(-2 * maxTurns)) {
            const turn = candidate(entry);
            if (!turn)
                continue;
            const last = kept.at(-1);
            if (last && (turn.seq <= last.seq || turn.prev !== last.sig))
                continue;
            if (await hmacVerify(key, message(turn.seq, turn, turn.prev), turn.sig))
                kept.push(turn);
        }
        const last = kept.at(-1);
        if (!last)
            return empty;
        return {
            turns: kept.slice(-maxTurns).map(({ role, content }) => ({ role, content })),
            nextSeq: last.seq + 1,
            lastSig: last.sig
        };
    }
    return { sign, verify };
}
