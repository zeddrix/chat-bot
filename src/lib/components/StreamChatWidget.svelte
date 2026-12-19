<script lang="ts">
	import { afterUpdate, beforeUpdate, onDestroy } from 'svelte';
	import { resolveLabels } from '../stream/labels.js';
	import { createStreamChatStore } from '../stream/store.js';
	import type { StreamChatLabels, StreamChatStore } from '../stream/types.js';
	import { focusWhen, isDismissKey } from '../utils/a11y.js';
	import StreamChatInput from './StreamChatInput.svelte';
	import StreamChatMessage from './StreamChatMessage.svelte';
	import StreamChatSources from './StreamChatSources.svelte';
	import StreamChatToolCards from './StreamChatToolCards.svelte';

	export let store: StreamChatStore | undefined = undefined;
	export let apiEndpoint: string | undefined = undefined;
	export let labels: Partial<StreamChatLabels> = {};
	export let counterThreshold: number = 5;
	let className: string = '';
	export { className as class };

	if (store === undefined && apiEndpoint === undefined) {
		throw new TypeError('StreamChatWidget needs a store or an apiEndpoint');
	}

	const ownsStore = store === undefined;
	const chat: StreamChatStore = store ?? createStreamChatStore({ apiEndpoint: apiEndpoint ?? '' });

	const HIDDEN_STYLE =
		'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0';
	const NEAR_BOTTOM_PX = 48;

	let panel: HTMLDivElement | undefined;
	let messagesContainer: HTMLDivElement | undefined;
	let restoreFocus = false;
	let followTail = true;

	$: text = resolveLabels(labels);
	$: last = $chat.messages[$chat.messages.length - 1];
	$: waiting =
		$chat.phase === 'connecting' || ($chat.phase === 'streaming' && last?.content === '');
	$: if ($chat.isOpen) restoreFocus = true;

	beforeUpdate(() => {
		if (!messagesContainer) return;
		const { scrollHeight, scrollTop, clientHeight } = messagesContainer;
		followTail = scrollHeight - scrollTop - clientHeight < NEAR_BOTTOM_PX;
	});

	afterUpdate(() => {
		if (messagesContainer && followTail)
			messagesContainer.scrollTop = messagesContainer.scrollHeight;
	});

	onDestroy(() => {
		if (ownsStore) chat.destroy();
	});

	function handleWindowKeydown(event: KeyboardEvent): void {
		if (!$chat.isOpen || !isDismissKey(event)) return;
		if (!(event.target instanceof Node) || !panel?.contains(event.target)) return;
		chat.close();
	}
</script>

<svelte:window on:keydown={handleWindowKeydown} />

<div class="chat-widget {className}" data-phase={$chat.phase}>
	{#if !$chat.isOpen}
		<slot
			name="toggle"
			isOpen={$chat.isOpen}
			toggle={chat.toggle}
			open={chat.open}
			close={chat.close}
		>
			<button
				type="button"
				class="chat-widget-toggle"
				on:click={chat.open}
				use:focusWhen={restoreFocus}
				aria-label={text.open}
				aria-expanded="false"
				aria-haspopup="dialog"
			>
				<svg
					xmlns="http://www.w3.org/2000/svg"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
					class="chat-widget-toggle-icon"
					aria-hidden="true"
				>
					<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
				</svg>
			</button>
		</slot>
	{:else}
		<div
			bind:this={panel}
			class="chat-widget-panel"
			role="dialog"
			aria-modal="false"
			aria-label={text.title}
			tabindex="-1"
		>
			<slot name="header" close={chat.close}>
				<div class="chat-widget-header">
					<span class="chat-widget-header-title">{text.title}</span>
					<button
						type="button"
						class="chat-widget-header-close"
						on:click={chat.close}
						aria-label={text.close}
					>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
							class="chat-widget-header-close-icon"
							aria-hidden="true"
						>
							<path d="M18 6 6 18"></path>
							<path d="m6 6 12 12"></path>
						</svg>
					</button>
				</div>
			</slot>

			<div
				class="chat-widget-status"
				role="status"
				aria-live="polite"
				aria-atomic="true"
				style={HIDDEN_STYLE}
			>
				{$chat.error ? '' : $chat.announcement}
			</div>

			<div
				bind:this={messagesContainer}
				class="chat-widget-messages"
				role="log"
				aria-label={text.messages}
				aria-live="off"
				aria-busy={$chat.isLoading}
			>
				<slot name="messages" messages={$chat.messages} isLoading={$chat.isLoading}>
					{#if $chat.messages.length === 0}
						<slot name="welcome">
							<div class="chat-widget-welcome">
								<p>{text.welcome}</p>
							</div>
						</slot>
					{:else}
						{#each $chat.messages as message (message.id)}
							<slot name="message" {message}>
								<StreamChatMessage {message} labels={text}>
									<svelte:fragment slot="sources" let:sources let:message={entry}>
										<slot name="sources" {sources} message={entry}>
											<StreamChatSources {sources} labels={text} />
										</slot>
									</svelte:fragment>
									<svelte:fragment slot="tools" let:tools let:message={entry}>
										<slot name="tools" {tools} message={entry}>
											<StreamChatToolCards {tools} labels={text} />
										</slot>
									</svelte:fragment>
								</StreamChatMessage>
							</slot>
						{/each}
					{/if}
				</slot>

				{#if waiting}
					<slot name="loading">
						<div class="chat-widget-loading">
							<span class="chat-widget-loading-dots" aria-hidden="true">
								<span class="chat-widget-loading-dot"></span>
								<span class="chat-widget-loading-dot"></span>
								<span class="chat-widget-loading-dot"></span>
							</span>
							<span style={HIDDEN_STYLE}>{text.loading}</span>
						</div>
					</slot>
				{/if}
			</div>

			{#if $chat.error}
				<slot
					name="error"
					error={$chat.error}
					gate={$chat.gate}
					canRetry={$chat.canRetry}
					retry={chat.retry}
					dismiss={chat.clearError}
				>
					<div class="chat-widget-error" role="alert">
						<span class="chat-widget-error-text">{$chat.error.message}</span>
						{#if $chat.canRetry}
							<button type="button" class="chat-widget-retry" on:click={chat.retry}>
								{text.retry}
							</button>
						{/if}
					</div>
				</slot>
			{/if}

			{#if $chat.gate && $chat.gate.kind === 'human-check'}
				<div
					class="chat-widget-human-check"
					role="group"
					aria-label={text.humanCheck}
					tabindex="-1"
					use:focusWhen={true}
				>
					<slot
						name="human-check"
						gate={$chat.gate}
						failed={$chat.gate.failed}
						error={$chat.error}
						submit={chat.submitHumanProof}
					></slot>
				</div>
			{/if}

			<slot name="input" isLoading={$chat.isLoading} send={chat.sendMessage} cancel={chat.cancel}>
				<div class="chat-widget-composer">
					<StreamChatInput
						busy={$chat.isLoading}
						labels={text}
						focusOnMount={true}
						on:send={(event) => chat.sendMessage(event.detail)}
					/>
					{#if $chat.isLoading}
						<button
							type="button"
							class="chat-widget-stop"
							on:click={chat.cancel}
							aria-label={text.stop}
						>
							<svg
								xmlns="http://www.w3.org/2000/svg"
								viewBox="0 0 24 24"
								fill="currentColor"
								class="chat-widget-stop-icon"
								aria-hidden="true"
							>
								<rect x="6" y="6" width="12" height="12" rx="2"></rect>
							</svg>
						</button>
					{/if}
				</div>
			</slot>

			{#if $chat.remaining !== null && $chat.remaining <= counterThreshold}
				<slot name="counter" remaining={$chat.remaining}>
					<div class="chat-widget-footer">{text.remaining($chat.remaining)}</div>
				</slot>
			{/if}
		</div>
	{/if}
</div>
