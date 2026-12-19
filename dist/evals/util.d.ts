import type { EvalCase } from './types.js';
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function assertEvalCases(cases: unknown): ReadonlyArray<EvalCase>;
