<script lang="ts">
	import type { ChatMessage } from '../types/index.js';
	import { parseMarkdownBounded } from '../utils/bounded-markdown.js';
	import { safeHref } from '../utils/safe-url.js';

	export let message: ChatMessage;
	let className: string = '';
	export { className as class };

	$: isUser = message.role === 'user';
	$: contentSegments = isUser ? [] : parseMarkdownBounded(message.content);
</script>

<!--
	Headless ChatMessage Component
	Renders chat messages with markdown support (links and bold)
	Consumer provides all styling via class prop and CSS
-->
<div class="chat-message {className}" data-role={message.role}>
	<div class="chat-message-bubble" data-user={isUser}>
		{#if isUser}
			<p class="chat-message-content">{message.content}</p>
		{:else}
			<p class="chat-message-content">
				{#each contentSegments as segment, index (index)}{#if segment.type === 'link' && safeHref(segment.url) !== undefined}<a
							href={safeHref(segment.url)}
							class="chat-message-link">{segment.text}</a
						>{:else if segment.type === 'bold'}<strong class="chat-message-bold"
							>{segment.text}</strong
						>{:else}{segment.text}{/if}{/each}
			</p>
		{/if}
	</div>
</div>
