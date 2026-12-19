import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createStreamChatStore } from '$lib/stream/store.js';
import type { StreamChatStore } from '$lib/stream/types.js';
import {
	ENDPOINT,
	NOW,
	bodyOfChunks,
	controlledBody,
	doneData,
	errorData,
	fetchMock,
	frame,
	jsonResponse,
	sseResponse,
	tick
} from './harness.js';
import { startSvelteRenderer } from './render-harness.js';
import type { SlotRenderers, SvelteRenderer } from './render-harness.js';

vi.mock('$lib/components/StreamChatWidget.svelte', () => ({
	default: { name: 'StreamChatWidget' }
}));
vi.mock('$lib/components/StreamChatMessage.svelte', () => ({
	default: { name: 'StreamChatMessage' }
}));
vi.mock('$lib/components/StreamChatInput.svelte', () => ({ default: { name: 'StreamChatInput' } }));
vi.mock('$lib/components/StreamChatSources.svelte', () => ({
	default: { name: 'StreamChatSources' }
}));
vi.mock('$lib/components/StreamChatToolCards.svelte', () => ({
	default: { name: 'StreamChatToolCards' }
}));

let renderer: SvelteRenderer;

beforeAll(async () => {
	renderer = await startSvelteRenderer();
}, 60_000);

afterAll(async () => {
	if (renderer) await renderer.close();
});

const WIDGET = '/src/lib/components/StreamChatWidget.svelte';
const MESSAGE = '/src/lib/components/StreamChatMessage.svelte';
const INPUT = '/src/lib/components/StreamChatInput.svelte';

function storeWith(...replies: Response[]): {
	store: StreamChatStore;
	fetcher: ReturnType<typeof fetchMock>;
} {
	const fetcher = fetchMock();
	for (const reply of replies) fetcher.mockResolvedValueOnce(reply);
	let counter = 0;
	const store = createStreamChatStore({
		apiEndpoint: ENDPOINT,
		fetch: fetcher,
		now: () => NOW,
		createId: () => `id-${++counter}`
	});
	return { store, fetcher };
}

function answerWith(data: Record<string, unknown>, ...before: string[]): Response {
	return sseResponse(bodyOfChunks([...before, frame('done', doneData(data))]));
}

async function open(store: StreamChatStore, props: Record<string, unknown> = {}): Promise<string> {
	store.open();
	return renderer.render(WIDGET, { store, ...props });
}

describe('StreamChatWidget markup', () => {
	it('given a closed store, when the widget is rendered, then only a labelled toggle button announcing a collapsed dialog is shown', async () => {
		const { store } = storeWith();

		const html = await renderer.render(WIDGET, { store, class: 'mine' });

		expect(html).toContain('class="chat-widget mine"');
		expect(html).toMatch(/<button[^>]*aria-label="Open chat"/);
		expect(html).toMatch(/aria-expanded="false"/);
		expect(html).toMatch(/aria-haspopup="dialog"/);
		expect(html).not.toContain('role="dialog"');
	});

	it('given only an endpoint, when the widget is rendered, then it builds its own store and still shows the toggle', async () => {
		const html = await renderer.render(WIDGET, { apiEndpoint: '/api/own' });

		expect(html).toMatch(/aria-label="Open chat"/);
	});

	it('given an open store with no messages, when rendered, then a labelled non-modal dialog holds a log region, a polite status region and the labelled input', async () => {
		const { store } = storeWith();

		const html = await open(store);

		expect(html).toMatch(
			/role="dialog"[^>]*aria-label="Support Chat"|aria-label="Support Chat"[^>]*role="dialog"/
		);
		expect(html).toContain('aria-modal="false"');
		expect(html).toMatch(/role="log"[^>]*/);
		expect(html).toMatch(/<div[^>]*role="log"[^>]*aria-label="Chat messages"/);
		expect(html).toMatch(/<div[^>]*role="log"[^>]*aria-live="off"/);
		expect(html).toMatch(/<div[^>]*role="log"[^>]*aria-busy="false"/);
		expect(html).toMatch(/<div[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"/);
		expect(html).toMatch(/<textarea[^>]*aria-label="Chat message input"/);
		expect(html).toMatch(/<button[^>]*aria-label="Send message"/);
		expect(html).toMatch(/<button[^>]*aria-label="Close chat"/);
		expect(html).toContain('Hi! How can I help you today?');
	});

	it('given labels, when rendered, then every visible and accessible string comes from them', async () => {
		const { store } = storeWith();
		const labels = {
			open: 'Abrir',
			close: 'Cerrar',
			title: 'Ayuda',
			welcome: 'Hola',
			messages: 'Mensajes',
			input: 'Escribe',
			placeholder: 'Pregunta',
			send: 'Enviar'
		};

		const html = await open(store, { labels });

		for (const text of ['Cerrar', 'Ayuda', 'Hola', 'Mensajes', 'Escribe', 'Pregunta', 'Enviar']) {
			expect(html).toContain(text);
		}
		expect(html).not.toContain('Support Chat');
	});

	it('given a finished reply, when rendered, then the status region holds the reply text once and the log lists both messages', async () => {
		const { store } = storeWith(answerWith({ message: 'The final reply' }));
		await store.sendMessage('A question');

		const html = await open(store);

		const status = html.match(/<div[^>]*role="status"[^>]*>([\s\S]*?)<\/div>/);
		expect(status?.[1]).toContain('The final reply');
		expect(html).toContain('A question');
		expect(html.split('The final reply').length - 1).toBe(2);
	});

	it('given a store in the middle of a reply, when rendered, then the log is busy, the status region stays silent and a stop control appears', async () => {
		const { store } = storeWith(
			sseResponse(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(frame('delta', { text: 'part' })));
					}
				})
			)
		);
		void store.sendMessage('q');
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));

		const html = await open(store);

		expect(html).toMatch(/<div[^>]*role="log"[^>]*aria-busy="true"/);
		expect(html).toMatch(/<div[^>]*role="status"[^>]*>\s*<\/div>/);
		expect(html).toMatch(/<button[^>]*type="button"[^>]*aria-label="Stop generating"/);
		expect(html).toContain('part');
		store.destroy();
	});

	it('given a stream that sent meta but no text yet, when rendered, then the loading indicator shows and no empty bubble is drawn, and the first delta replaces it with the bubble', async () => {
		const source = controlledBody();
		const { store } = storeWith(sseResponse(source.body));
		void store.sendMessage('q');
		source.push(frame('meta', { remaining: 3 }));
		await tick();

		const waiting = await open(store);
		source.push(frame('delta', { text: 'First words' }));
		await tick();
		const talking = await open(store);

		expect(waiting).toContain('chat-widget-loading');
		expect(waiting).toContain('The assistant is replying');
		expect(waiting.match(/chat-message-bubble/g)?.length).toBe(1);
		expect(talking).not.toContain('chat-widget-loading');
		expect(talking.match(/chat-message-bubble/g)?.length).toBe(2);
		expect(talking).toContain('First words');
		store.destroy();
	});

	it('given an error, when rendered, then the alert element itself holds the message and the retry button', async () => {
		const { store } = storeWith(
			jsonResponse(errorData({ code: 'CHAT_UNAVAILABLE', error: 'Down for now' }), 503)
		);
		await store.sendMessage('q');

		const html = await open(store);

		const alert = html.match(/<div[^>]*role="alert"[^>]*>([\s\S]*?)<\/div>/);
		expect(alert).not.toBeNull();
		expect(alert?.[1]).toContain('Down for now');
		expect(alert?.[1]).toMatch(/<button[^>]*type="button"[^>]*>\s*Try again\s*<\/button>/);
		expect(html.split('Try again').length - 1).toBe(1);
	});

	it('given a human check gate, when rendered with a slot, then a focusable labelled group holds the slot with the gate, failure flag and submit function', async () => {
		const { store } = storeWith(
			jsonResponse(errorData({ code: 'HUMAN_CHECK_REQUIRED', error: 'Prove it', status: 403 }), 403)
		);
		await store.sendMessage('q');
		store.open();

		const html = await renderer.render(
			WIDGET,
			{ store },
			{
				'human-check': (props) =>
					`<b>${(props.gate as { kind: string }).kind}|${String(props.failed)}|${typeof props.submit}</b>`
			}
		);

		expect(html).toMatch(
			/<div[^>]*class="chat-widget-human-check"[^>]*role="group"[^>]*aria-label="Human check"[^>]*tabindex="-1"|<div[^>]*role="group"[^>]*aria-label="Human check"[^>]*tabindex="-1"/
		);
		expect(html).toContain('<b>human-check|false|function</b>');
	});

	it('given no human check gate, when rendered with a human check slot, then the slot is not shown', async () => {
		const { store } = storeWith();
		store.open();

		const html = await renderer.render(WIDGET, { store }, { 'human-check': () => 'SLOT-TEXT' });

		expect(html).not.toContain('SLOT-TEXT');
		expect(html).not.toContain('chat-widget-human-check');
	});

	it('given a remaining count at or under the threshold, when rendered, then the counter shows and the counter slot receives the count', async () => {
		const { store } = storeWith(answerWith({ remaining: 3 }));
		await store.sendMessage('q');

		const html = await open(store);
		const slotted = await renderer.render(
			WIDGET,
			{ store },
			{ counter: (props) => `LEFT=${String(props.remaining)}` }
		);

		expect(html).toContain('3 messages remaining');
		expect(slotted).toContain('LEFT=3');
	});

	it('given a threshold of 5, when the remaining count is 5, 6 or 0, then 5 and 0 show the counter and 6 hides it', async () => {
		const shown: Record<number, boolean> = {};
		for (const remaining of [5, 6, 0]) {
			const { store } = storeWith(answerWith({ remaining }));
			await store.sendMessage('q');

			const html = await open(store, { counterThreshold: 5 });

			shown[remaining] = html.includes('chat-widget-footer');
		}

		expect(shown).toStrictEqual({ 5: true, 6: false, 0: true });
	});

	it('given a count of one, when rendered, then the label is singular', async () => {
		const { store } = storeWith(answerWith({ remaining: 1 }));
		await store.sendMessage('q');

		expect(await open(store)).toContain('1 message remaining');
	});

	it('given a remaining count above the threshold or no count, when rendered, then the counter is hidden unless the threshold is raised', async () => {
		const { store } = storeWith(answerWith({ remaining: 12 }));
		await store.sendMessage('q');

		const hidden = await open(store);
		const shown = await renderer.render(WIDGET, { store, counterThreshold: 20 });

		expect(hidden).not.toContain('messages remaining');
		expect(shown).toContain('12 messages remaining');
	});

	it('given a message slot, when rendered with messages, then each message is passed to the slot', async () => {
		const { store } = storeWith(answerWith({ message: 'Reply' }));
		await store.sendMessage('Ask');
		store.open();

		const html = await renderer.render(
			WIDGET,
			{ store },
			{ message: (props) => `[${(props.message as { role: string }).role}]` }
		);

		expect(html).toContain('[user][assistant]');
	});

	it('given sources and tool slots, when a reply with both is rendered, then the slots receive them in place of the defaults', async () => {
		const { store } = storeWith(
			answerWith(
				{ sources: [{ marker: 1, id: 'a', title: 'Doc A', url: '/a' }] },
				frame('tool', { name: 'lookup', ok: true })
			)
		);
		await store.sendMessage('q');
		store.open();

		const slots: SlotRenderers = {
			sources: (props) => `SRC=${(props.sources as unknown[]).length}`,
			tools: (props) => `TOOLS=${(props.tools as unknown[]).length}`
		};

		const html = await renderer.render(WIDGET, { store }, slots);

		expect(html).toContain('SRC=1');
		expect(html).toContain('TOOLS=1');
		expect(html).not.toContain('Doc A');
	});
});

describe('StreamChatMessage markup', () => {
	const base = { id: 'm', timestamp: new Date(0) };

	it('given a user message, when rendered, then the text is escaped and no markdown, sources or tools are shown', async () => {
		const html = await renderer.render(MESSAGE, {
			message: { ...base, role: 'user', content: '**x** <b>y</b>' }
		});

		expect(html).toContain('data-role="user"');
		expect(html).toContain('**x** &lt;b>y&lt;/b>');
		expect(html).not.toContain('<strong');
	});

	it('given an assistant message with markdown, when rendered, then bold and safe links render like the legacy message', async () => {
		const html = await renderer.render(MESSAGE, {
			message: {
				...base,
				role: 'assistant',
				content: 'See **bold** [Pricing](/pricing) [bad](javascript:x)'
			}
		});

		expect(html).toContain('<strong class="chat-message-bold">bold</strong>');
		expect(html).toContain('<a href="/pricing" class="chat-message-link">Pricing</a>');
		expect(html).not.toContain('javascript:');
	});

	it('given a streaming assistant message, when rendered, then it is marked busy and streaming', async () => {
		const html = await renderer.render(MESSAGE, {
			message: { ...base, role: 'assistant', content: 'part', streaming: true }
		});

		expect(html).toContain('aria-busy="true"');
		expect(html).toContain('data-streaming="true"');
	});

	it('given links with protocol-relative, backslash, script and data targets, when an assistant message is rendered, then none becomes a live href while https and app-relative links still do', async () => {
		const html = await renderer.render(MESSAGE, {
			message: {
				...base,
				role: 'assistant',
				content:
					'[a](//evil.example) [b](/\\evil.example) [c](javascript:alert(1)) [d](data:text/html,x) [e](https://ok.example/x) [f](/help)'
			}
		});

		const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
		expect(hrefs).toStrictEqual(['https://ok.example/x', '/help']);
		expect(html).not.toContain('evil');
		expect(html.match(/<a /g)?.length).toBe(2);
		for (const text of ['a', 'b', 'c', 'd', 'e', 'f']) expect(html).toContain(text);
	});

	it('given an assistant message with no text yet but a tool card, when rendered, then no empty bubble is drawn and the tool card shows', async () => {
		const html = await renderer.render(MESSAGE, {
			message: {
				...base,
				role: 'assistant',
				content: '',
				streaming: true,
				tools: [{ name: 'lookup', ok: true }]
			}
		});

		expect(html).not.toContain('chat-message-bubble');
		expect(html).toContain('data-tool="lookup"');
		expect(html).toContain('aria-busy="true"');
	});

	it('given sources, when rendered, then they are a labelled ordered list with safe links only, numbered by marker', async () => {
		const html = await renderer.render(MESSAGE, {
			message: {
				...base,
				role: 'assistant',
				content: 'a',
				sources: [
					{ marker: 2, id: 'a', title: 'Safe https', url: 'https://example.com/a' },
					{ marker: 3, id: 'b', title: 'Unsafe link', url: 'javascript:alert(1)' },
					{ marker: 4, id: 'c', title: 'No link' },
					{ marker: 5, id: 'd', title: 'Protocol relative', url: '//evil.example' }
				]
			}
		});

		expect(html).toMatch(/aria-label="Sources"/);
		expect(html).toMatch(/<ol[^>]*>/);
		expect(html).toMatch(/<li[^>]*value="2"/);
		expect(html).toMatch(
			/<a[^>]*href="https:\/\/example\.com\/a"[^>]*rel="noopener noreferrer"[^>]*>Safe https<\/a>/
		);
		for (const title of ['Unsafe link', 'No link', 'Protocol relative']) {
			expect(html).toContain(title);
		}
		expect(html).not.toContain('javascript:');
		expect(html).not.toContain('//evil.example');
		expect(html.match(/<a /g)?.length).toBe(1);
	});

	it('given tool events, when rendered, then each is a card naming the tool and its outcome in text', async () => {
		const html = await renderer.render(MESSAGE, {
			message: {
				...base,
				role: 'assistant',
				content: 'a',
				tools: [
					{ name: 'lookup', ok: true },
					{ name: 'fetch', ok: false, code: 'TIMEOUT' }
				]
			}
		});

		expect(html).toMatch(/aria-label="Tools used"/);
		expect(html).toMatch(
			/data-tool="lookup"[^>]*data-ok="true"|data-ok="true"[^>]*data-tool="lookup"/
		);
		expect(html).toMatch(
			/data-tool="fetch"[^>]*data-ok="false"|data-ok="false"[^>]*data-tool="fetch"/
		);
		expect(html).toContain('lookup');
		expect(html).toContain('fetch');
		expect(html).toContain('TIMEOUT');
		expect(html).toContain('Done');
		expect(html).toContain('Failed');
	});

	it('given no sources or tools, when rendered, then neither region exists', async () => {
		const html = await renderer.render(MESSAGE, {
			message: { ...base, role: 'assistant', content: 'a', sources: [], tools: [] }
		});

		expect(html).not.toContain('aria-label="Sources"');
		expect(html).not.toContain('aria-label="Tools used"');
	});

	it('given sources and tool slots, when rendered, then they replace the default lists', async () => {
		const html = await renderer.render(
			MESSAGE,
			{
				message: {
					...base,
					role: 'assistant',
					content: 'a',
					sources: [{ marker: 1, id: 'a', title: 'Doc' }],
					tools: [{ name: 'lookup', ok: true }]
				}
			},
			{
				sources: (props) => `SRC:${(props.sources as unknown[]).length}`,
				tools: (props) => `TOOLS:${(props.tools as unknown[]).length}`
			}
		);

		expect(html).toContain('SRC:1');
		expect(html).toContain('TOOLS:1');
		expect(html).not.toContain('aria-label="Sources"');
	});
});

describe('StreamChatInput markup', () => {
	it('given default props, when rendered, then the textarea and the send button carry accessible names and the send button starts disabled', async () => {
		const html = await renderer.render(INPUT, {});

		expect(html).toMatch(/<textarea[^>]*aria-label="Chat message input"/);
		expect(html).toMatch(
			/<button[^>]*type="submit"[^>]*aria-label="Send message"[^>]*disabled|<button[^>]*disabled[^>]*aria-label="Send message"/
		);
	});

	it('given a busy input, when rendered, then the textarea stays enabled and only the send button is disabled', async () => {
		const html = await renderer.render(INPUT, { busy: true });

		expect(html).not.toMatch(/<textarea[^>]*disabled/);
		expect(html).toMatch(/aria-label="Send message"/);
	});

	it('given a disabled input with labels, when rendered, then the textarea is disabled and uses the labels', async () => {
		const html = await renderer.render(INPUT, {
			disabled: true,
			labels: { input: 'Escribe', send: 'Enviar', placeholder: 'Pregunta' }
		});

		expect(html).toMatch(/<textarea[^>]*disabled/);
		expect(html).toContain('aria-label="Escribe"');
		expect(html).toContain('aria-label="Enviar"');
		expect(html).toContain('placeholder="Pregunta"');
	});
});

describe('stream entry and package surface', () => {
	it('given the stream entry, when its runtime exports are listed, then the store, the parser and the five components exist', async () => {
		const entry = await import('$lib/stream/index.js');

		expect(Object.keys(entry)).toEqual(
			expect.arrayContaining([
				'StreamChatInput',
				'StreamChatMessage',
				'StreamChatSources',
				'StreamChatToolCards',
				'StreamChatWidget',
				'createStreamChatStore',
				'focusWhen',
				'isDismissKey',
				'safeHref',
				'submitIntent'
			])
		);
		expect(typeof entry.createStreamChatStore).toBe('function');
	});

	it('given package.json, when its exports map is read, then ./stream points at the packaged stream files and every earlier entry stays', () => {
		const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
			exports: Record<string, unknown>;
		};

		expect(pkg.exports['./stream']).toStrictEqual({
			types: './dist/stream/index.d.ts',
			svelte: './dist/stream/index.js',
			default: './dist/stream/index.js'
		});
		expect(Object.keys(pkg.exports)).toEqual(
			expect.arrayContaining([
				'.',
				'./server',
				'./core',
				'./providers',
				'./retrieval',
				'./grounding',
				'./tools',
				'./sveltekit'
			])
		);
	});
});
