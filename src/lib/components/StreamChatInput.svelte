<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import { resolveLabels } from '../stream/labels.js';
	import type { StreamChatLabels } from '../stream/types.js';
	import { focusWhen, submitIntent } from '../utils/a11y.js';

	export let disabled: boolean = false;
	export let busy: boolean = false;
	export let focusOnMount: boolean = false;
	export let labels: Partial<StreamChatLabels> = {};
	let className: string = '';
	export { className as class };

	let value = '';
	let field: HTMLTextAreaElement | undefined;

	const dispatch = createEventDispatcher<{ send: string }>();

	$: text = resolveLabels(labels);

	export function focus(): void {
		field?.focus({ preventScroll: true });
	}

	function submit(): void {
		const message = value.trim();
		if (!message || disabled || busy) return;
		dispatch('send', message);
		value = '';
	}

	function handleKeydown(event: KeyboardEvent): void {
		if (submitIntent(event) !== 'send') return;
		event.preventDefault();
		submit();
	}
</script>

<form class="chat-input {className}" on:submit|preventDefault={submit}>
	<textarea
		class="chat-input-textarea"
		bind:this={field}
		bind:value
		on:keydown={handleKeydown}
		use:focusWhen={focusOnMount}
		placeholder={text.placeholder}
		{disabled}
		rows="1"
		aria-label={text.input}
	></textarea>
	<button
		type="submit"
		class="chat-input-button"
		disabled={disabled || busy || !value.trim()}
		aria-label={text.send}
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
				aria-hidden="true"
			>
				<path d="m22 2-7 20-4-9-9-4Z"></path>
				<path d="M22 2 11 13"></path>
			</svg>
		</slot>
	</button>
</form>
