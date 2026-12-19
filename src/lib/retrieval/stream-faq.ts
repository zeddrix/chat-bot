import type { GenerateInput } from '../core/types.js';
import type { ProviderStreamEvent } from '../providers/types.js';
import type { FaqMatch, FaqMatcher, FaqShortCircuitOptions } from './types.js';
import {
	closableStream,
	createStreamHandle,
	emitSafely,
	forwardStream,
	hitEvents,
	type GenerateStreamFunction
} from './stream-support.js';

export function withFaqShortCircuitStream(
	generateStream: GenerateStreamFunction,
	matcher: FaqMatcher,
	options: FaqShortCircuitOptions = {}
): (input: GenerateInput) => AsyncIterableIterator<ProviderStreamEvent> {
	if (typeof generateStream !== 'function') {
		throw new TypeError('withFaqShortCircuitStream needs a generateStream function');
	}
	if (typeof matcher !== 'function') {
		throw new TypeError('withFaqShortCircuitStream needs a matcher');
	}
	return (input) => {
		const handle = createStreamHandle();
		async function* body(): AsyncGenerator<ProviderStreamEvent, void, undefined> {
			if (handle.isClosed()) return;
			let match: FaqMatch | null = null;
			let failed = false;
			try {
				match = matcher(input.userMessage);
			} catch {
				failed = true;
				emitSafely(options.onEvent, { kind: 'error' });
			}
			if (match) {
				emitSafely(options.onEvent, { kind: 'faq', id: match.id, score: match.score });
				yield* hitEvents(match.answer, 'faq');
				return;
			}
			if (!failed) emitSafely(options.onEvent, { kind: 'miss' });
			yield* forwardStream(() => generateStream(input), handle);
		}
		return closableStream(body(), handle);
	};
}
