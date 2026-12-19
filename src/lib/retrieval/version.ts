import type { Chunk } from './types.js';
import { canonicalJson, sha256Hex } from './util.js';

const CORPUS_VERSION_FORMAT = 1;

function normalizeString(value: unknown): string {
	if (typeof value !== 'string') throw new TypeError('chunk fields must be strings');
	return value.normalize('NFC').replace(/\r\n?/g, '\n');
}

function normalizeChunk(chunk: unknown): Record<string, unknown> {
	if (typeof chunk !== 'object' || chunk === null) throw new TypeError('chunks must be objects');
	const source = chunk as Record<string, unknown>;
	if (!Array.isArray(source.headings)) throw new TypeError('chunk headings must be an array');
	return {
		id: normalizeString(source.id),
		documentId: normalizeString(source.documentId),
		title: normalizeString(source.title),
		headings: source.headings.map(normalizeString),
		text: normalizeString(source.text),
		...(source.url !== undefined ? { url: normalizeString(source.url) } : {})
	};
}

export async function computeCorpusVersion(
	chunks: ReadonlyArray<Chunk>,
	config?: unknown
): Promise<string> {
	if (!Array.isArray(chunks)) throw new TypeError('chunks must be an array');
	return sha256Hex(
		canonicalJson({
			v: CORPUS_VERSION_FORMAT,
			chunks: chunks.map(normalizeChunk),
			config: config === undefined ? null : config
		})
	);
}
