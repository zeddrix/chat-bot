import { base64UrlDecode, base64UrlEncode, hmacSign, hmacVerify, importHmacKey } from './hmac.js';
export const CHAT_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const PURPOSE = 'chat-bot:session:v1';
function signingInput(payload) {
    return JSON.stringify([PURPOSE, payload]);
}
export async function issueChatSession(userId, secret, nowMs = Date.now(), ttlMs = CHAT_SESSION_TTL_MS) {
    if (!secret)
        throw new TypeError('A chat session secret is required');
    const sid = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
    const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ sid, uid: userId, exp: nowMs + ttlMs })));
    const key = await importHmacKey(secret);
    return `${payload}.${await hmacSign(key, signingInput(payload))}`;
}
function parsePayload(payload) {
    const bytes = base64UrlDecode(payload);
    if (!bytes)
        return null;
    let data;
    try {
        data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    }
    catch {
        return null;
    }
    if (typeof data !== 'object' || data === null)
        return null;
    const { sid, uid, exp } = data;
    if (typeof sid !== 'string' || sid.length < 16)
        return null;
    if (uid !== null && typeof uid !== 'string')
        return null;
    if (typeof exp !== 'number' || !Number.isFinite(exp))
        return null;
    return { sid, uid, exp };
}
export async function readChatSession(token, userId, secret, nowMs = Date.now()) {
    if (!secret || typeof token !== 'string')
        return null;
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1])
        return null;
    const [payload, signature] = parts;
    try {
        const key = await importHmacKey(secret);
        if (!(await hmacVerify(key, signingInput(payload), signature)))
            return null;
    }
    catch {
        return null;
    }
    const data = parsePayload(payload);
    if (!data || data.uid !== userId || nowMs >= data.exp)
        return null;
    return { sessionId: data.sid, userId: data.uid, expiresAt: data.exp };
}
