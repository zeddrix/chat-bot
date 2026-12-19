import { writable } from 'svelte/store';
import type { ChatErrorCode, SignedTurn } from '../core/types.js';
import { readWireEvents } from './reader.js';
import type {
	StreamChatConfig,
	StreamChatError,
	StreamChatErrorCode,
	StreamChatGate,
	StreamChatGateKind,
	StreamChatMessage,
	StreamChatState,
	StreamChatStore
} from './types.js';
import { StreamProtocolError, readDonePayload, readErrorPayload } from './wire.js';
import type { WireDone, WireError, StreamWireEvent } from './wire.js';

interface Run {
	controller: AbortController;
	text: string;
	userId: string;
	assistantId: string | null;
}

interface Pending {
	userId: string;
	text: string;
}

const DEFAULT_MAX_HISTORY_MESSAGES = 20;
const DEFAULT_MAX_SIGNED_TURNS = 20;
const FALLBACK_MESSAGE = 'Something went wrong.';

const DEFAULT_MESSAGES: Partial<Record<StreamChatErrorCode, string>> = {
	SEND_FAILED: 'Failed to send message. Please try again.',
	STREAM_INTERRUPTED: 'The reply was interrupted. Please try again.'
};

const GATE_KINDS: Record<ChatErrorCode, StreamChatGateKind> = {
	INVALID_BODY: 'invalid',
	INVALID_MESSAGE: 'invalid',
	EMPTY_MESSAGE: 'invalid',
	MESSAGE_TOO_LONG: 'invalid',
	INVALID_HISTORY: 'invalid',
	ACCESS_DENIED: 'access',
	HUMAN_CHECK_REQUIRED: 'human-check',
	HUMAN_CHECK_FAILED: 'human-check',
	RATE_LIMITED: 'rate-limit',
	BUDGET_EXHAUSTED: 'budget',
	FLAGGED: 'flagged',
	CHAT_UNAVAILABLE: 'unavailable'
};

function isChatErrorCode(value: string | undefined): value is ChatErrorCode {
	return value !== undefined && Object.hasOwn(GATE_KINDS, value);
}

function ignore(): void {
	return;
}

function defaultId(): string {
	return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

function withoutMessage(messages: StreamChatMessage[], id: string | null): StreamChatMessage[] {
	return id === null ? messages : messages.filter((message) => message.id !== id);
}

export function createStreamChatStore(config: StreamChatConfig): StreamChatStore {
	const now = config.now ?? Date.now;
	const createId = config.createId ?? defaultId;
	const send =
		config.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
	const maxHistoryMessages = config.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES;
	const maxSignedTurns = config.maxSignedTurns ?? DEFAULT_MAX_SIGNED_TURNS;

	const { subscribe, update } = writable<StreamChatState>({
		isOpen: false,
		messages: [],
		phase: 'idle',
		isLoading: false,
		error: null,
		gate: null,
		remaining: null,
		announcement: '',
		canRetry: false,
		hasSession: false
	});

	let current: Run | null = null;
	let destroyed = false;
	let pending: Pending | null = null;
	let sessionToken: string | null = null;
	let signedTurns: SignedTurn[] = [];
	let humanProof: unknown;

	function isCurrent(run: Run): boolean {
		return !destroyed && current === run;
	}

	function wording(code: StreamChatErrorCode, serverText?: string): string {
		return serverText ?? config.errorMessages?.[code] ?? DEFAULT_MESSAGES[code] ?? FALLBACK_MESSAGE;
	}

	function setSession(token: string | undefined): void {
		if (token === undefined) return;
		sessionToken = token;
	}

	function historyFor(messages: StreamChatMessage[]): unknown[] {
		if (sessionToken !== null) return signedTurns.slice(-maxSignedTurns);
		return messages
			.filter((message) => message.streaming !== true && message.content !== '')
			.slice(-maxHistoryMessages)
			.map((message) => ({ role: message.role, content: message.content }));
	}

	function gateOf(error: StreamChatError): StreamChatGate | null {
		if (!isChatErrorCode(error.code)) return null;
		return {
			kind: GATE_KINDS[error.code],
			code: error.code,
			failed: error.code === 'HUMAN_CHECK_FAILED',
			...(error.reason !== undefined ? { reason: error.reason } : {}),
			...(error.limiter !== undefined ? { limiter: error.limiter } : {}),
			...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
			...(error.retryAt !== undefined ? { retryAt: error.retryAt } : {})
		};
	}

	function errorOf(failure: WireError, status: number | undefined): StreamChatError {
		const known = isChatErrorCode(failure.code);
		const code: StreamChatErrorCode = isChatErrorCode(failure.code) ? failure.code : 'SEND_FAILED';
		return {
			code,
			message: known ? wording(code, failure.error) : (failure.error ?? FALLBACK_MESSAGE),
			...(status !== undefined ? { status } : {}),
			...(failure.reason !== undefined ? { reason: failure.reason } : {}),
			...(failure.limiter !== undefined ? { limiter: failure.limiter } : {}),
			...(failure.retryAfterMs !== undefined
				? { retryAfterMs: failure.retryAfterMs, retryAt: now() + failure.retryAfterMs }
				: {}),
			...(failure.flagged === true ? { flagged: true } : {})
		};
	}

	function stop(run: Run, error: StreamChatError, failure?: WireError): void {
		if (!isCurrent(run)) return;
		current = null;
		if (failure) {
			setSession(failure.sessionToken);
			humanProof = undefined;
		}
		const gate = gateOf(error);
		update((state) => ({
			...state,
			messages: withoutMessage(state.messages, run.assistantId),
			phase: 'idle',
			isLoading: false,
			error,
			gate,
			remaining: failure?.remaining ?? state.remaining,
			announcement: error.message,
			canRetry: pending !== null,
			hasSession: sessionToken !== null
		}));
	}

	function interrupted(run: Run, code: 'SEND_FAILED' | 'STREAM_INTERRUPTED'): void {
		stop(run, { code, message: wording(code) });
	}

	function complete(run: Run, done: WireDone): void {
		if (!isCurrent(run)) return;
		current = null;
		pending = null;
		humanProof = undefined;
		setSession(done.sessionToken);
		if (done.turns && sessionToken !== null) {
			signedTurns = [...signedTurns, ...done.turns].slice(-maxSignedTurns);
		}
		const assistantId = run.assistantId ?? createId();
		update((state) => {
			const existing = state.messages.find((message) => message.id === assistantId);
			const finished: StreamChatMessage = {
				id: assistantId,
				role: 'assistant',
				content: done.message,
				timestamp: existing?.timestamp ?? new Date(now()),
				streaming: false,
				...(done.sources ? { sources: done.sources } : {}),
				...(existing?.tools ? { tools: existing.tools } : {})
			};
			return {
				...state,
				messages: existing
					? state.messages.map((message) => (message.id === assistantId ? finished : message))
					: [...state.messages, finished],
				phase: 'idle',
				isLoading: false,
				error: null,
				gate: null,
				remaining: done.remaining ?? state.remaining,
				announcement: done.message,
				canRetry: false,
				hasSession: sessionToken !== null
			};
		});
	}

	function edit(
		run: Run,
		change: (message: StreamChatMessage) => StreamChatMessage,
		patch: (state: StreamChatState) => Partial<StreamChatState> = () => ({})
	): void {
		if (!isCurrent(run)) return;
		const created = run.assistantId === null;
		const id = run.assistantId ?? createId();
		run.assistantId = id;
		update((state) => {
			const base = created
				? [
						...state.messages,
						{
							id,
							role: 'assistant' as const,
							content: '',
							timestamp: new Date(now()),
							streaming: true
						}
					]
				: state.messages;
			return {
				...state,
				messages: base.map((message) => (message.id === id ? change(message) : message)),
				phase: 'streaming',
				...patch(state)
			};
		});
	}

	function handle(run: Run, event: StreamWireEvent): boolean {
		switch (event.type) {
			case 'meta':
				setSession(event.sessionToken);
				edit(
					run,
					(message) => message,
					(state) => ({
						remaining: event.remaining ?? state.remaining,
						hasSession: sessionToken !== null
					})
				);
				return false;
			case 'delta':
				edit(run, (message) => ({ ...message, content: message.content + event.text }));
				return false;
			case 'tool':
				edit(run, (message) => ({
					...message,
					tools: [
						...(message.tools ?? []),
						{
							name: event.name,
							ok: event.ok,
							...(event.code !== undefined ? { code: event.code } : {})
						}
					]
				}));
				return false;
			case 'sources':
				edit(run, (message) => ({ ...message, sources: event.sources }));
				return false;
			case 'done':
				complete(run, event);
				return true;
			default:
				stop(run, errorOf(event, event.status), event);
				return true;
		}
	}

	async function consume(run: Run, body: ReadableStream<Uint8Array>): Promise<void> {
		try {
			for await (const event of readWireEvents(body, run.controller.signal)) {
				if (!isCurrent(run)) return;
				if (handle(run, event)) return;
			}
		} catch (error) {
			interrupted(run, error instanceof StreamProtocolError ? 'SEND_FAILED' : 'STREAM_INTERRUPTED');
			return;
		}
		interrupted(run, 'STREAM_INTERRUPTED');
	}

	async function fromJson(run: Run, response: Response): Promise<void> {
		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			interrupted(run, 'SEND_FAILED');
			return;
		}
		if (!isCurrent(run)) return;
		const done = response.ok ? readDonePayload(payload) : undefined;
		if (done) {
			complete(run, done);
			return;
		}
		const failure = readErrorPayload(payload);
		if (failure) {
			stop(run, errorOf(failure, response.status), failure);
			return;
		}
		interrupted(run, 'SEND_FAILED');
	}

	async function execute(run: Run, body: unknown): Promise<void> {
		let response: Response;
		try {
			response = await send(config.apiEndpoint, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Accept: 'text/event-stream',
					...config.headers
				},
				body: JSON.stringify(body),
				signal: run.controller.signal
			});
		} catch {
			interrupted(run, 'SEND_FAILED');
			return;
		}
		if (!isCurrent(run)) {
			response.body?.cancel().catch(ignore);
			return;
		}
		const type = (response.headers.get('content-type') ?? '').toLowerCase();
		if (type.includes('text/event-stream') && response.ok && response.body) {
			await consume(run, response.body);
			return;
		}
		if (type.includes('json')) {
			await fromJson(run, response);
			return;
		}
		response.body?.cancel().catch(ignore);
		interrupted(run, 'SEND_FAILED');
	}

	function begin(text: string, retryOf: string | null): Promise<void> {
		const previous = current;
		previous?.controller.abort();
		const run: Run = {
			controller: new AbortController(),
			text,
			userId: retryOf ?? createId(),
			assistantId: null
		};
		current = run;
		pending = { userId: run.userId, text };
		let body: Record<string, unknown> = {};
		update((state) => {
			const messages = withoutMessage(state.messages, previous?.assistantId ?? null);
			const at = retryOf === null ? -1 : messages.findIndex((message) => message.id === retryOf);
			const prior = at === -1 ? messages : messages.slice(0, at);
			body = {
				message: text,
				history: historyFor(prior),
				...(sessionToken !== null ? { sessionToken } : {}),
				...(sessionToken === null && humanProof !== undefined ? { humanProof } : {})
			};
			const user: StreamChatMessage = {
				id: run.userId,
				role: 'user',
				content: text,
				timestamp: new Date(now())
			};
			return {
				...state,
				messages: at === -1 ? [...messages, user] : messages,
				phase: 'connecting',
				isLoading: true,
				error: null,
				gate: null,
				announcement: '',
				canRetry: false
			};
		});
		if (!isCurrent(run)) return Promise.resolve();
		return execute(run, body);
	}

	function abortCurrent(): Run | null {
		const run = current;
		current = null;
		run?.controller.abort();
		return run;
	}

	function sendMessage(content: string): Promise<void> {
		if (destroyed) return Promise.resolve();
		const text = content.trim();
		if (!text) return Promise.resolve();
		return begin(text, null);
	}

	function retry(): Promise<void> {
		if (destroyed || current !== null || pending === null) return Promise.resolve();
		return begin(pending.text, pending.userId);
	}

	function submitHumanProof(proof: unknown): Promise<void> {
		if (destroyed || proof === undefined || proof === null || proof === '')
			return Promise.resolve();
		humanProof = proof;
		if (current !== null || pending === null) return Promise.resolve();
		return begin(pending.text, pending.userId);
	}

	function cancel(): void {
		const run = abortCurrent();
		if (!run || destroyed) return;
		update((state) => ({
			...state,
			messages: withoutMessage(state.messages, run.assistantId),
			phase: 'idle',
			isLoading: false,
			announcement: '',
			canRetry: pending !== null
		}));
	}

	function clearMessages(): void {
		if (destroyed) return;
		abortCurrent();
		pending = null;
		signedTurns = [];
		update((state) => ({
			...state,
			messages: [],
			phase: 'idle',
			isLoading: false,
			error: null,
			gate: null,
			announcement: '',
			canRetry: false
		}));
	}

	function clearError(): void {
		if (destroyed) return;
		update((state) =>
			state.error === null && state.gate === null && state.announcement === ''
				? state
				: { ...state, error: null, gate: null, announcement: '' }
		);
	}

	function setOpen(change: (open: boolean) => boolean): void {
		if (destroyed) return;
		update((state) => ({ ...state, isOpen: change(state.isOpen) }));
	}

	function destroy(): void {
		if (destroyed) return;
		cancel();
		destroyed = true;
	}

	return {
		subscribe,
		open: () => setOpen(() => true),
		close: () => setOpen(() => false),
		toggle: () => setOpen((open) => !open),
		sendMessage,
		retry,
		submitHumanProof,
		cancel,
		clearMessages,
		clearError,
		destroy
	};
}
