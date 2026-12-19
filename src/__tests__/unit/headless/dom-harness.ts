import { tick } from 'svelte';

type Constructor<T> = new (options: never) => T;

export interface Mounted<T> {
	target: HTMLElement;
	component: T;
	destroy(): void;
}

export function mount<T extends { $destroy(): void }>(
	component: Constructor<T>,
	props: Record<string, unknown> = {}
): Mounted<T> {
	const target = document.body.appendChild(document.createElement('div'));
	const instance = Reflect.construct(component, [{ target, props }]) as T;
	return {
		target,
		component: instance,
		destroy() {
			instance.$destroy();
			target.remove();
		}
	};
}

export async function settle(rounds = 3): Promise<void> {
	for (let index = 0; index < rounds; index += 1) {
		await tick();
		await Promise.resolve();
	}
}

export function query<T extends Element>(root: ParentNode, selector: string): T {
	const found = root.querySelector<T>(selector);
	if (!found) throw new Error(`no element matches ${selector}`);
	return found;
}

export function press(element: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
	const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
	element.dispatchEvent(event);
	return event;
}

export function typeInto(field: HTMLTextAreaElement, text: string): void {
	field.value = text;
	field.dispatchEvent(new Event('input', { bubbles: true }));
}
