import type { RetrievedDocument } from '../core/types.js';
import { fitHitsToBudget } from './budget.js';
import type { RetrievalHit, RetrieveHook, RetrieveHookOptions, Retriever } from './types.js';
import { isRecord, throwIfAborted } from './util.js';

function titleOf(hit: RetrievalHit): string {
	return [hit.title, ...hit.headings].filter((part) => part.length > 0).join(' > ');
}

export function hitsToDocuments(hits: ReadonlyArray<RetrievalHit>): RetrievedDocument[] {
	return hits.map((hit) => {
		const title = titleOf(hit);
		return {
			id: hit.id,
			content: hit.text,
			...(title ? { title } : {}),
			...(hit.url !== undefined ? { url: hit.url } : {}),
			score: hit.score
		};
	});
}

function checkHits(value: unknown): RetrievalHit[] {
	if (
		!Array.isArray(value) ||
		!value.every(
			(hit: unknown) =>
				isRecord(hit) &&
				typeof hit.id === 'string' &&
				typeof hit.text === 'string' &&
				typeof hit.title === 'string' &&
				typeof hit.score === 'number' &&
				Array.isArray(hit.headings) &&
				hit.headings.every((heading: unknown) => typeof heading === 'string') &&
				(hit.url === undefined || typeof hit.url === 'string')
		)
	) {
		throw new TypeError('the retriever returned malformed hits');
	}
	return value as RetrievalHit[];
}

export function createRetrieveHook(
	retriever: Retriever,
	options: RetrieveHookOptions = {}
): RetrieveHook {
	if (!isRecord(retriever) || typeof retriever.retrieve !== 'function') {
		throw new TypeError('createRetrieveHook needs a retriever');
	}
	const { limit, minScore, budget } = options;
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
		throw new TypeError('limit must be a positive integer');
	}
	if (minScore !== undefined && (typeof minScore !== 'number' || !Number.isFinite(minScore))) {
		throw new TypeError('minScore must be a finite number');
	}
	fitHitsToBudget([], budget);

	return async ({ query, history, ctx, signal }) => {
		throwIfAborted(signal);
		const text = options.query ? options.query({ query, history, ctx }) : query;
		if (typeof text !== 'string') throw new TypeError('the query hook must return a string');
		if (!text.trim()) return [];
		const hits = checkHits(
			await retriever.retrieve(text, {
				...(limit !== undefined ? { limit } : {}),
				...(signal ? { signal } : {})
			})
		);
		throwIfAborted(signal);
		const eligible = minScore === undefined ? hits : hits.filter((hit) => hit.score >= minScore);
		return hitsToDocuments(fitHitsToBudget(eligible, budget).hits);
	};
}
