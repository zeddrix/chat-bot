import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startSvelteRenderer } from './render-harness.js';
import type { SvelteRenderer } from './render-harness.js';

let renderer: SvelteRenderer;

beforeAll(async () => {
	renderer = await startSvelteRenderer();
}, 60_000);

afterAll(async () => {
	if (renderer) await renderer.close();
});

const LEGACY = '/src/lib/components/ChatMessage.svelte';
const STREAM = '/src/lib/components/StreamChatMessage.svelte';

const OPEN =
	' <div class="chat-message " data-role="assistant"><div class="chat-message-bubble" data-user="false"><p class="chat-message-content">';
const CLOSE = '</p></div></div>';

function message(content: string) {
	return { id: 'm1', role: 'assistant', content, timestamp: new Date(0) };
}

function paragraphOf(html: string): string {
	const found = /<p class="chat-message-content">([\s\S]*?)<\/p>/.exec(html);
	if (!found) throw new Error('no content paragraph');
	return found[1] ?? '';
}

describe('legacy ChatMessage links that were already safe', () => {
	it.each([
		[
			'a site path with a query, an encoded ampersand and a fragment',
			'Go to [Pricing](/pricing?plan=pro&seat=2#top) now',
			'Go to <a href="/pricing?plan=pro&amp;seat=2#top" class="chat-message-link">Pricing</a> now'
		],
		[
			'bold text next to an https link with a query',
			'**Docs**: [Guide](https://docs.example.com/a/b?q=1&r=2)',
			'<strong class="chat-message-bold">Docs</strong>: <a href="https://docs.example.com/a/b?q=1&amp;r=2" class="chat-message-link">Guide</a>'
		],
		['the site root', 'Back [Home](/)', 'Back <a href="/" class="chat-message-link">Home</a>'],
		[
			'two links in a row',
			'[A](/a)[B](https://b.example)',
			'<a href="/a" class="chat-message-link">A</a><a href="https://b.example" class="chat-message-link">B</a>'
		]
	])(
		'given %s, when ChatMessage is rendered, then the markup is exactly what it always was',
		async (_name, content, expected) => {
			const html = await renderer.render(LEGACY, { message: message(content) });

			expect(html).toBe(OPEN + expected + CLOSE);
		}
	);
});

describe('legacy ChatMessage links that are not safe', () => {
	it.each([
		['a protocol-relative host', '//evil.com'],
		['a protocol-relative host with a path', '///evil.com/x'],
		['a backslash after the slash', '/\\evil.com'],
		['two backslashes', '/\\\\evil.com'],
		['a tab that a browser would remove', '/\t/evil.com'],
		['a newline that a browser would remove', '/\n/evil.com'],
		['a space in a site path', '/a b'],
		['a space in an https link', 'https://evil.example/a b'],
		['a javascript scheme', 'javascript:x'],
		['a data scheme', 'data:text/html,x']
	])(
		'given %s, when ChatMessage is rendered, then no link is rendered and the link text stays visible',
		async (_name, url) => {
			const html = await renderer.render(LEGACY, {
				message: message(`go [click](${url}) now`)
			});

			expect(html).toBe(OPEN + 'go click now' + CLOSE);
			expect(html).not.toContain('href=');
			expect(html).not.toContain('<a');
		}
	);

	it.each([
		'//evil.com',
		'/\\evil.com',
		'/\t/evil.com',
		'/a b',
		'/ok',
		'https://ok.example/a?b=1',
		'javascript:x'
	])(
		'given the link target %j, when ChatMessage and StreamChatMessage render it, then the content paragraphs are identical',
		async (url) => {
			const props = { message: message(`go [click](${url}) and **bold** now`) };

			const legacy = await renderer.render(LEGACY, props);
			const stream = await renderer.render(STREAM, props);

			expect(paragraphOf(legacy)).toBe(paragraphOf(stream));
		}
	);
});
