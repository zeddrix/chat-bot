import { SvelteComponent } from "svelte";
declare const __propDef: {
    props: {
        disabled?: boolean;
        placeholder?: string;
        class?: string;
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
export type ChatInputProps = typeof __propDef.props;
export type ChatInputEvents = typeof __propDef.events;
export type ChatInputSlots = typeof __propDef.slots;
export default class ChatInput extends SvelteComponent<ChatInputProps, ChatInputEvents, ChatInputSlots> {
}
export {};
