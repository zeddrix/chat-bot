export declare function base64UrlEncode(bytes: Uint8Array): string;
export declare function base64UrlDecode(text: string): Uint8Array | null;
export declare function importHmacKey(secret: string): Promise<CryptoKey>;
export declare function hmacSign(key: CryptoKey, message: string): Promise<string>;
export declare function hmacVerify(key: CryptoKey, message: string, signature: string): Promise<boolean>;
