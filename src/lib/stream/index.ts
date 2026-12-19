export { default as StreamChatWidget } from '../components/StreamChatWidget.svelte';
export { default as StreamChatMessage } from '../components/StreamChatMessage.svelte';
export { default as StreamChatInput } from '../components/StreamChatInput.svelte';
export { default as StreamChatSources } from '../components/StreamChatSources.svelte';
export { default as StreamChatToolCards } from '../components/StreamChatToolCards.svelte';

export { createStreamChatStore } from './store.js';
export { DEFAULT_STREAM_CHAT_LABELS, resolveLabels } from './labels.js';
export { focusWhen, isDismissKey, submitIntent } from '../utils/a11y.js';
export { safeHref } from '../utils/safe-url.js';
export type {
	StreamChatActions,
	StreamChatConfig,
	StreamChatError,
	StreamChatErrorCode,
	StreamChatGate,
	StreamChatGateKind,
	StreamChatLabels,
	StreamChatMessage as StreamChatMessageType,
	StreamChatPhase,
	StreamChatState,
	StreamChatStore,
	StreamChatTool
} from './types.js';
