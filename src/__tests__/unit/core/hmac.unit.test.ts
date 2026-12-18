import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
	base64UrlDecode,
	base64UrlEncode,
	hmacSign,
	hmacVerify,
	importHmacKey
} from '../../../lib/core/hmac.js';

describe('Web Crypto HMAC helpers', () => {
	it('given bytes, when base64url encoded and decoded, then they round-trip without padding or unsafe characters', () => {
		const bytes = new Uint8Array([0, 251, 255, 62, 63, 1, 2]);

		const text = base64UrlEncode(bytes);

		expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(base64UrlDecode(text)).toEqual(bytes);
		expect(base64UrlEncode(new Uint8Array())).toBe('');
	});

	it('given non-canonical, padded or foreign-alphabet text, when decoded, then it is refused', () => {
		const text = base64UrlEncode(new Uint8Array([1, 2, 3, 4]));
		const nonCanonical = `${text.slice(0, -1)}${text.endsWith('E') ? 'F' : 'E'}`;

		for (const bad of [`${text}=`, 'ab+/', 'a', 'ab cd', nonCanonical]) {
			expect(base64UrlDecode(bad), bad).toBeNull();
		}
	});

	it('given a secret and a message, when signed, then the signature matches node HMAC-SHA256 and verifies only for the same message and key', async () => {
		const key = await importHmacKey('secret');

		const sig = await hmacSign(key, 'héllo \u{1F3B8}');

		expect(sig).toBe(
			createHmac('sha256', 'secret').update('héllo \u{1F3B8}', 'utf8').digest('base64url')
		);
		const verifySpy = vi.spyOn(globalThis.crypto.subtle, 'verify');
		try {
			expect(await hmacVerify(key, 'héllo \u{1F3B8}', sig)).toBe(true);
			expect(verifySpy).toHaveBeenCalledTimes(1);
			expect(verifySpy.mock.calls[0][0]).toBe('HMAC');
			expect(verifySpy.mock.calls[0][1]).toBe(key);
		} finally {
			verifySpy.mockRestore();
		}
		expect(await hmacVerify(key, 'hello', sig)).toBe(false);
		expect(await hmacVerify(await importHmacKey('other'), 'héllo \u{1F3B8}', sig)).toBe(false);
		expect(await hmacVerify(key, 'héllo \u{1F3B8}', 'not base64!')).toBe(false);
	});
});
