import type { GenerateInput, RetrievedDocument } from '$lib/core/types.js';
import type { ProviderStreamEvent } from '$lib/providers/types.js';
import { createSvelteKitChatHandler } from '$lib/sveltekit/handler.js';

const DEMO_SECRET = 'demo-only-signing-secret';
const DEMO_PROOF = 'demo-human';
const WINDOW_MS = 60_000;
const LIMIT = 8;
const WORD_DELAY_MS = 40;

const DOCUMENTS: RetrievedDocument[] = [
	{
		id: 'getting-started',
		title: 'Getting started',
		content: 'Create the store, pass it to the widget and send a message.',
		url: '/demo'
	},
	{
		id: 'human-check',
		title: 'Human check',
		content: 'The first message of a chat session asks for a proof once.'
	}
];

const hits = new Map<string, { count: number; resetAt: number }>();

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function replyFor(message: string): string {
	return `You asked "${message}". This answer streams word by word from the demo endpoint [1].`;
}

async function* stream(input: GenerateInput): AsyncGenerator<ProviderStreamEvent> {
	input.onToolEvent?.({ kind: 'tool', tool: 'search_docs', ok: true });
	for (const word of replyFor(input.userMessage).split(' ')) {
		await pause(WORD_DELAY_MS);
		yield { type: 'delta', text: `${word} ` };
	}
	yield { type: 'done', provider: 'demo', model: 'demo' };
}

export const POST = createSvelteKitChatHandler({
	generate: async (input) => ({ text: replyFor(input.userMessage) }),
	generateStream: stream,
	streamHoldBack: () => 0,
	retrieve: () => DOCUMENTS,
	resolveSources: ({ documents }) =>
		documents.map((document, index) => ({
			marker: index + 1,
			id: document.id,
			title: document.title ?? document.id,
			...(document.url ? { url: document.url } : {})
		})),
	session: { secret: DEMO_SECRET },
	verifyHuman: ({ proof }) => proof === DEMO_PROOF,
	limiters: [
		{
			name: 'demo',
			phase: 'afterHumanCheck',
			consume: (key) => {
				const at = Date.now();
				const entry = hits.get(key);
				const active = entry && entry.resetAt > at ? entry : { count: 0, resetAt: at + WINDOW_MS };
				active.count += 1;
				hits.set(key, active);
				return {
					allowed: active.count <= LIMIT,
					remaining: Math.max(0, LIMIT - active.count),
					resetAt: active.resetAt
				};
			}
		}
	]
});
