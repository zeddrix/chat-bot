<script lang="ts">
	import { resolveLabels } from '../stream/labels.js';
	import type { StreamChatLabels, StreamChatTool } from '../stream/types.js';

	export let tools: StreamChatTool[];
	export let labels: Partial<StreamChatLabels> = {};
	let className: string = '';
	export { className as class };

	$: text = resolveLabels(labels);
</script>

{#if tools.length > 0}
	<ul class="chat-message-tools {className}" aria-label={text.tools}>
		{#each tools as tool, index (index)}
			<li class="chat-message-tool" data-tool={tool.name} data-ok={tool.ok}>
				<span class="chat-message-tool-name">{tool.name}</span>
				<span class="chat-message-tool-status">{tool.ok ? text.toolDone : text.toolFailed}</span>
				{#if tool.code}
					<span class="chat-message-tool-code">{tool.code}</span>
				{/if}
			</li>
		{/each}
	</ul>
{/if}
