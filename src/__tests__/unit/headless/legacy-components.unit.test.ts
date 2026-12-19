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

const COMPONENTS = '/src/lib/components/';

const USER_MESSAGE = {
	id: 'm1',
	role: 'user',
	content: 'Hello <b>x</b>',
	timestamp: new Date(0)
};

const ASSISTANT_MESSAGE = {
	...USER_MESSAGE,
	role: 'assistant',
	content: 'See **bold** [Pricing](/pricing) [Ext](https://x.example/a) [bad](javascript:x) end'
};

describe('legacy components keep their markup', () => {
	it('given a user message, when ChatMessage is rendered, then the content is escaped plain text in the user bubble', async () => {
		const html = await renderer.render(COMPONENTS + 'ChatMessage.svelte', {
			message: USER_MESSAGE
		});

		expect(html).toBe(
			' <div class="chat-message " data-role="user"><div class="chat-message-bubble" data-user="true"><p class="chat-message-content">Hello &lt;b>x&lt;/b></p></div></div>'
		);
	});

	it('given an assistant message with markdown, when ChatMessage is rendered, then bold and safe links become elements and an unsafe link becomes plain text', async () => {
		const html = await renderer.render(COMPONENTS + 'ChatMessage.svelte', {
			message: ASSISTANT_MESSAGE,
			class: 'extra'
		});

		expect(html).toBe(
			' <div class="chat-message extra" data-role="assistant"><div class="chat-message-bubble" data-user="false"><p class="chat-message-content">See <strong class="chat-message-bold">bold</strong> <a href="/pricing" class="chat-message-link">Pricing</a> <a href="https://x.example/a" class="chat-message-link">Ext</a> bad end</p></div></div>'
		);
	});

	it('given no props, when ChatInput is rendered, then the labelled textarea and the disabled send button appear', async () => {
		const html = await renderer.render(COMPONENTS + 'ChatInput.svelte', {});

		expect(html).toBe(
			' <form class="chat-input "><textarea class="chat-input-textarea" placeholder="Type a message..."  rows="1" aria-label="Chat message input"></textarea> <button type="submit" class="chat-input-button" disabled aria-label="Send message"> <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="chat-input-icon"><path d="m22 2-7 20-4-9-9-4Z"></path><path d="M22 2 11 13"></path></svg> </button></form>'
		);
	});

	it('given a disabled input with a custom placeholder and class, when ChatInput is rendered, then they reach the textarea and the form', async () => {
		const html = await renderer.render(COMPONENTS + 'ChatInput.svelte', {
			disabled: true,
			placeholder: 'Ask',
			class: 'c'
		});

		expect(html).toBe(
			' <form class="chat-input c"><textarea class="chat-input-textarea" placeholder="Ask" disabled rows="1" aria-label="Chat message input"></textarea> <button type="submit" class="chat-input-button" disabled aria-label="Send message"> <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="chat-input-icon"><path d="m22 2-7 20-4-9-9-4Z"></path><path d="M22 2 11 13"></path></svg> </button></form>'
		);
	});

	it('given a closed widget, when ChatWidget is rendered, then only the labelled toggle button is shown', async () => {
		const html = await renderer.render(COMPONENTS + 'ChatWidget.svelte', {
			apiEndpoint: '/api/x',
			class: 'w'
		});

		expect(html).toBe(
			' <div class="chat-widget w">  <button class="chat-widget-toggle" aria-label="Open chat"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="chat-widget-toggle-icon"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg></button>   </div>'
		);
	});

	it('given a toggle slot, when ChatWidget is rendered closed, then the slot receives isOpen, toggle, open and close', async () => {
		const html = await renderer.render(
			COMPONENTS + 'ChatWidget.svelte',
			{ apiEndpoint: '/api/x' },
			{
				toggle: (props) => 'SLOT:' + Object.keys(props).join(',') + ':' + String(props.isOpen)
			}
		);

		expect(html).toBe(' <div class="chat-widget "> SLOT:isOpen,toggle,open,close:false  </div>');
	});
});
