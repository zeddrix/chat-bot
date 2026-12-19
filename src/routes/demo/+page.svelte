<script lang="ts">
	import StreamChatWidget from '$lib/components/StreamChatWidget.svelte';
</script>

<main class="demo">
	<h1>Streaming chat widget</h1>
	<p>
		The widget talks to <code>/api/demo-chat</code>. The first message asks for a human check;
		submit the proof from the slot, then the answer streams in with a tool card and sources.
	</p>
	<StreamChatWidget apiEndpoint="/api/demo-chat" counterThreshold={8}>
		<svelte:fragment slot="human-check" let:submit let:failed>
			<p>{failed ? 'That did not work. Try again.' : 'Please confirm you are human.'}</p>
			<button type="button" on:click={() => submit('demo-human')}>I am human</button>
			<button type="button" on:click={() => submit('wrong')}>Fail on purpose</button>
		</svelte:fragment>
	</StreamChatWidget>
</main>

<style>
	.demo {
		max-width: 40rem;
		margin: 2rem auto;
		padding: 0 1rem;
		font-family: system-ui, sans-serif;
	}
	:global(.chat-widget) {
		position: fixed;
		right: 1rem;
		bottom: 1rem;
	}
	:global(.chat-widget-panel) {
		display: flex;
		flex-direction: column;
		width: min(24rem, calc(100vw - 2rem));
		height: 32rem;
		border: 1px solid #888;
		border-radius: 0.5rem;
		background: #fff;
		color: #111;
	}
	:global(.chat-widget-header) {
		display: flex;
		justify-content: space-between;
		padding: 0.5rem 0.75rem;
		border-bottom: 1px solid #ccc;
	}
	:global(.chat-widget-messages) {
		flex: 1;
		overflow-y: auto;
		padding: 0.5rem 0.75rem;
	}
	:global(.chat-message[data-role='user']) {
		text-align: right;
	}
	:global(.chat-message-sources-list),
	:global(.chat-message-tools) {
		margin: 0.25rem 0;
		padding-left: 1.25rem;
		font-size: 0.8rem;
	}
	:global(.chat-widget-error),
	:global(.chat-widget-human-check),
	:global(.chat-widget-composer),
	:global(.chat-widget-footer) {
		padding: 0.5rem 0.75rem;
		border-top: 1px solid #ccc;
	}
	:global(.chat-widget button:focus-visible),
	:global(.chat-widget textarea:focus-visible),
	:global(.chat-widget-human-check:focus-visible) {
		outline: 2px solid #0050d0;
		outline-offset: 2px;
	}
</style>
