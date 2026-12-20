import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatMessage from '$lib/components/ChatMessage.svelte';
import StreamChatMessage from '$lib/components/StreamChatMessage.svelte';
import type { ContentSegment } from '$lib/utils/markdown.js';
import { mount, query } from './dom-harness.js';
import type { Mounted } from './dom-harness.js';

const parseCalls = vi.hoisted(() => [] as number[]);

vi.mock('$lib/utils/markdown.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/utils/markdown.js')>();
	return {
		...actual,
		parseMarkdown: (text: string): ContentSegment[] => {
			parseCalls.push(text.length);
			return text.length > 20_000 ? [{ type: 'text', text }] : actual.parseMarkdown(text);
		}
	};
});

const LINK = '[Pricing](/pricing)';
const BOLD = '**late**';

const COMPONENTS = [
	['ChatMessage', ChatMessage],
	['StreamChatMessage', StreamChatMessage]
] as const;

const mounted: Array<Mounted<{ $destroy(): void }>> = [];

function render(
	component: (typeof COMPONENTS)[number][1],
	content: string
): { root: HTMLElement; paragraph: HTMLElement } {
	const entry = mount(component, {
		message: { id: 'm1', role: 'assistant', content, timestamp: new Date(0) }
	});
	mounted.push(entry);
	return {
		root: entry.target,
		paragraph: query<HTMLElement>(entry.target, '.chat-message-content')
	};
}

function filler(length: number): string {
	return 'x'.repeat(length);
}

beforeEach(() => {
	parseCalls.length = 0;
});

afterEach(() => {
	for (const entry of mounted.splice(0)) entry.destroy();
	document.body.innerHTML = '';
});

describe.each(COMPONENTS)('%s on long model output', (_name, component) => {
	it('given a 64000 character flood of open brackets, when it is rendered, then no parse call is longer than 8000 characters and the whole flood is visible as plain text', () => {
		const flood = '['.repeat(64_000);

		const { paragraph } = render(component, flood);

		expect(parseCalls.length).toBeGreaterThan(0);
		expect(Math.max(...parseCalls)).toBeLessThanOrEqual(8000);
		expect(paragraph.textContent).toBe(flood);
		expect(paragraph.querySelector('a, strong')).toBeNull();
	});

	it('given a normal answer under the cap, when it is rendered, then the whole text is parsed and links and bold are elements', () => {
		const content = 'See **bold** [Pricing](/pricing) [Ext](https://x.example/a?b=1&c=2) end';

		const { paragraph } = render(component, content);

		expect(parseCalls.length).toBeGreaterThan(0);
		expect(new Set(parseCalls)).toStrictEqual(new Set([content.length]));
		expect(paragraph.textContent).toBe('See bold Pricing Ext end');
		expect(query<HTMLElement>(paragraph, 'strong').textContent).toBe('bold');
		expect([...paragraph.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toStrictEqual([
			'/pricing',
			'https://x.example/a?b=1&c=2'
		]);
	});

	it('given a link that ends exactly at the 8000th character, when it is rendered, then it is a link', () => {
		const content = filler(8000 - LINK.length) + LINK;

		const { paragraph } = render(component, content);

		expect(content).toHaveLength(8000);
		expect(query<HTMLAnchorElement>(paragraph, 'a').getAttribute('href')).toBe('/pricing');
		expect(paragraph.textContent).toBe(filler(8000 - LINK.length) + 'Pricing');
	});

	it('given a link that ends one character past the cap, when it is rendered, then it stays plain text and every character is visible', () => {
		const content = filler(8001 - LINK.length) + LINK;

		const { paragraph } = render(component, content);

		expect(content).toHaveLength(8001);
		expect(paragraph.querySelector('a')).toBeNull();
		expect(paragraph.textContent).toBe(content);
	});

	it('given bold text that ends exactly at the cap, when it is rendered, then it is bold', () => {
		const content = filler(8000 - BOLD.length) + BOLD;

		const { paragraph } = render(component, content);

		expect(content).toHaveLength(8000);
		expect(query<HTMLElement>(paragraph, 'strong').textContent).toBe('late');
	});

	it('given bold text that ends one character past the cap, when it is rendered, then it stays plain text', () => {
		const content = filler(8001 - BOLD.length) + BOLD;

		const { paragraph } = render(component, content);

		expect(content).toHaveLength(8001);
		expect(paragraph.querySelector('strong')).toBeNull();
		expect(paragraph.textContent).toBe(content);
	});

	it('given a link and bold text after the cap, when it is rendered, then they stay visible as the raw characters and are not elements', () => {
		const content = filler(8000) + ' ' + LINK + ' ' + BOLD;

		const { paragraph } = render(component, content);

		expect(paragraph.querySelector('a, strong')).toBeNull();
		expect(paragraph.textContent).toBe(content);
	});
});

describe.each(COMPONENTS)('%s with unsafe link targets', (_name, component) => {
	it.each([
		['a protocol-relative host', '//evil.com'],
		['a protocol-relative host with a path', '///evil.com/x'],
		['a backslash after the slash', '/\\evil.com'],
		['a tab that a browser would remove', '/\t/evil.com'],
		['a space in an https link', 'https://evil.example/a b'],
		['a javascript scheme', 'javascript:x'],
		['a data scheme', 'data:text/html,x']
	])(
		'given %s, when it is rendered, then there is no link with an href and the text stays visible',
		(_case, url) => {
			const { root, paragraph } = render(component, `go [click](${url}) now`);

			expect(root.querySelectorAll('a')).toHaveLength(0);
			expect(root.querySelectorAll('[href]')).toHaveLength(0);
			expect(paragraph.textContent).toBe('go click now');
		}
	);

	it('given an https link and a site path, when it is rendered, then both are links with exactly those hrefs', () => {
		const { paragraph } = render(component, '[A](/a?x=1) [B](https://b.example/c)');

		expect([...paragraph.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toStrictEqual([
			'/a?x=1',
			'https://b.example/c'
		]);
	});
});
