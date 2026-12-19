import type { RetrievedDocument } from '../core/types.js';
import type { ResolvedGroundingOptions } from './options.js';
import type { GroundedDocument } from './types.js';
import {
	cleanText,
	escapeMarkup,
	cleanUrl,
	codePointLength,
	isRecord,
	oneLine,
	takeCodePoints
} from './util.js';

const ELLIPSIS = '…';
const ID_MAX_CHARS = 200;
const TITLE_MAX_CHARS = 200;
const URL_MAX_CHARS = 500;

function truncate(text: string, limit: number): string {
	if (codePointLength(text) <= limit) return text;
	if (limit <= 1) return ELLIPSIS;
	return `${takeCodePoints(text, limit - 1).trimEnd()}${ELLIPSIS}`;
}

export function selectWith(
	documents: ReadonlyArray<RetrievedDocument>,
	o: ResolvedGroundingOptions
): GroundedDocument[] {
	const picked: GroundedDocument[] = [];
	if (!Array.isArray(documents)) return picked;
	let used = 0;
	for (const doc of documents) {
		if (picked.length >= o.maxDocuments) break;
		if (!isRecord(doc) || typeof doc.content !== 'string') continue;
		let text = truncate(cleanText(doc.content).trim(), o.maxDocumentChars);
		if (!text) continue;
		let length = codePointLength(text);
		const room = o.maxContextChars - used;
		if (length > room) {
			if (picked.length > 0) break;
			text = truncate(text, room);
			length = codePointLength(text);
		}
		const marker = picked.length + 1;
		const id =
			(typeof doc.id === 'string' ? oneLine(doc.id, ID_MAX_CHARS) : '') || `document-${marker}`;
		const title = typeof doc.title === 'string' ? oneLine(doc.title, TITLE_MAX_CHARS) : '';
		const url = typeof doc.url === 'string' ? cleanUrl(doc.url, URL_MAX_CHARS) : undefined;
		const score =
			typeof doc.score === 'number' && Number.isFinite(doc.score) ? doc.score : undefined;
		picked.push({
			marker,
			text,
			...(title ? { title } : {}),
			source: {
				marker,
				id,
				title: title || id,
				...(url !== undefined ? { url } : {}),
				...(score !== undefined ? { score } : {})
			}
		});
		used += length;
	}
	return picked;
}

function renderDocuments(selected: ReadonlyArray<GroundedDocument>): string {
	if (selected.length === 0) return '<documents>\n</documents>';
	const blocks = selected.map((doc) => {
		const attributes = [`number="${doc.marker}"`];
		if (doc.title !== undefined) attributes.push(`title="${escapeMarkup(doc.title)}"`);
		if (doc.source.url !== undefined) attributes.push(`url="${escapeMarkup(doc.source.url)}"`);
		return `<document ${attributes.join(' ')}>\n${escapeMarkup(doc.text)}\n</document>`;
	});
	return `<documents>\n${blocks.join('\n')}\n</documents>`;
}

export function renderUserContent(
	selected: ReadonlyArray<GroundedDocument>,
	userMessage: string
): string {
	const question = escapeMarkup(cleanText(userMessage).trim());
	return `${renderDocuments(selected)}\n\n<question>\n${question}\n</question>`;
}
