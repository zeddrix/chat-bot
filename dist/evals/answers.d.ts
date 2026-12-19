import type { GroundingOptions } from '../grounding/types.js';
import type { ChatProvider } from '../providers/types.js';
import type { Retriever } from '../retrieval/types.js';
import type { AnswerEvalAsk, AnswerEvalOptions, AnswerEvalReport } from './types.js';
export declare const ANSWER_EVAL_COST_WARNING = "eval:answers sends every golden question to the model provider you name. A real provider bills for each call. Nothing runs unless you name the provider explicitly.";
export declare class AnswerEvalOptInError extends Error {
    constructor(message: string);
}
export interface GroundedAskOptions {
    retriever: Retriever;
    provider: ChatProvider;
    allowPaid: string;
    grounding?: GroundingOptions;
    limit?: number;
    minScore?: number;
}
export declare function runAnswerEval(options: AnswerEvalOptions): Promise<AnswerEvalReport>;
export declare function createGroundedAsk(options: GroundedAskOptions): AnswerEvalAsk;
