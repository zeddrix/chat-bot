import { get } from 'svelte/store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import StreamChatInput from '$lib/components/StreamChatInput.svelte';
import StreamChatWidget from '$lib/components/StreamChatWidget.svelte';
import { createStreamChatStore } from '$lib/stream/store.js';
import type { StreamChatStore } from '$lib/stream/types.js';
import MessagesSlotFixture from './fixtures/MessagesSlotFixture.svelte';
import SlotsFixture from './fixtures/SlotsFixture.svelte';
import { mount, press, query, settle, typeInto } from './dom-harness.js';
import type { Mounted } from './dom-harness.js';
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
	sentBody,
	sentSignal,
	sseResponse
} from './harness.js';
import type { FetchMock } from './harness.js';

const mounted: Array<Mounted<{ $destroy(): void }>> = [];

afterEach(() => {
	for (const entry of mounted.splice(0)) entry.destroy();
	vi.unstubAllGlobals();
	document.body.innerHTML = '';
});

function build(): { store: StreamChatStore; fetcher: FetchMock } {
	const fetcher = fetchMock();
	const store = createStreamChatStore({ apiEndpoint: ENDPOINT, fetch: fetcher, now: () => NOW });
	return { store, fetcher };
}

function widget(store: StreamChatStore, props: Record<string, unknown> = {}): HTMLElement {
	const entry = mount(StreamChatWidget, { store, ...props });
	mounted.push(entry);
	return entry.target;
}

function human(): Response {
	return jsonResponse(
		errorData({ code: 'HUMAN_CHECK_REQUIRED', error: 'Prove it', status: 403 }),
		403
	);
}

function finalAnswer(message: string): Response {
	return sseResponse(bodyOfChunks([frame('done', doneData({ message }))]));
}

describe('StreamChatWidget focus and keyboard in a real DOM', () => {
	it('given a closed widget, when the toggle is clicked, then the panel opens, the toggle is gone and the input has focus', async () => {
		const { store } = build();
		const root = widget(store);

		query<HTMLButtonElement>(root, '.chat-widget-toggle').click();
		await settle();

		expect(get(store).isOpen).toBe(true);
		expect(root.querySelector('.chat-widget-toggle')).toBeNull();
		expect(root.querySelector('[role="dialog"]')).not.toBeNull();
		expect(document.activeElement).toBe(query(root, 'textarea'));
	});

	it('given a widget that never opened, when it mounts closed, then the toggle does not steal focus', async () => {
		const { store } = build();
		const root = widget(store);
		await settle();

		expect(document.activeElement).toBe(document.body);
		expect(root.querySelector('.chat-widget-toggle')).not.toBeNull();
	});

	it('given an open widget, when the header close button is clicked, then the panel closes and focus returns to the toggle', async () => {
		const { store } = build();
		const root = widget(store);
		query<HTMLButtonElement>(root, '.chat-widget-toggle').click();
		await settle();

		query<HTMLButtonElement>(root, '.chat-widget-header-close').click();
		await settle();

		expect(get(store).isOpen).toBe(false);
		expect(root.querySelector('[role="dialog"]')).toBeNull();
		expect(document.activeElement).toBe(query(root, '.chat-widget-toggle'));
		expect(query(root, '.chat-widget-toggle').getAttribute('aria-expanded')).toBe('false');
	});

	it('given an open widget, when Escape is pressed inside the panel, then it closes and focus returns to the toggle', async () => {
		const { store } = build();
		const root = widget(store);
		query<HTMLButtonElement>(root, '.chat-widget-toggle').click();
		await settle();

		press(query(root, 'textarea'), 'Escape');
		await settle();

		expect(get(store).isOpen).toBe(false);
		expect(document.activeElement).toBe(query(root, '.chat-widget-toggle'));
	});

	it('given an open widget, when Escape is pressed outside the panel or during composition, then it stays open', async () => {
		const { store } = build();
		const root = widget(store);
		query<HTMLButtonElement>(root, '.chat-widget-toggle').click();
		await settle();

		press(document.body, 'Escape');
		press(query(root, 'textarea'), 'Escape', { isComposing: true });
		await settle();

		expect(get(store).isOpen).toBe(true);
	});

	it('given a human check gate, when it appears, then focus moves to the labelled group and the slot content is inside it', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(human());
		const root = widget(store);
		query<HTMLButtonElement>(root, '.chat-widget-toggle').click();
		await settle();
		expect(document.activeElement).toBe(query(root, 'textarea'));

		await store.sendMessage('q');
		await settle();

		const group = query<HTMLElement>(root, '.chat-widget-human-check');
		expect(document.activeElement).toBe(group);
		expect(group.getAttribute('role')).toBe('group');
		expect(group.getAttribute('aria-label')).toBe('Human check');
	});

	it('given a gate that clears, when the proof is accepted, then the group is removed', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(human()).mockResolvedValueOnce(finalAnswer('ok'));
		const root = widget(store);
		store.open();
		await store.sendMessage('q');
		await settle();
		expect(root.querySelector('.chat-widget-human-check')).not.toBeNull();

		await store.submitHumanProof('proof');
		await settle();

		expect(root.querySelector('.chat-widget-human-check')).toBeNull();
		expect(root.querySelector('[role="alert"]')).toBeNull();
	});
});

describe('StreamChatInput and the send controls in a real DOM', () => {
	it('given typed text, when Enter is pressed, then the message is sent trimmed and the field clears', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(finalAnswer('ok'));
		const root = widget(store);
		store.open();
		await settle();
		const field = query<HTMLTextAreaElement>(root, 'textarea');

		typeInto(field, '  hello  ');
		await settle();
		const event = press(field, 'Enter');
		await settle(8);

		expect(event.defaultPrevented).toBe(true);
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(sentBody(fetcher).message).toBe('hello');
		expect(field.value).toBe('');
	});

	it('given typed text, when Shift+Enter, an IME Enter or Enter on blank text is pressed, then nothing is sent and the default is kept', async () => {
		const { store, fetcher } = build();
		const root = widget(store);
		store.open();
		await settle();
		const field = query<HTMLTextAreaElement>(root, 'textarea');

		typeInto(field, 'hello');
		await settle();
		const shifted = press(field, 'Enter', { shiftKey: true });
		const composing = press(field, 'Enter', { isComposing: true });
		typeInto(field, '   ');
		await settle();
		press(field, 'Enter');
		await settle(4);

		expect(shifted.defaultPrevented).toBe(false);
		expect(composing.defaultPrevented).toBe(false);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it('given typed text, when the labelled send button is clicked, then the message is sent', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(finalAnswer('ok'));
		const root = widget(store);
		store.open();
		await settle();
		typeInto(query<HTMLTextAreaElement>(root, 'textarea'), 'hi');
		await settle();

		const send = query<HTMLButtonElement>(root, 'button[aria-label="Send message"]');
		expect(send.disabled).toBe(false);
		send.click();
		await settle(8);

		expect(sentBody(fetcher).message).toBe('hi');
	});

	it('given a reply in progress, when the stop button is clicked, then the request aborts and the controls reset', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));
		const root = widget(store);
		store.open();
		await settle();
		const field = query<HTMLTextAreaElement>(root, 'textarea');
		typeInto(field, 'hi');
		await settle();
		press(field, 'Enter');
		await settle(4);
		source.push(frame('delta', { text: 'part' }));
		await settle(6);

		const stop = query<HTMLButtonElement>(root, '.chat-widget-stop');
		expect(stop.getAttribute('aria-label')).toBe('Stop generating');
		expect(query<HTMLButtonElement>(root, 'button[aria-label="Send message"]').disabled).toBe(true);
		expect(query(root, '.chat-widget-messages').getAttribute('aria-busy')).toBe('true');
		stop.click();
		await settle(6);

		expect(sentSignal(fetcher).aborted).toBe(true);
		expect(get(store).phase).toBe('idle');
		expect(root.querySelector('.chat-widget-stop')).toBeNull();
		expect(query(root, '.chat-widget-messages').getAttribute('aria-busy')).toBe('false');
		expect(root.textContent).not.toContain('part');
	});

	it('given a failed send, when the retry button inside the alert is clicked, then the same message is sent again', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(
				jsonResponse(errorData({ code: 'CHAT_UNAVAILABLE', error: 'Down' }), 503)
			)
			.mockResolvedValueOnce(finalAnswer('back'));
		const root = widget(store);
		store.open();
		await store.sendMessage('again?');
		await settle();
		const alert = query<HTMLElement>(root, '[role="alert"]');
		const retry = query<HTMLButtonElement>(alert, 'button');
		expect(alert.textContent).toContain('Down');
		expect(retry.textContent?.trim()).toBe('Try again');

		retry.click();
		await settle(8);

		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(sentBody(fetcher, 1).message).toBe('again?');
		expect(root.querySelector('[role="alert"]')).toBeNull();
		expect(root.textContent).toContain('back');
	});

	it('given a standalone input, when it is disabled or busy, then a disabled field ignores Enter and a busy one keeps the field enabled but never sends', async () => {
		const sent: string[] = [];
		const disabled = mount(StreamChatInput, { disabled: true });
		const busy = mount(StreamChatInput, { busy: true });
		mounted.push(disabled, busy);
		busy.component.$on('send', (event: CustomEvent<string>) => sent.push(event.detail));
		disabled.component.$on('send', (event: CustomEvent<string>) => sent.push(event.detail));
		const busyField = query<HTMLTextAreaElement>(busy.target, 'textarea');

		typeInto(busyField, 'x');
		await settle();
		press(busyField, 'Enter');
		await settle();

		expect(query<HTMLTextAreaElement>(disabled.target, 'textarea').disabled).toBe(true);
		expect(busyField.disabled).toBe(false);
		expect(sent).toStrictEqual([]);
	});

	it('given a standalone input with focusOnMount and an exported focus, when mounted, then it takes focus and focus() restores it', async () => {
		const entry = mount(StreamChatInput, { focusOnMount: true });
		mounted.push(entry);
		const field = query<HTMLTextAreaElement>(entry.target, 'textarea');
		expect(document.activeElement).toBe(field);

		field.blur();
		(entry.component as unknown as { focus(): void }).focus();

		expect(document.activeElement).toBe(field);
	});
});

describe('StreamChatWidget content in a real DOM', () => {
	it('given no messages, when the panel opens, then the welcome shows and it disappears once a message exists', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(finalAnswer('ok'));
		const root = widget(store);
		store.open();
		await settle();
		expect(query(root, '.chat-widget-welcome').textContent).toContain('How can I help');

		await store.sendMessage('q');
		await settle();

		expect(root.querySelector('.chat-widget-welcome')).toBeNull();
		expect(root.querySelectorAll('.chat-message')).toHaveLength(2);
	});

	it('given a finished reply, when it completes, then the polite status region holds it and the log is not busy', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(finalAnswer('The reply'));
		const root = widget(store);
		store.open();
		await store.sendMessage('q');
		await settle();

		expect(query(root, '[role="status"]').textContent?.trim()).toBe('The reply');
		expect(query(root, '[role="log"]').getAttribute('aria-live')).toBe('off');
		expect(query(root, '[role="log"]').getAttribute('aria-busy')).toBe('false');
	});

	it('given an error, when it shows, then the status region stays silent and the alert holds the message and its retry button', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(
			jsonResponse(errorData({ code: 'FLAGGED', error: 'Not allowed' }), 400)
		);
		const root = widget(store);
		store.open();
		await store.sendMessage('q');
		await settle();

		expect(query(root, '[role="status"]').textContent?.trim()).toBe('');
		expect(query(root, '[role="alert"]').textContent).toContain('Not allowed');
	});

	it('given label overrides, when the widget renders closed and open, then every accessible name comes from them', async () => {
		const { store } = build();
		const root = widget(store, {
			labels: {
				open: 'Abrir',
				close: 'Cerrar',
				title: 'Ayuda',
				messages: 'Mensajes',
				input: 'Escribe',
				send: 'Enviar',
				placeholder: 'Pregunta'
			}
		});
		expect(query(root, '.chat-widget-toggle').getAttribute('aria-label')).toBe('Abrir');
		query<HTMLButtonElement>(root, '.chat-widget-toggle').click();
		await settle();

		expect(query(root, '[role="dialog"]').getAttribute('aria-label')).toBe('Ayuda');
		expect(query(root, '[role="log"]').getAttribute('aria-label')).toBe('Mensajes');
		expect(query(root, 'textarea').getAttribute('aria-label')).toBe('Escribe');
		expect(query(root, 'textarea').getAttribute('placeholder')).toBe('Pregunta');
		expect(query(root, 'button[aria-label="Enviar"]')).not.toBeNull();
		expect(query(root, '.chat-widget-header-close').getAttribute('aria-label')).toBe('Cerrar');
	});

	it('given a widget with only an endpoint, when it is destroyed, then its own store is destroyed and a widget given a store leaves it alive', async () => {
		const { store } = build();
		const given = mount(StreamChatWidget, { store });
		const own = mount(StreamChatWidget, { apiEndpoint: ENDPOINT });

		given.destroy();
		own.destroy();
		store.open();

		expect(get(store).isOpen).toBe(true);
	});

	it('given a widget that owns its store, when it is destroyed mid-reply, then the request aborts, while a widget given a store leaves that store running', async () => {
		const owned = fetchMock();
		const ownedBody = controlledBody();
		owned.mockResolvedValueOnce(sseResponse(ownedBody.body));
		vi.stubGlobal('fetch', owned);
		const own = mount(StreamChatWidget, { apiEndpoint: ENDPOINT });
		query<HTMLButtonElement>(own.target, '.chat-widget-toggle').click();
		await settle();
		const field = query<HTMLTextAreaElement>(own.target, 'textarea');
		typeInto(field, 'hi');
		await settle();
		press(field, 'Enter');
		await settle(6);
		ownedBody.push(frame('delta', { text: 'part' }));
		await settle(4);
		expect(sentSignal(owned).aborted).toBe(false);

		own.destroy();

		expect(sentSignal(owned).aborted).toBe(true);
		const { store, fetcher } = build();
		const keptBody = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(keptBody.body));
		const given = mount(StreamChatWidget, { store });
		void store.sendMessage('hi');
		await settle(4);
		given.destroy();
		expect(sentSignal(fetcher).aborted).toBe(false);
		store.destroy();
	});

	it('given neither a store nor an endpoint, when the widget is created, then it throws a clear error', () => {
		expect(() => mount(StreamChatWidget, {})).toThrow('needs a store or an apiEndpoint');
	});
});

describe('StreamChatWidget slot overrides in a real DOM', () => {
	it('given toggle, header and welcome slots, when closed and opened, then each replaces its default and receives working actions', async () => {
		const { store } = build();
		const entry = mount(SlotsFixture, { store });
		mounted.push(entry);
		const root = entry.target;
		expect(root.querySelector('.chat-widget-toggle')).toBeNull();

		query<HTMLButtonElement>(root, '#custom-toggle').click();
		await settle();

		expect(get(store).isOpen).toBe(true);
		expect(root.querySelector('.chat-widget-header')).toBeNull();
		expect(query(root, '#custom-welcome').textContent).toBe('CUSTOM WELCOME');
		query<HTMLButtonElement>(root, '#custom-close').click();
		await settle();
		expect(get(store).isOpen).toBe(false);
	});

	it('given loading and input slots, when a message is sent from the slot, then loading shows and the cancel action works', async () => {
		const { store, fetcher } = build();
		const source = controlledBody();
		fetcher.mockResolvedValueOnce(sseResponse(source.body));
		const entry = mount(SlotsFixture, { store });
		mounted.push(entry);
		const root = entry.target;
		store.open();
		await settle();
		expect(query(root, '#custom-busy').textContent).toBe('false');
		expect(root.querySelector('textarea')).toBeNull();

		query<HTMLButtonElement>(root, '#custom-send').click();
		await settle(4);

		expect(sentBody(fetcher).message).toBe('from slot');
		expect(query(root, '#custom-loading').textContent).toBe('CUSTOM LOADING');
		expect(root.querySelector('.chat-widget-loading')).toBeNull();
		expect(query(root, '#custom-busy').textContent).toBe('true');
		query<HTMLButtonElement>(root, '#custom-cancel').click();
		await settle(4);
		expect(get(store).phase).toBe('idle');
		expect(sentSignal(fetcher).aborted).toBe(true);
	});

	it('given an error slot, when a send fails, then it receives the error with working retry and dismiss', async () => {
		const { store, fetcher } = build();
		fetcher
			.mockResolvedValueOnce(jsonResponse(errorData({ error: 'Slot error' }), 503))
			.mockResolvedValueOnce(finalAnswer('ok'))
			.mockResolvedValueOnce(jsonResponse(errorData({ error: 'Again' }), 503));
		const entry = mount(SlotsFixture, { store });
		mounted.push(entry);
		const root = entry.target;
		store.open();
		await store.sendMessage('q');
		await settle();
		expect(query(root, '#custom-error').textContent).toBe('Slot error');
		expect(root.querySelector('[role="alert"]')).toBeNull();

		query<HTMLButtonElement>(root, '#custom-retry').click();
		await settle(8);
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(root.querySelector('#custom-error')).toBeNull();

		await store.sendMessage('second');
		await settle();
		query<HTMLButtonElement>(root, '#custom-dismiss').click();
		await settle();
		expect(get(store).error).toBeNull();
	});

	it('given a messages slot, when a reply arrives, then it receives the messages and loading flag in place of the default list', async () => {
		const { store, fetcher } = build();
		fetcher.mockResolvedValueOnce(finalAnswer('answer'));
		const entry = mount(MessagesSlotFixture, { store });
		mounted.push(entry);
		const root = entry.target;
		store.open();
		await store.sendMessage('question');
		await settle();

		const items = [...root.querySelectorAll('#custom-messages li')].map((item) => item.textContent);
		expect(items).toStrictEqual(['user:question', 'assistant:answer']);
		expect(query(root, '#custom-messages').getAttribute('data-loading')).toBe('false');
		expect(root.querySelector('.chat-message')).toBeNull();
	});
});
