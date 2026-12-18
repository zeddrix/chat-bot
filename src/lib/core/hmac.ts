const BASE64URL = /^[A-Za-z0-9_-]*$/;
const encoder = new TextEncoder();

export function base64UrlEncode(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(text: string): Uint8Array | null {
	if (!BASE64URL.test(text) || text.length % 4 === 1) return null;
	const padded =
		text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
	let binary: string;
	try {
		binary = atob(padded);
	} catch {
		return null;
	}
	const bytes = new Uint8Array(new ArrayBuffer(binary.length));
	for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
	return base64UrlEncode(bytes) === text ? bytes : null;
}

export async function importHmacKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign', 'verify']
	);
}

export async function hmacSign(key: CryptoKey, message: string): Promise<string> {
	const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
	return base64UrlEncode(new Uint8Array(signature));
}

export async function hmacVerify(
	key: CryptoKey,
	message: string,
	signature: string
): Promise<boolean> {
	const bytes = base64UrlDecode(signature);
	if (!bytes || bytes.length !== 32) return false;
	const view = new Uint8Array(new ArrayBuffer(bytes.length));
	view.set(bytes);
	return crypto.subtle.verify('HMAC', key, view, encoder.encode(message));
}
