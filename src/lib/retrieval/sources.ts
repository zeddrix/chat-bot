import { createBm25Retriever } from './bm25.js';
import { chunkDocuments } from './chunker.js';
import type {
	Bm25Retriever,
	Chunk,
	KnowledgeDocument,
	KnowledgeRetrieverOptions,
	KnowledgeSource,
	LoadKnowledgeOptions,
	MarkdownFilesSourceOptions,
	MarkdownSourceOptions
} from './types.js';
import { assertKnowledgeDocument, isRecord, throwIfAborted } from './util.js';

const MARKDOWN_EXTENSION = /\.(?:md|markdown|mdx)$/i;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const FIRST_HEADING = /^ {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const FRONT_MATTER_LINE = /^([A-Za-z_][\w-]*):[ \t]*(.*?)[ \t]*$/;

interface ParsedMarkdown {
	content: string;
	title?: string;
	url?: string;
}

function unquote(value: string): string {
	const first = value.charAt(0);
	if (value.length >= 2 && (first === '"' || first === "'") && value.endsWith(first)) {
		return value.slice(1, -1);
	}
	return value;
}

function firstHeading(content: string): string | undefined {
	let fence: RegExp | null = null;
	for (const line of content.split('\n')) {
		if (fence) {
			if (fence.test(line)) fence = null;
			continue;
		}
		const opening = FENCE.exec(line);
		if (opening?.[1]) {
			fence = new RegExp(`^ {0,3}${opening[1].charAt(0)}{${opening[1].length},}[ \\t]*$`);
			continue;
		}
		const heading = FIRST_HEADING.exec(line);
		if (heading?.[1]) return heading[1].trim();
	}
	return undefined;
}

function parseMarkdown(markdown: string): ParsedMarkdown {
	const unmarked = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown;
	const text = unmarked.replace(/\r\n?/g, '\n');
	let content = text;
	const meta = new Map<string, string>();
	if (text.startsWith('---\n')) {
		const lines = text.split('\n');
		const closing = lines.findIndex((line, index) => index > 0 && line === '---');
		if (closing > 0) {
			for (const line of lines.slice(1, closing)) {
				const match = FRONT_MATTER_LINE.exec(line);
				if (match?.[1] && match[2] !== undefined) meta.set(match[1], unquote(match[2]));
			}
			content = lines.slice(closing + 1).join('\n');
		}
	}
	const title = meta.get('title') || firstHeading(content);
	const url = meta.get('url');
	return {
		content,
		...(title ? { title } : {}),
		...(url ? { url } : {})
	};
}

function copyDocument(document: KnowledgeDocument): KnowledgeDocument {
	return {
		id: document.id,
		title: document.title,
		content: document.content,
		...(document.url !== undefined ? { url: document.url } : {})
	};
}

export function memorySource(documents: ReadonlyArray<KnowledgeDocument>): KnowledgeSource {
	if (!Array.isArray(documents)) throw new TypeError('documents must be an array');
	const seen = new Set<string>();
	const snapshot = documents.map((document) => {
		const checked = assertKnowledgeDocument(document);
		if (seen.has(checked.id)) throw new TypeError('document ids must be unique');
		seen.add(checked.id);
		return copyDocument(checked);
	});
	return {
		name: 'memory',
		async load(signal) {
			throwIfAborted(signal);
			return snapshot.map(copyDocument);
		}
	};
}

function markdownDocument(
	id: string,
	markdown: string,
	options: MarkdownSourceOptions,
	fallbackUrl?: string
): KnowledgeDocument {
	const parsed = parseMarkdown(markdown);
	const url = options.url ?? parsed.url ?? fallbackUrl;
	return {
		id,
		title: options.title ?? parsed.title ?? id,
		content: parsed.content,
		...(url !== undefined ? { url } : {})
	};
}

export function markdownSource(
	id: string,
	markdown: string,
	options: MarkdownSourceOptions = {}
): KnowledgeSource {
	if (typeof id !== 'string' || !id) throw new TypeError('a markdown source needs an id');
	if (typeof markdown !== 'string') throw new TypeError('markdown must be a string');
	const document = markdownDocument(id, markdown, options);
	return {
		name: 'markdown',
		async load(signal) {
			throwIfAborted(signal);
			return [copyDocument(document)];
		}
	};
}

function normalizePath(path: string): string {
	return path
		.replace(/\\/g, '/')
		.replace(/^(?:\.\/)+/, '')
		.replace(/^\/+/, '');
}

export function markdownFilesSource(
	files: Readonly<Record<string, string>> | ReadonlyMap<string, string>,
	options: MarkdownFilesSourceOptions = {}
): KnowledgeSource {
	let entries: Array<[string, unknown]>;
	if (files instanceof Map) entries = [...files.entries()];
	else if (isRecord(files)) entries = Object.entries(files);
	else throw new TypeError('files must be an object or a Map of path to markdown');
	const seen = new Set<string>();
	const documents = entries.map(([rawPath, markdown]) => {
		if (typeof rawPath !== 'string' || typeof markdown !== 'string') {
			throw new TypeError('every file needs a string path and string markdown');
		}
		const path = normalizePath(rawPath);
		const id = path.replace(MARKDOWN_EXTENSION, '');
		if (!id) throw new TypeError('every file needs a non-empty path');
		if (seen.has(id)) throw new TypeError('file paths must map to unique document ids');
		seen.add(id);
		const url = options.urlFor?.(path);
		return markdownDocument(id, markdown, {}, url);
	});
	documents.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return {
		name: 'markdown-files',
		async load(signal) {
			throwIfAborted(signal);
			return documents.map(copyDocument);
		}
	};
}

export async function loadKnowledgeChunks(
	source: KnowledgeSource,
	options: LoadKnowledgeOptions = {}
): Promise<Chunk[]> {
	if (!isRecord(source) || typeof source.load !== 'function') {
		throw new TypeError('a knowledge source needs a load function');
	}
	throwIfAborted(options.signal);
	const documents = await source.load(options.signal);
	throwIfAborted(options.signal);
	return chunkDocuments(documents, options.chunk);
}

export async function createKnowledgeRetriever(
	source: KnowledgeSource,
	options: KnowledgeRetrieverOptions = {}
): Promise<Bm25Retriever> {
	const chunks = await loadKnowledgeChunks(source, {
		...(options.chunk ? { chunk: options.chunk } : {}),
		...(options.signal ? { signal: options.signal } : {})
	});
	return createBm25Retriever(chunks, options.bm25);
}
