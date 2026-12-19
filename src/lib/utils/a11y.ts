interface SubmitKeyEvent {
	key: string;
	shiftKey?: boolean;
	isComposing?: boolean;
	keyCode?: number;
}

interface DismissKeyEvent {
	key: string;
	isComposing?: boolean;
}

interface FocusTarget {
	focus(options?: FocusOptions): void;
}

interface FocusAction {
	update(active: boolean): void;
	destroy(): void;
}

export function submitIntent(event: SubmitKeyEvent): 'send' | 'newline' | 'none' {
	if (event.isComposing === true || event.keyCode === 229) return 'none';
	if (event.key !== 'Enter') return 'none';
	return event.shiftKey === true ? 'newline' : 'send';
}

export function isDismissKey(event: DismissKeyEvent): boolean {
	if (event.isComposing === true) return false;
	return event.key === 'Escape' || event.key === 'Esc';
}

export function focusWhen(node: FocusTarget, active: boolean): FocusAction {
	let was = false;
	function apply(next: boolean): void {
		if (next && !was) node.focus({ preventScroll: true });
		was = next;
	}
	apply(active);
	return {
		update: apply,
		destroy(): void {
			was = false;
		}
	};
}
