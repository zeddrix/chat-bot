const BASE64URL = /^[A-Za-z0-9_-]*$/;
const encoder = new TextEncoder();
export function base64UrlEncode(bytes) {
    let binary = '';
    for (const byte of bytes)
        binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function base64UrlDecode(text) {
    if (!BASE64URL.test(text) || text.length % 4 === 1)
        return null;
    const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
    let binary;
    try {
        binary = atob(padded);
    }
    catch {
        return null;
    }
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i += 1)
        bytes[i] = binary.charCodeAt(i);
    return base64UrlEncode(bytes) === text ? bytes : null;
}
export async function importHmacKey(secret) {
    return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
export async function hmacSign(key, message) {
    const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
    return base64UrlEncode(new Uint8Array(signature));
}
export async function hmacVerify(key, message, signature) {
    const bytes = base64UrlDecode(signature);
    if (!bytes || bytes.length !== 32)
        return false;
    const view = new Uint8Array(new ArrayBuffer(bytes.length));
    view.set(bytes);
    return crypto.subtle.verify('HMAC', key, view, encoder.encode(message));
}
