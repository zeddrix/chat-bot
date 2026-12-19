import { SvelteComponent } from "svelte";
import type { StreamChatLabels, StreamChatMessage } from '../stream/types.js';
declare const __propDef: {
    props: {
        message: StreamChatMessage;
        labels?: Partial<StreamChatLabels>;
        class?: string;
    };
    events: {
        [evt: string]: CustomEvent<any>;
    };
    slots: {
        tools: {
            tools: import("../stream/types.js").StreamChatTool[];
            message: StreamChatMessage;
        };
        sources: {
            sources: import("../server.js").ChatSource[];
            message: StreamChatMessage;
        };
    };
    exports?: {} | undefined;
    bindings?: string | undefined;
};
export type StreamChatMessageProps = typeof __propDef.props;
export type StreamChatMessageEvents = typeof __propDef.events;
export type StreamChatMessageSlots = typeof __propDef.slots;
export default class StreamChatMessage extends SvelteComponent<StreamChatMessageProps, StreamChatMessageEvents, StreamChatMessageSlots> {
}
export {};
