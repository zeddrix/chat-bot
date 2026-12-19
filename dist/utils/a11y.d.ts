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
export declare function submitIntent(event: SubmitKeyEvent): 'send' | 'newline' | 'none';
export declare function isDismissKey(event: DismissKeyEvent): boolean;
export declare function focusWhen(node: FocusTarget, active: boolean): FocusAction;
export {};
