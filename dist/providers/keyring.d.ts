import type { HeadersLike, KeyStateStore, Keyring, KeyringOptions, ProviderKey, RateLimitObservation } from './types.js';
export declare function parseRateLimitHeaders(headers: HeadersLike, nowMs?: number): RateLimitObservation;
export declare function createMemoryKeyStateStore(now?: () => number): KeyStateStore;
export declare function createKeyring(keys: ReadonlyArray<string | ProviderKey>, options?: KeyringOptions): Keyring;
