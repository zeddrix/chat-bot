import { SvelteComponent } from "svelte";
import type { ChatMessage } from '../types/index.js';
declare const __propDef: {
    props: {
        message: ChatMessage;
        class?: string;
    };
    events: {
        [evt: string]: CustomEvent<any>;
    };
    slots: {};
    exports?: {} | undefined;
    bindings?: string | undefined;
};
export type ChatMessageProps = typeof __propDef.props;
export type ChatMessageEvents = typeof __propDef.events;
export type ChatMessageSlots = typeof __propDef.slots;
export default class ChatMessage extends SvelteComponent<ChatMessageProps, ChatMessageEvents, ChatMessageSlots> {
}
export {};
