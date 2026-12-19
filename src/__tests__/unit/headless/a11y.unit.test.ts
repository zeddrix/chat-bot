import { describe, expect, it, vi } from 'vitest';
import { focusWhen, isDismissKey, submitIntent } from '$lib/utils/a11y.js';
import { safeHref } from '$lib/utils/safe-url.js';

describe('submitIntent', () => {
	it('given Enter alone, when the key is classified, then it sends', () => {
		expect(submitIntent({ key: 'Enter' })).toBe('send');
		expect(submitIntent({ key: 'Enter', shiftKey: false, isComposing: false })).toBe('send');
	});

	it('given Shift and Enter, when the key is classified, then it inserts a new line', () => {
		expect(submitIntent({ key: 'Enter', shiftKey: true })).toBe('newline');
	});

	it('given Enter while an input method composition is active, when the key is classified, then it does nothing', () => {
		expect(submitIntent({ key: 'Enter', isComposing: true })).toBe('none');
		expect(submitIntent({ key: 'Enter', keyCode: 229 })).toBe('none');
		expect(submitIntent({ key: 'Process', keyCode: 229 })).toBe('none');
	});

	it('given any other key, when the key is classified, then it does nothing', () => {
		for (const key of ['a', ' ', 'Tab', 'Escape', 'ArrowDown']) {
			expect(submitIntent({ key })).toBe('none');
		}
	});
});

describe('isDismissKey', () => {
	it('given Escape or the legacy Esc, when classified, then it dismisses', () => {
		expect(isDismissKey({ key: 'Escape' })).toBe(true);
		expect(isDismissKey({ key: 'Esc' })).toBe(true);
	});

	it('given Escape during an input method composition or another key, when classified, then it does not dismiss', () => {
		expect(isDismissKey({ key: 'Escape', isComposing: true })).toBe(false);
		expect(isDismissKey({ key: 'Enter' })).toBe(false);
		expect(isDismissKey({ key: 'e' })).toBe(false);
	});
});

describe('focusWhen', () => {
	function node(): { focus: ReturnType<typeof vi.fn> } {
		return { focus: vi.fn() };
	}

	it('given an active flag at mount, when the action starts, then the node is focused without scrolling once', () => {
		const target = node();

		focusWhen(target, true);

		expect(target.focus).toHaveBeenCalledTimes(1);
		expect(target.focus).toHaveBeenCalledWith({ preventScroll: true });
	});

	it('given an inactive flag at mount, when the action starts, then nothing is focused', () => {
		const target = node();

		focusWhen(target, false);

		expect(target.focus).not.toHaveBeenCalled();
	});

	it('given a flag that changes, when it turns active, then the node is focused once and a repeated active value does not focus again', () => {
		const target = node();
		const action = focusWhen(target, false);

		action.update(true);
		action.update(true);
		action.update(false);
		action.update(true);

		expect(target.focus).toHaveBeenCalledTimes(2);
	});

	it('given a destroyed action, when it is destroyed, then it returns without focusing', () => {
		const target = node();
		const action = focusWhen(target, false);

		action.destroy();

		expect(target.focus).not.toHaveBeenCalled();
	});
});

describe('safeHref', () => {
	it('given an https URL or an app-relative path, when checked, then it is returned unchanged', () => {
		expect(safeHref('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c');
		expect(safeHref('/help/faq')).toBe('/help/faq');
		expect(safeHref('/')).toBe('/');
	});

	it('given other schemes, protocol-relative or malformed values, when checked, then nothing is returned', () => {
		const unsafe: unknown[] = [
			'http://example.com',
			'javascript:alert(1)',
			'data:text/html,x',
			'mailto:a@b.c',
			'//evil.example',
			'/\\evil.example',
			'\\\\evil.example',
			'help/faq',
			'',
			' /spaced',
			'/with\nnewline',
			'/with\u0000nul',
			'HTTPS://example.com',
			undefined,
			null,
			5,
			{}
		];

		for (const value of unsafe) expect(safeHref(value), String(value)).toBeUndefined();
	});
});
