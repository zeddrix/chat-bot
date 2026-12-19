import { SvelteComponent } from "svelte";
import type { StreamChatLabels } from '../stream/types.js';
declare const __propDef: {
    props: {
        disabled?: boolean;
        busy?: boolean;
        focusOnMount?: boolean;
        labels?: Partial<StreamChatLabels>;
        class?: string;
        focus?: () => void;
    };
    events: {
        send: CustomEvent<string>;
    } & {
        [evt: string]: CustomEvent<any>;
    };
    slots: {
        'send-icon': {};
    };
    exports?: {} | undefined;
    bindings?: string | undefined;
};
export type StreamChatInputProps = typeof __propDef.props;
export type StreamChatInputEvents = typeof __propDef.events;
export type StreamChatInputSlots = typeof __propDef.slots;
export default class StreamChatInput extends SvelteComponent<StreamChatInputProps, StreamChatInputEvents, StreamChatInputSlots> {
    get focus(): () => void;
}
export {};
