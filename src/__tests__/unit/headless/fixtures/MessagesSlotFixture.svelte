<script lang="ts">
	import StreamChatWidget from '$lib/components/StreamChatWidget.svelte';
	import type { StreamChatStore } from '$lib/stream/types.js';

	export let store: StreamChatStore;
</script>

<StreamChatWidget {store}>
	<svelte:fragment slot="messages" let:messages let:isLoading>
		<ul id="custom-messages" data-loading={isLoading}>
			{#each messages as message (message.id)}
				<li>{message.role}:{message.content}</li>
			{/each}
		</ul>
	</svelte:fragment>
</StreamChatWidget>
