import {
	anthropic,
	chainProviders,
	createMetricsHealth,
	openAICompatible,
	withHealthCheck
} from '@zeddrix/chat-bot/providers';
import {
	createFaqMatcher,
	createKnowledgeRetriever,
	createMemoryAnswerCache,
	memorySource,
	withAnswerCache,
	withFaqShortCircuit
} from '@zeddrix/chat-bot/retrieval';
import type { GenerateFunction } from '@zeddrix/chat-bot/retrieval';
import { createGroundedGenerate } from '@zeddrix/chat-bot/grounding';

export async function buildGenerate(
	keys: string[],
	anthropicKey: string
): Promise<GenerateFunction> {
	const retriever = await createKnowledgeRetriever(
		memorySource([
			{
				id: 'billing',
				title: 'Billing',
				content: '# Billing\n\nInvoices are emailed on the first of the month.',
				url: '/help/billing'
			}
		]),
		{ bm25: { synonyms: { invoice: ['bill', 'receipt'] } } }
	);

	const groq = openAICompatible({ name: 'groq', keys, timeoutMs: 12_000 });
	const local = withHealthCheck(
		openAICompatible({
			name: 'local-vllm',
			baseUrl: 'http://localhost:8000/v1',
			models: ['my-local-model'],
			extraBody: { chat_template_kwargs: { enable_thinking: false } }
		}),
		createMetricsHealth({ metricsUrl: 'http://localhost:8000/metrics' })
	);
	const provider = chainProviders([local, groq, anthropic({ apiKey: anthropicKey })]);

	const grounded = createGroundedGenerate(provider, { assistantName: 'the Acme assistant' });
	const cached = withAnswerCache(grounded, {
		cache: createMemoryAnswerCache({ maxEntries: 500 }),
		ttlMs: 10 * 60_000,
		corpusVersion: () => retriever.version()
	});
	const faq = createFaqMatcher([
		{ question: 'How do I reset my password?', answer: 'Use the Forgot password link.' }
	]);
	return withFaqShortCircuit(cached, faq);
}
