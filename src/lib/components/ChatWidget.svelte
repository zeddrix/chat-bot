<script lang="ts">
	import { onMount } from 'svelte';
	import { createChatStore, type ChatStoreInstance } from '../stores/chatStore.js';
	import ChatMessage from './ChatMessage.svelte';
	import ChatInput from './ChatInput.svelte';

	export let apiEndpoint: string;
	let className: string = '';
	export { className as class };

	// Create store instance
	const store: ChatStoreInstance = createChatStore({ apiEndpoint });

	// Expose store values via slot props
	$: isOpen = $store.isOpen;
	$: messages = $store.messages;
	$: isLoading = $store.isLoading;
	$: error = $store.error;
	$: remaining = $store.remaining;

	// Element reference for scrolling
	let messagesContainer: HTMLDivElement;

	// Auto-scroll to bottom when new messages arrive
	$: if ($store.messages.length && messagesContainer) {
		setTimeout(() => {
			messagesContainer.scrollTop = messagesContainer.scrollHeight;
		}, 50);
	}

	function handleSend(event: CustomEvent<string>) {
		store.sendMessage(event.detail);
	}

	function handleClose() {
		store.close();
	}

	function handleToggle() {
		store.toggle();
	}

	// Close on Escape key
	function handleKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape' && $store.isOpen) {
			store.close();
		}
	}

	onMount(() => {
		window.addEventListener('keydown', handleKeydown);
		return () => {
			window.removeEventListener('keydown', handleKeydown);
		};
	});
</script>

<!--
	Headless ChatWidget Component
	Provides slots for full customization of every part
	Consumer provides all styling via class prop and CSS

	Slot Props:
	- isOpen: boolean
	- messages: ChatMessage[]
	- isLoading: boolean
	- error: string | null
	- remaining: number | null
	- open: () => void
	- close: () => void
	- toggle: () => void
	- send: (message: string) => void

	Slots:
	- toggle: The floating toggle button
	- header: Chat panel header
	- messages: Messages area (default renders ChatMessage components)
	- loading: Loading indicator
	- error: Error message
	- input: Message input (default renders ChatInput)
	- footer: Optional footer (e.g., remaining messages)
-->
<div class="chat-widget {className}">
	<!-- Toggle Button (shown when chat is closed) -->
	{#if !isOpen}
		<slot
			name="toggle"
			{isOpen}
			toggle="{handleToggle}"
			open="{store.open}"
			close="{store.close}"
		>
			<button
				class="chat-widget-toggle"
				on:click="{handleToggle}"
				aria-label="Open chat"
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
				>
					<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
				</svg>
			</button>
		</slot>
	{/if}

	<!-- Chat Panel (shown when chat is open) -->
	{#if isOpen}
		<div class="chat-widget-panel">
			<!-- Header -->
			<slot
				name="header"
				{isOpen}
				close="{store.close}"
			>
				<div class="chat-widget-header">
					<span class="chat-widget-header-title">Support Chat</span>
					<button
						class="chat-widget-header-close"
						on:click="{handleClose}"
						aria-label="Close chat"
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
						>
							<path d="M18 6 6 18"></path>
							<path d="m6 6 12 12"></path>
						</svg>
					</button>
				</div>
			</slot>

			<!-- Messages Container -->
			<div bind:this="{messagesContainer}" class="chat-widget-messages">
				<slot
					name="messages"
					{messages}
					{isLoading}
				>
					{#if messages.length === 0}
						<slot name="welcome">
							<div class="chat-widget-welcome">
								<p>Hi! How can I help you today?</p>
							</div>
						</slot>
					{:else}
						{#each messages as message (message.id)}
							<ChatMessage {message} />
						{/each}
					{/if}
				</slot>

				<!-- Loading Indicator -->
				{#if isLoading}
					<slot name="loading">
						<div class="chat-widget-loading">
							<span class="chat-widget-loading-dot"></span>
							<span class="chat-widget-loading-dot"></span>
							<span class="chat-widget-loading-dot"></span>
						</div>
					</slot>
				{/if}

				<!-- Error Message -->
				{#if error}
					<slot name="error" {error}>
						<div class="chat-widget-error">
							{error}
						</div>
					</slot>
				{/if}
			</div>

			<!-- Input -->
			<slot
				name="input"
				{isLoading}
				send="{store.sendMessage}"
			>
				<ChatInput disabled="{isLoading}" on:send="{handleSend}" />
			</slot>

			<!-- Footer (optional - e.g., remaining messages) -->
			{#if remaining !== null && remaining <= 5}
				<slot name="footer" {remaining}>
					<div class="chat-widget-footer">
						{remaining} messages remaining this hour
					</div>
				</slot>
			{/if}
		</div>
	{/if}
</div>
