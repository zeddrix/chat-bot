<script lang="ts">
	import type { ChatSource } from '../core/types.js';
	import { resolveLabels } from '../stream/labels.js';
	import type { StreamChatLabels } from '../stream/types.js';
	import { safeHref } from '../utils/safe-url.js';

	export let sources: ChatSource[];
	export let labels: Partial<StreamChatLabels> = {};
	let className: string = '';
	export { className as class };

	$: text = resolveLabels(labels);
</script>

{#if sources.length > 0}
	<section class="chat-message-sources {className}" aria-label={text.sources}>
		<ol class="chat-message-sources-list">
			{#each sources as source (source.marker + ':' + source.id)}
				<li class="chat-message-source" value={source.marker}>
					{#if safeHref(source.url)}
						<a
							class="chat-message-source-link"
							href={safeHref(source.url)}
							rel="noopener noreferrer">{source.title}</a
						>
					{:else}
						<span class="chat-message-source-title">{source.title}</span>
					{/if}
				</li>
			{/each}
		</ol>
	</section>
{/if}
