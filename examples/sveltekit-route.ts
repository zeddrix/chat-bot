import {
	ANTHROPIC_API_KEY,
	CHAT_SIGNING_SECRET,
	GROQ_API_KEY,
	GROQ_API_KEY_BACKUP
} from '$env/static/private';
import {
	anthropic,
	chainProviders,
	createGroundedGenerate,
	createGroundedGenerateStream,
	createGroundedOutputFilter,
	createGroundedSourceResolver,
	createGroundedStreamHoldBack,
	createKnowledgeRetriever,
	createMemoryLimiter,
	createRetrieveHook,
	createSvelteKitChatHandler,
	markdownFilesSource,
	openAICompatible
} from '@zeddrix/chat-bot/server';
import type { GroundingOptions } from '@zeddrix/chat-bot/server';

const grounding: GroundingOptions = {
	assistantName: 'the Acme Notes assistant',
	appDescription: 'Acme Notes is a note taking app.',
	unknownText: "I don't know that yet.",
	escalationText: 'You can ask the team here:',
	escalationUrl: '/support'
};

const retriever = await createKnowledgeRetriever(
	markdownFilesSource(
		{
			'help/sync.md':
				'# Sync\n\nNotes sync when the app is online. Open Settings and choose Sync now.',
			'help/export.md': '# Export\n\nUse the menu, then Export, to download a note as Markdown.'
		},
		{ urlFor: (path) => `/${path.replace(/\.md$/, '')}` }
	)
);

const provider = chainProviders([
	openAICompatible({
		name: 'groq',
		keys: [
			{ key: GROQ_API_KEY, group: 'acme-org' },
			{ key: GROQ_API_KEY_BACKUP, group: 'acme-org' }
		]
	}),
	anthropic({ apiKey: ANTHROPIC_API_KEY })
]);

export const POST = createSvelteKitChatHandler({
	session: { secret: CHAT_SIGNING_SECRET },
	retrieve: createRetrieveHook(retriever, { limit: 5 }),
	generate: createGroundedGenerate(provider, grounding),
	generateStream: createGroundedGenerateStream(provider, grounding),
	filterOutput: createGroundedOutputFilter(grounding),
	streamHoldBack: createGroundedStreamHoldBack(grounding),
	resolveSources: createGroundedSourceResolver(grounding),
	limiters: [createMemoryLimiter({ name: 'chat-minute', limit: 6, windowMs: 60_000 })],
	onEvent: (event) => {
		console.info(event.kind, event.code, event.stage);
	}
});
