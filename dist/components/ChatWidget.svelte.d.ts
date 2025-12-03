import { SvelteComponent } from "svelte";
declare const __propDef: {
    props: {
        apiEndpoint: string;
        class?: string;
    };
    events: {
        [evt: string]: CustomEvent<any>;
    };
    slots: {
        toggle: {
            isOpen: boolean;
            toggle: () => void;
            open: () => void;
            close: () => void;
        };
        header: {
            isOpen: boolean;
            close: () => void;
        };
        messages: {
            messages: import("../types/index.js").ChatMessage[];
            isLoading: boolean;
        };
        welcome: {};
        loading: {};
        error: {
            error: string | null;
        };
        input: {
            isLoading: boolean;
            send: (content: string) => Promise<void>;
        };
        footer: {
            remaining: number | null;
        };
    };
    exports?: {} | undefined;
    bindings?: string | undefined;
};
export type ChatWidgetProps = typeof __propDef.props;
export type ChatWidgetEvents = typeof __propDef.events;
export type ChatWidgetSlots = typeof __propDef.slots;
export default class ChatWidget extends SvelteComponent<ChatWidgetProps, ChatWidgetEvents, ChatWidgetSlots> {
}
export {};
