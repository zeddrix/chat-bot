import { SvelteComponent } from "svelte";
import type { StreamChatLabels, StreamChatStore } from '../stream/types.js';
declare const __propDef: {
    props: {
        store?: StreamChatStore | undefined;
        apiEndpoint?: string | undefined;
        labels?: Partial<StreamChatLabels>;
        counterThreshold?: number;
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
            close: () => void;
        };
        messages: {
            messages: import("../stream/types.js").StreamChatMessage[];
            isLoading: boolean;
        };
        welcome: {};
        message: {
            message: import("../stream/types.js").StreamChatMessage;
        };
        sources: {
            sources: import("../server.js").ChatSource[];
            message: import("../stream/types.js").StreamChatMessage;
        };
        tools: {
            tools: import("../stream/types.js").StreamChatTool[];
            message: import("../stream/types.js").StreamChatMessage;
        };
        loading: {};
        error: {
            error: import("../stream/types.js").StreamChatError | null;
            gate: import("../stream/types.js").StreamChatGate | null;
            canRetry: boolean;
            retry: () => Promise<void>;
            dismiss: () => void;
        };
        'human-check': {
            gate: import("../stream/types.js").StreamChatGate | null;
            failed: boolean;
            error: import("../stream/types.js").StreamChatError | null;
            submit: (proof: unknown) => Promise<void>;
        };
        input: {
            isLoading: boolean;
            send: (content: string) => Promise<void>;
            cancel: () => void;
        };
        counter: {
            remaining: number | null;
        };
    };
    exports?: {} | undefined;
    bindings?: string | undefined;
};
export type StreamChatWidgetProps = typeof __propDef.props;
export type StreamChatWidgetEvents = typeof __propDef.events;
export type StreamChatWidgetSlots = typeof __propDef.slots;
export default class StreamChatWidget extends SvelteComponent<StreamChatWidgetProps, StreamChatWidgetEvents, StreamChatWidgetSlots> {
}
export {};
