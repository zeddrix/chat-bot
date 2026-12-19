import type { ChatProvider } from '../providers/types.js';
export declare const ANSWER_EVAL_ALLOW_ENV = "CHAT_BOT_EVAL_ALLOW_PAID";
export interface EvalCliIo {
    out(text: string): void;
    err(text: string): void;
    readText(path: string): Promise<string>;
    env?: Readonly<Record<string, string | undefined>>;
    loadProvider?(path: string): Promise<ChatProvider>;
}
export declare function runRetrievalEvalCli(argv: ReadonlyArray<string>, io: EvalCliIo): Promise<number>;
export declare function runAnswerEvalCli(argv: ReadonlyArray<string>, io: EvalCliIo): Promise<number>;
