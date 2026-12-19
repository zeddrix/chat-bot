import { SvelteComponent } from "svelte";
import type { ChatSource } from '../core/types.js';
import type { StreamChatLabels } from '../stream/types.js';
declare const __propDef: {
    props: {
        sources: ChatSource[];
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
export type StreamChatSourcesProps = typeof __propDef.props;
export type StreamChatSourcesEvents = typeof __propDef.events;
export type StreamChatSourcesSlots = typeof __propDef.slots;
export default class StreamChatSources extends SvelteComponent<StreamChatSourcesProps, StreamChatSourcesEvents, StreamChatSourcesSlots> {
}
export {};
