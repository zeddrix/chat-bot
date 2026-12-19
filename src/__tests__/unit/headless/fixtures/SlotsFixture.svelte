<script lang="ts">
	import StreamChatWidget from '$lib/components/StreamChatWidget.svelte';
	import type { StreamChatStore } from '$lib/stream/types.js';

	export let store: StreamChatStore;
</script>

<StreamChatWidget {store}>
	<svelte:fragment slot="toggle" let:open>
		<button type="button" id="custom-toggle" on:click={open}>CUSTOM TOGGLE</button>
	</svelte:fragment>
	<svelte:fragment slot="header" let:close>
		<div id="custom-header">
			<button type="button" id="custom-close" on:click={close}>CUSTOM CLOSE</button>
		</div>
	</svelte:fragment>
	<svelte:fragment slot="welcome">
		<p id="custom-welcome">CUSTOM WELCOME</p>
	</svelte:fragment>
	<svelte:fragment slot="loading">
		<p id="custom-loading">CUSTOM LOADING</p>
	</svelte:fragment>
	<svelte:fragment slot="error" let:error let:retry let:dismiss>
		<p id="custom-error">{error?.message}</p>
		<button type="button" id="custom-retry" on:click={retry}>CUSTOM RETRY</button>
		<button type="button" id="custom-dismiss" on:click={dismiss}>CUSTOM DISMISS</button>
	</svelte:fragment>
	<svelte:fragment slot="input" let:send let:cancel let:isLoading>
		<button type="button" id="custom-send" on:click={() => send('from slot')}>CUSTOM SEND</button>
		<button type="button" id="custom-cancel" on:click={cancel}>CUSTOM CANCEL</button>
		<span id="custom-busy">{isLoading}</span>
	</svelte:fragment>
</StreamChatWidget>
