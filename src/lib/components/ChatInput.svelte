<script lang="ts">
	import { createEventDispatcher } from 'svelte';

	export let disabled: boolean = false;
	export let placeholder: string = 'Type a message...';
	let className: string = '';
	export { className as class };

	let inputValue = '';

	const dispatch = createEventDispatcher<{ send: string }>();

	function handleSubmit(event: Event) {
		event.preventDefault();
		if (!inputValue.trim() || disabled) return;

		dispatch('send', inputValue.trim());
		inputValue = '';
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			handleSubmit(event);
		}
	}
</script>

<!--
	Headless ChatInput Component
	Dispatches 'send' event with message content
	Consumer provides all styling via class prop and CSS
-->
<form class="chat-input {className}" on:submit="{handleSubmit}">
	<textarea
		class="chat-input-textarea"
		bind:value="{inputValue}"
		on:keydown="{handleKeydown}"
		{placeholder}
		{disabled}
		rows="1"
		aria-label="Chat message input"
	></textarea>
	<button
		type="submit"
		class="chat-input-button"
		disabled="{disabled || !inputValue.trim()}"
		aria-label="Send message"
	>
		<slot name="send-icon">
			<svg
				xmlns="http://www.w3.org/2000/svg"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="2"
				stroke-linecap="round"
				stroke-linejoin="round"
				class="chat-input-icon"
			>
				<path d="m22 2-7 20-4-9-9-4Z"></path>
				<path d="M22 2 11 13"></path>
			</svg>
		</slot>
	</button>
</form>
