const LINE_BREAKS = /\r\n?|[\u2028\u2029\u0085]/g;
const ESCAPES: Record<string, string> = {
	'&': '&amp;',
	'<': '&lt;',
	'>': '&gt;',
	'"': '&quot;'
};

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function codePointLength(text: string): number {
	return Array.from(text).length;
}

export function takeCodePoints(text: string, count: number): string {
	if (count <= 0) return '';
	if (text.length <= count) return text;
	let taken = 0;
	let end = 0;
	for (const point of text) {
		if (taken >= count) break;
		taken += 1;
		end += point.length;
	}
	return text.slice(0, end);
}

function isDroppedCodePoint(code: number): boolean {
	if (code <= 0x1f) return code !== 0x09 && code !== 0x0a;
	if (code >= 0x7f && code <= 0x9f) return true;
	if (code === 0x200e || code === 0x200f || code === 0xfeff) return true;
	return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

export function cleanText(text: string): string {
	const input = text.replace(LINE_BREAKS, '\n');
	let out = '';
	let start = 0;
	for (let index = 0; index < input.length; index += 1) {
		const code = input.charCodeAt(index);
		let replacement = '';
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = input.charCodeAt(index + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				index += 1;
				continue;
			}
			replacement = '\uFFFD';
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			replacement = '\uFFFD';
		} else if (!isDroppedCodePoint(code)) {
			continue;
		}
		out += input.slice(start, index) + replacement;
		start = index + 1;
	}
	return start === 0 ? input : out + input.slice(start);
}

export function oneLine(text: string, maxChars: number): string {
	return takeCodePoints(cleanText(text).replace(/\s+/gu, ' ').trim(), maxChars).trimEnd();
}

export function escapeMarkup(text: string): string {
	return text.replace(/[&<>"]/g, (char) => ESCAPES[char] ?? char);
}

export function cleanUrl(value: string, maxChars: number): string | undefined {
	const url = cleanText(value).trim();
	if (!url || /[\s"<>`\\]/u.test(url) || codePointLength(url) > maxChars) return undefined;
	if (/^\/(?![/\\])/u.test(url)) return url;
	if (!/^https?:\/\//iu.test(url)) return undefined;
	try {
		new URL(url);
	} catch {
		return undefined;
	}
	return url;
}
