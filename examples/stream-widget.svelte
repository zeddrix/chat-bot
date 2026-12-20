<script>
	import { StreamChatWidget, createStreamChatStore } from '@zeddrix/chat-bot/stream';

	const store = createStreamChatStore({ apiEndpoint: '/api/chat' });
</script>

<StreamChatWidget {store} labels={{ title: 'Ask us' }} counterThreshold={5}>
	<svelte:fragment slot="human-check" let:submit let:failed>
		<p>{failed ? 'That did not work. Try again.' : 'Please confirm you are human.'}</p>
		<button type="button" on:click={() => submit('proof-from-your-widget')}>I am human</button>
	</svelte:fragment>
</StreamChatWidget>
