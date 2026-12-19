import type { ChatContext, Limiter, LimiterResult } from '../core/types.js';
import {
	LimiterUnavailableError,
	assertLimiterWindow,
	resolveLimiterKey,
	type LimiterWindowOptions
} from './key.js';

export const DEFAULT_MEMORY_LIMITER_MAX_KEYS = 10_000;

export type MemoryLimiterOnFull = 'evict-oldest' | 'deny';

export interface MemoryLimiterOptions extends LimiterWindowOptions {
	maxKeys?: number;
	onFull?: MemoryLimiterOnFull;
}

export interface MemoryLimiter extends Limiter {
	consume(key: string, ctx: ChatContext): LimiterResult;
	size(): number;
	clear(): void;
}

interface Entry {
	count: number;
	resetAt: number;
}

export function createMemoryLimiter(options: MemoryLimiterOptions): MemoryLimiter {
	assertLimiterWindow(options);
	const maxKeys = options.maxKeys ?? DEFAULT_MEMORY_LIMITER_MAX_KEYS;
	const onFull = options.onFull ?? 'evict-oldest';
	if (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > 1_000_000) {
		throw new TypeError('limiter maxKeys must be an integer from 1 to 1000000');
	}
	if (onFull !== 'evict-oldest' && onFull !== 'deny') {
		throw new TypeError('limiter onFull must be evict-oldest or deny');
	}
	const { name, limit, windowMs, phase, key: ownKey } = options;
	const clock = options.now ?? Date.now;
	const entries = new Map<string, Entry>();

	function readClock(): number {
		let value: unknown;
		try {
			value = clock();
		} catch {
			throw new LimiterUnavailableError('exception');
		}
		if (typeof value !== 'number' || !Number.isFinite(value)) {
			throw new LimiterUnavailableError('exception');
		}
		return value;
	}

	function sweep(at: number): void {
		for (const [key, entry] of entries) {
			if (entry.resetAt > at) break;
			entries.delete(key);
		}
	}

	function oldest(): [string, Entry] | undefined {
		const first = entries.entries().next();
		return first.done ? undefined : first.value;
	}

	function outcome(entry: Entry): LimiterResult {
		const result: LimiterResult = {
			allowed: entry.count <= limit,
			remaining: Math.max(limit - entry.count, 0),
			resetAt: entry.resetAt
		};
		return result;
	}

	function consume(pipelineKey: string, ctx: ChatContext): LimiterResult {
		const key = resolveLimiterKey(pipelineKey, ctx, ownKey);
		const at = readClock();
		const current = entries.get(key);
		if (current && current.resetAt > at) {
			current.count = Math.min(current.count + 1, limit + 1);
			return outcome(current);
		}
		if (current) entries.delete(key);
		if (entries.size >= maxKeys) {
			sweep(at);
			const first = oldest();
			if (first && entries.size >= maxKeys) {
				if (onFull === 'deny') return { allowed: false, remaining: 0, resetAt: first[1].resetAt };
				entries.delete(first[0]);
			}
		}
		const fresh: Entry = { count: 1, resetAt: at + windowMs };
		entries.set(key, fresh);
		return outcome(fresh);
	}

	const limiter: MemoryLimiter = {
		name,
		...(phase !== undefined ? { phase } : {}),
		consume,
		size: () => entries.size,
		clear: () => entries.clear()
	};
	return limiter;
}
