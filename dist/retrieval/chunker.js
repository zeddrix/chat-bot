import { assertKnowledgeDocument, codePointLength, isRecord, takeLastCodePoints } from './util.js';
const DEFAULT_MAX_CHUNK_CHARS = 1200;
const DEFAULT_OVERLAP_CAP = 120;
const MIN_MAX_CHUNK_CHARS = 20;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const WHITESPACE = /\s/;
function resolveOptions(options) {
    if (options !== undefined && !isRecord(options)) {
        throw new TypeError('chunk options must be an object');
    }
    const given = options ?? {};
    const max = given.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
    if (!Number.isSafeInteger(max) || max < MIN_MAX_CHUNK_CHARS) {
        throw new TypeError(`maxChunkChars must be an integer of at least ${MIN_MAX_CHUNK_CHARS}`);
    }
    const overlap = given.overlapChars ?? Math.min(DEFAULT_OVERLAP_CAP, Math.floor(max / 10));
    if (!Number.isSafeInteger(overlap) || overlap < 0 || overlap > Math.floor(max / 2)) {
        throw new TypeError('overlapChars must be an integer from 0 to half of maxChunkChars');
    }
    return { max, overlap };
}
function isBlank(code) {
    return code === 0x20 || code === 0x09;
}
function parseHeading(line) {
    let start = 0;
    while (start < 3 && line.charCodeAt(start) === 0x20)
        start += 1;
    let level = 0;
    while (line.charCodeAt(start + level) === 0x23)
        level += 1;
    if (level < 1 || level > 6)
        return null;
    let from = start + level;
    let to = line.length;
    if (from < to && !isBlank(line.charCodeAt(from)))
        return null;
    while (from < to && isBlank(line.charCodeAt(from)))
        from += 1;
    while (to > from && isBlank(line.charCodeAt(to - 1)))
        to -= 1;
    const raw = line.slice(from, to);
    if (raw.includes('\u2028') || raw.includes('\u2029'))
        return null;
    return { level, text: stripClosingHashes(raw).trim() };
}
function stripClosingHashes(text) {
    let hashes = text.length;
    while (hashes > 0 && text.charCodeAt(hashes - 1) === 0x23)
        hashes -= 1;
    if (hashes === text.length)
        return text;
    if (hashes === 0)
        return '';
    let gap = hashes;
    while (gap > 0 && isBlank(text.charCodeAt(gap - 1)))
        gap -= 1;
    return gap === hashes ? text : text.slice(0, gap);
}
function normalizeContent(content) {
    return content.split('\uFEFF').join('').split('\u0000').join('').replace(/\r\n?/g, '\n');
}
function advance(text, position, count) {
    let index = position;
    let taken = 0;
    while (index < text.length && taken < count) {
        const high = text.charCodeAt(index);
        if (high >= 0xd800 && high <= 0xdbff && index + 1 < text.length) {
            const low = text.charCodeAt(index + 1);
            index += low >= 0xdc00 && low <= 0xdfff ? 2 : 1;
        }
        else {
            index += 1;
        }
        taken += 1;
    }
    return index;
}
function hardSplit(paragraph, budget) {
    const pieces = [];
    let position = 0;
    while (position < paragraph.length) {
        while (position < paragraph.length && WHITESPACE.test(paragraph.charAt(position)))
            position += 1;
        if (position >= paragraph.length)
            break;
        let end = advance(paragraph, position, budget);
        if (end < paragraph.length && !WHITESPACE.test(paragraph.charAt(end))) {
            const window = paragraph.slice(position, end);
            let cut = -1;
            for (let i = window.length - 1; i > 0; i -= 1) {
                if (WHITESPACE.test(window.charAt(i))) {
                    cut = i;
                    break;
                }
            }
            if (cut >= window.length / 2)
                end = position + cut;
        }
        pieces.push(paragraph.slice(position, end).trimEnd());
        position = end;
    }
    return pieces;
}
function packPieces(body, budget) {
    const pieces = [];
    let current = '';
    let currentLength = 0;
    const flush = () => {
        if (current)
            pieces.push(current);
        current = '';
        currentLength = 0;
    };
    for (const raw of body.split(/\n(?:[ \t]*\n)+/)) {
        const paragraph = raw.trim();
        if (!paragraph)
            continue;
        const length = codePointLength(paragraph);
        if (length > budget) {
            flush();
            pieces.push(...hardSplit(paragraph, budget));
        }
        else if (!current) {
            current = paragraph;
            currentLength = length;
        }
        else if (currentLength + 2 + length <= budget) {
            current = `${current}\n\n${paragraph}`;
            currentLength += 2 + length;
        }
        else {
            flush();
            current = paragraph;
            currentLength = length;
        }
    }
    flush();
    return pieces;
}
function overlapPrefix(previous, overlap) {
    if (overlap < 2)
        return '';
    let tail = takeLastCodePoints(previous, overlap - 1);
    if (tail.length < previous.length) {
        const before = previous.charAt(previous.length - tail.length - 1);
        if (!WHITESPACE.test(before) && !WHITESPACE.test(tail.charAt(0))) {
            const boundary = tail.search(WHITESPACE);
            if (boundary >= 0)
                tail = tail.slice(boundary);
        }
    }
    return tail.trim();
}
function splitSection(body, resolved) {
    if (codePointLength(body) <= resolved.max)
        return [body];
    const pieces = packPieces(body, resolved.max - resolved.overlap);
    return pieces.map((piece, index) => {
        if (index === 0)
            return piece;
        const prefix = overlapPrefix(pieces[index - 1] ?? '', resolved.overlap);
        return prefix ? `${prefix}\n${piece}` : piece;
    });
}
export function chunkMarkdown(document, options = {}) {
    const checked = assertKnowledgeDocument(document);
    const resolved = resolveOptions(options);
    const chunks = [];
    const stack = [];
    let lines = [];
    let fenceClose = null;
    const flush = () => {
        const body = lines.join('\n').trim();
        lines = [];
        if (!body)
            return;
        for (const text of splitSection(body, resolved)) {
            chunks.push({
                id: `${checked.id}#${chunks.length}`,
                documentId: checked.id,
                title: checked.title,
                headings: stack.map((entry) => entry.text),
                text,
                ...(checked.url !== undefined ? { url: checked.url } : {})
            });
        }
    };
    for (const line of normalizeContent(checked.content).split('\n')) {
        if (fenceClose) {
            if (fenceClose.test(line))
                fenceClose = null;
            lines.push(line);
            continue;
        }
        const opening = FENCE_OPEN.exec(line);
        if (opening?.[1]) {
            fenceClose = new RegExp(`^ {0,3}${opening[1].charAt(0)}{${opening[1].length},}[ \\t]*$`);
            lines.push(line);
            continue;
        }
        const heading = parseHeading(line);
        if (!heading) {
            lines.push(line);
            continue;
        }
        const { level, text } = heading;
        if (!text)
            continue;
        flush();
        while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= level)
            stack.pop();
        stack.push({ level, text });
    }
    flush();
    return chunks;
}
export function chunkDocuments(documents, options = {}) {
    if (!Array.isArray(documents))
        throw new TypeError('documents must be an array');
    resolveOptions(options);
    const seen = new Set();
    const chunks = [];
    for (const document of documents) {
        const checked = assertKnowledgeDocument(document);
        if (seen.has(checked.id))
            throw new TypeError('document ids must be unique');
        seen.add(checked.id);
        chunks.push(...chunkMarkdown(checked, options));
    }
    return chunks;
}
