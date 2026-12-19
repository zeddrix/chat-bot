import type { RetrievedDocument } from '../core/types.js';
import { resolveGroundingOptions } from './options.js';
import { renderUserContent, selectWith } from './select.js';
import { buildSystem } from './system.js';
import type {
	GroundedDocument,
	GroundedPrompt,
	GroundedPromptInput,
	GroundingOptions
} from './types.js';
import { isRecord } from './util.js';

export function buildGroundedSystemPrompt(options: GroundingOptions = {}): string {
	return buildSystem(resolveGroundingOptions(options));
}

export function selectGroundedDocuments(
	documents: ReadonlyArray<RetrievedDocument>,
	options: GroundingOptions = {}
): GroundedDocument[] {
	return selectWith(documents, resolveGroundingOptions(options));
}

export function buildGroundedPrompt(
	input: GroundedPromptInput,
	options: GroundingOptions = {}
): GroundedPrompt {
	const o = resolveGroundingOptions(options);
	if (!isRecord(input) || typeof input.userMessage !== 'string') {
		throw new TypeError('buildGroundedPrompt needs documents and a userMessage string');
	}
	const selected = selectWith(input.documents, o);
	return {
		system: buildSystem(o),
		userContent: renderUserContent(selected, input.userMessage),
		sources: selected.map((doc) => doc.source)
	};
}
