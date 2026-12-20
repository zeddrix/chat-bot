<script lang="ts">
	import { resolveLabels } from '../stream/labels.js';
	import type { StreamChatLabels, StreamChatMessage } from '../stream/types.js';
	import { parseMarkdownBounded } from '../utils/bounded-markdown.js';
	import { safeHref } from '../utils/safe-url.js';
	import StreamChatSources from './StreamChatSources.svelte';
	import StreamChatToolCards from './StreamChatToolCards.svelte';

	export let message: StreamChatMessage;
	export let labels: Partial<StreamChatLabels> = {};
	let className: string = '';
	export { className as class };

	$: text = resolveLabels(labels);
	$: isUser = message.role === 'user';
	$: segments = isUser ? [] : parseMarkdownBounded(message.content);
	$: sources = message.sources ?? [];
	$: tools = message.tools ?? [];
	$: streaming = message.streaming === true;
</script>

<div
	class="chat-message {className}"
	data-role={message.role}
	data-streaming={streaming}
	aria-busy={streaming ? 'true' : undefined}
>
	{#if isUser || message.content !== ''}
		<div class="chat-message-bubble" data-user={isUser}>
			{#if isUser}
				<p class="chat-message-content">{message.content}</p>
			{:else}
				<p class="chat-message-content">
					{#each segments as segment, index (index)}{#if segment.type === 'link' && safeHref(segment.url) !== undefined}<a
								href={safeHref(segment.url)}
								class="chat-message-link">{segment.text}</a
							>{:else if segment.type === 'bold'}<strong class="chat-message-bold"
								>{segment.text}</strong
							>{:else}{segment.text}{/if}{/each}
				</p>
			{/if}
		</div>
	{/if}
	{#if tools.length > 0}
		<slot name="tools" {tools} {message}>
			<StreamChatToolCards {tools} labels={text} />
		</slot>
	{/if}
	{#if sources.length > 0}
		<slot name="sources" {sources} {message}>
			<StreamChatSources {sources} labels={text} />
		</slot>
	{/if}
</div>
