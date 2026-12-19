import { SvelteComponent } from "svelte";
import type { StreamChatLabels, StreamChatTool } from '../stream/types.js';
declare const __propDef: {
    props: {
        tools: StreamChatTool[];
        labels?: Partial<StreamChatLabels>;
        class?: string;
    };
    events: {
        [evt: string]: CustomEvent<any>;
    };
    slots: {};
    exports?: {} | undefined;
    bindings?: string | undefined;
};
export type StreamChatToolCardsProps = typeof __propDef.props;
export type StreamChatToolCardsEvents = typeof __propDef.events;
export type StreamChatToolCardsSlots = typeof __propDef.slots;
export default class StreamChatToolCards extends SvelteComponent<StreamChatToolCardsProps, StreamChatToolCardsEvents, StreamChatToolCardsSlots> {
}
export {};
