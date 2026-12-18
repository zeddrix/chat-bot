import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatStore } from '$lib/stores/chatStore.js';
import { parseMarkdown } from '$lib/utils/markdown.js';
import type { ChatApiResponse } from '$lib/types/index.js';

const ENDPOINT = '/api/support-chat';

type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;

let fetchMock: FetchMock;

beforeEach(() => {
	fetchMock = vi.fn<typeof fetch>();
	vi.stubGlobal('fetch', fetchMock);
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function reply(body: ChatApiResponse): Response {
	return new Response(JSON.stringify(body), { status: 200 });
}

function sentBody(callIndex = 0): unknown {
	return JSON.parse(String(fetchMock.mock.calls[callIndex][1]?.body));
}

describe('createChatStore characterization', () => {
	it('given a new store, when its state is read, then it is closed, empty, idle, error-free and has no remaining count', () => {
		const store = createChatStore({ apiEndpoint: ENDPOINT });

		expect(get(store)).toStrictEqual({
			isOpen: false,
			messages: [],
			isLoading: false,
			error: null,
			remaining: null
		});
	});

	it('given a store, when open, close and toggle are called, then only isOpen changes', () => {
		const store = createChatStore({ apiEndpoint: ENDPOINT });

		store.open();
		expect(get(store).isOpen).toBe(true);
		store.close();
		expect(get(store).isOpen).toBe(false);
		store.toggle();
		expect(get(store).isOpen).toBe(true);
		store.toggle();
		expect(get(store).isOpen).toBe(false);
		expect(get(store).messages).toEqual([]);
	});

	it('given a blank message, when sendMessage is called, then nothing is added and no request is made', async () => {
		const store = createChatStore({ apiEndpoint: ENDPOINT });

		await store.sendMessage('   \n ');
		await store.sendMessage('');

		expect(get(store).messages).toEqual([]);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('given a first message, when sendMessage is called, then it posts the trimmed message with an empty history as JSON to the endpoint', async () => {
		fetchMock.mockResolvedValueOnce(reply({ success: true, message: 'Hi there' }));
		const store = createChatStore({ apiEndpoint: ENDPOINT });

		await store.sendMessage('  Hello  ');

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe(ENDPOINT);
		expect(init?.method).toBe('POST');
		expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
		expect(sentBody()).toStrictEqual({ message: 'Hello', history: [] });
	});

	it('given a pending request, when sendMessage is called, then isLoading is true with the user message shown until the reply arrives', async () => {
		let release: (response: Response) => void = () => {};
		fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)));
		const store = createChatStore({ apiEndpoint: ENDPOINT });

		const pending = store.sendMessage('Hello');

		expect(get(store).isLoading).toBe(true);
		expect(get(store).messages.map((m) => [m.role, m.content])).toEqual([['user', 'Hello']]);
		release(reply({ success: true, message: 'Hi' }));
		await pending;
		expect(get(store).isLoading).toBe(false);
	});

	it('given a successful reply with remaining, when sendMessage resolves, then the assistant message is appended with id and timestamp and remaining is stored', async () => {
		fetchMock.mockResolvedValueOnce(reply({ success: true, message: 'Hi there', remaining: 5 }));
		const store = createChatStore({ apiEndpoint: ENDPOINT });

		await store.sendMessage('Hello');

		const state = get(store);
		expect(state.messages.map((m) => [m.role, m.content])).toEqual([
			['user', 'Hello'],
			['assistant', 'Hi there']
		]);
		for (const message of state.messages) {
			expect(typeof message.id).toBe('string');
			expect(message.id.length).toBeGreaterThan(0);
			expect(message.timestamp).toBeInstanceOf(Date);
		}
		expect(state.messages[0].id).not.toBe(state.messages[1].id);
		expect(state.isLoading).toBe(false);
		expect(state.error).toBeNull();
		expect(state.remaining).toBe(5);
	});

	it('given earlier turns, when the next message is sent, then history holds the earlier role and content pairs without the new message or system turns', async () => {
		fetchMock
			.mockResolvedValueOnce(reply({ success: true, message: 'First answer' }))
			.mockResolvedValueOnce(reply({ success: true, message: 'Second answer' }));
		const store = createChatStore({ apiEndpoint: ENDPOINT });
		await store.sendMessage('First question');
		store.update((state) => ({
			...state,
			messages: [
				...state.messages,
				{ id: 'sys', role: 'system', content: 'hidden', timestamp: new Date() }
			]
		}));

		await store.sendMessage('Second question');

		expect(sentBody(1)).toStrictEqual({
			message: 'Second question',
			history: [
				{ role: 'user', content: 'First question' },
				{ role: 'assistant', content: 'First answer' }
			]
		});
	});

	it('given a failure reply, when sendMessage resolves, then the server error and remaining are stored and the user message stays', async () => {
		fetchMock.mockResolvedValueOnce(
			reply({ success: false, error: 'Rate limit exceeded.', remaining: 0 })
		);
		const store = createChatStore({ apiEndpoint: ENDPOINT });

		await store.sendMessage('Hello');

		const state = get(store);
		expect(state.error).toBe('Rate limit exceeded.');
		expect(state.remaining).toBe(0);
		expect(state.isLoading).toBe(false);
		expect(state.messages.map((m) => m.role)).toEqual(['user']);
	});

	it('given a failure reply without an error text or remaining, when sendMessage resolves, then the generic error is used and remaining is kept', async () => {
		fetchMock
			.mockResolvedValueOnce(reply({ success: true, message: 'ok', remaining: 9 }))
			.mockResolvedValueOnce(reply({ success: false }));
		const store = createChatStore({ apiEndpoint: ENDPOINT });
		await store.sendMessage('one');

		await store.sendMessage('two');

		expect(get(store).error).toBe('Something went wrong.');
		expect(get(store).remaining).toBe(9);
	});

	it('given a success reply with no message, when sendMessage resolves, then it is treated as a failure', async () => {
		fetchMock.mockResolvedValueOnce(reply({ success: true }));
		const store = createChatStore({ apiEndpoint: ENDPOINT });

		await store.sendMessage('Hello');

		expect(get(store).error).toBe('Something went wrong.');
		expect(get(store).messages.map((m) => m.role)).toEqual(['user']);
	});

	it('given a network failure or a non-JSON reply, when sendMessage resolves, then the send-failed error is set and loading stops', async () => {
		fetchMock
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValueOnce(new Response('<html>', { status: 502 }));
		const store = createChatStore({ apiEndpoint: ENDPOINT });

		await store.sendMessage('one');
		expect(get(store).error).toBe('Failed to send message. Please try again.');
		expect(get(store).isLoading).toBe(false);

		store.clearError();
		await store.sendMessage('two');
		expect(get(store).error).toBe('Failed to send message. Please try again.');
		expect(get(store).isLoading).toBe(false);
	});

	it('given an error, when the next message is sent, then the error is cleared before the reply, and clearError clears it on demand', async () => {
		fetchMock
			.mockResolvedValueOnce(reply({ success: false, error: 'Nope' }))
			.mockResolvedValueOnce(reply({ success: true, message: 'Fine' }));
		const store = createChatStore({ apiEndpoint: ENDPOINT });
		await store.sendMessage('one');
		expect(get(store).error).toBe('Nope');

		store.clearError();
		expect(get(store).error).toBeNull();

		store.update((state) => ({ ...state, error: 'stale' }));
		await store.sendMessage('two');
		expect(get(store).error).toBeNull();
	});

	it('given messages and an error, when clearMessages is called, then messages and error are reset but remaining and isOpen are kept', async () => {
		fetchMock.mockResolvedValueOnce(reply({ success: true, message: 'Hi', remaining: 3 }));
		const store = createChatStore({ apiEndpoint: ENDPOINT });
		store.open();
		await store.sendMessage('Hello');
		store.update((state) => ({ ...state, error: 'stale' }));

		store.clearMessages();

		expect(get(store)).toMatchObject({
			isOpen: true,
			messages: [],
			error: null,
			remaining: 3,
			isLoading: false
		});
	});

	it('given a store, when its keys are listed, then the documented actions and the advanced set and update are exposed', () => {
		const store = createChatStore({ apiEndpoint: ENDPOINT });

		expect(Object.keys(store)).toEqual(
			expect.arrayContaining([
				'clearError',
				'clearMessages',
				'close',
				'open',
				'sendMessage',
				'set',
				'subscribe',
				'toggle',
				'update'
			])
		);
	});
});

describe('parseMarkdown characterization', () => {
	it('given plain text, when parsed, then one text segment is returned', () => {
		expect(parseMarkdown('Just text')).toStrictEqual([{ type: 'text', text: 'Just text' }]);
	});

	it('given an empty string, when parsed, then no segments are returned', () => {
		expect(parseMarkdown('')).toStrictEqual([]);
	});

	it('given a relative link and an https link, when parsed, then they become link segments with their urls', () => {
		expect(parseMarkdown('See [Pricing](/pricing) or [Docs](https://example.com/docs).')).toEqual([
			{ type: 'text', text: 'See ' },
			{ type: 'link', text: 'Pricing', url: '/pricing' },
			{ type: 'text', text: ' or ' },
			{ type: 'link', text: 'Docs', url: 'https://example.com/docs' },
			{ type: 'text', text: '.' }
		]);
	});

	it('given links with unsafe or non-https urls, when parsed, then only the link text is kept as plain text and a stray closing parenthesis becomes its own segment (pinned quirk)', () => {
		expect(parseMarkdown('[a](javascript:alert(1))[b](http://insecure.example)')).toEqual([
			{ type: 'text', text: 'a' },
			{ type: 'text', text: ')' },
			{ type: 'text', text: 'b' }
		]);
		expect(parseMarkdown('[x](mailto:a@b.c)')).toEqual([{ type: 'text', text: 'x' }]);
	});

	it('given bold markers, when parsed, then bold segments carry the inner text', () => {
		expect(parseMarkdown('A **big** day')).toEqual([
			{ type: 'text', text: 'A ' },
			{ type: 'bold', text: 'big' },
			{ type: 'text', text: ' day' }
		]);
	});

	it('given text with unmatched markers, when parsed, then they stay as literal text', () => {
		expect(parseMarkdown('2 ** 3 and [broken](')).toEqual([
			{ type: 'text', text: '2 ** 3 and [broken](' }
		]);
	});

	it('given mixed bold and links back to back, when parsed, then the segment order follows the text', () => {
		expect(parseMarkdown('**Hi** [Home](/)')).toEqual([
			{ type: 'bold', text: 'Hi' },
			{ type: 'text', text: ' ' },
			{ type: 'link', text: 'Home', url: '/' }
		]);
	});
});
