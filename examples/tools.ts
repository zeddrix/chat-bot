import { createGroundedGenerateStream } from '@zeddrix/chat-bot/server';
import { openAICompatible } from '@zeddrix/chat-bot/providers';
import { withTools } from '@zeddrix/chat-bot/tools';
import type { ChatTool } from '@zeddrix/chat-bot/tools';

const lookupPlan: ChatTool = {
	name: 'lookup_plan',
	description: 'Look up the public details of a plan by its name.',
	readOnly: true,
	inputSchema: {
		type: 'object',
		properties: { plan: { type: 'string', enum: ['free', 'pro'] } },
		required: ['plan'],
		additionalProperties: false
	},
	timeoutMs: 2000,
	execute: ({ plan }) => ({ plan, seats: plan === 'pro' ? 5 : 1 })
};

const base = openAICompatible({ name: 'groq', keys: ['replace-with-a-server-side-key'] });

export const generateStream = createGroundedGenerateStream(
	(input) => withTools(base, [lookupPlan], { maxSteps: 3, onEvent: input.onToolEvent }),
	{ toolResultsAreSources: true }
);
