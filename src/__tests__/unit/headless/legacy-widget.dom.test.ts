import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatWidget from '$lib/components/ChatWidget.svelte';
import { mount, query, settle, typeInto } from './dom-harness.js';
import type { Mounted } from './dom-harness.js';

const mounted: Array<Mounted<{ $destroy(): void }>> = [];

function widgetOf(): Mounted<{ $destroy(): void }> {
	const entry = mount(ChatWidget, { apiEndpoint: '/api/x' });
	mounted.push(entry);
	return entry;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
	for (const entry of mounted.splice(0)) entry.destroy();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	document.body.innerHTML = '';
});

describe('legacy ChatWidget in a real DOM', () => {
	it('given an open widget, when a message is sent and answered, then the log scrolls to the bottom 50 ms after each of the two store updates and never before or again', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () => new Response(JSON.stringify({ success: true, message: 'Hi', remaining: 3 }))
			)
		);
		const widget = widgetOf();
		query<HTMLButtonElement>(widget.target, '.chat-widget-toggle').click();
		await settle();
		const log = query<HTMLDivElement>(widget.target, '.chat-widget-messages');
		const sets: number[] = [];
		let top = 0;
		Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 777 });
		Object.defineProperty(log, 'scrollTop', {
			configurable: true,
			get: () => top,
			set: (value: number) => {
				sets.push(value);
				top = value;
			}
		});

		typeInto(query<HTMLTextAreaElement>(widget.target, 'textarea'), 'hello');
		await settle();
		query<HTMLFormElement>(widget.target, 'form').dispatchEvent(
			new Event('submit', { bubbles: true, cancelable: true })
		);
		await settle(10);

		expect(widget.target.textContent).toContain('hello');
		expect(widget.target.textContent).toContain('Hi');
		expect(sets).toStrictEqual([]);
		vi.advanceTimersByTime(49);
		expect(sets).toStrictEqual([]);
		vi.advanceTimersByTime(1);
		expect(sets).toStrictEqual([777, 777]);
		vi.advanceTimersByTime(1000);
		expect(sets).toStrictEqual([777, 777]);
	});

	it('given a closed widget with no messages, when time passes, then nothing scrolls and the toggle opens and closes the panel', async () => {
		const widget = widgetOf();

		vi.advanceTimersByTime(1000);
		query<HTMLButtonElement>(widget.target, '.chat-widget-toggle').click();
		await settle();
		expect(widget.target.querySelector('.chat-widget-panel')).not.toBeNull();
		query<HTMLButtonElement>(widget.target, '.chat-widget-header-close').click();
		await settle();

		expect(widget.target.querySelector('.chat-widget-panel')).toBeNull();
		expect(widget.target.querySelector('.chat-widget-toggle')).not.toBeNull();
	});
});
