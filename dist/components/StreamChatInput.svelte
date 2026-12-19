<script>import { createEventDispatcher } from "svelte";
import { resolveLabels } from "../stream/labels.js";
import { focusWhen, submitIntent } from "../utils/a11y.js";
export let disabled = false;
export let busy = false;
export let focusOnMount = false;
export let labels = {};
let className = "";
export { className as class };
let value = "";
let field;
const dispatch = createEventDispatcher();
$: text = resolveLabels(labels);
export function focus() {
  field?.focus({ preventScroll: true });
}
function submit() {
  const message = value.trim();
  if (!message || disabled || busy) return;
  dispatch("send", message);
  value = "";
}
function handleKeydown(event) {
  if (submitIntent(event) !== "send") return;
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
