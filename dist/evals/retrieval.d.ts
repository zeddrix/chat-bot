import type { BaselineComparison, BaselineOptions, RetrievalAggregate, RetrievalBaseline, RetrievalEvalOptions, RetrievalEvalReport, RetrievalThresholds, ThresholdCheck } from './types.js';
export declare const DEFAULT_RETRIEVAL_KS: ReadonlyArray<number>;
export declare function runRetrievalEval(options: RetrievalEvalOptions): Promise<RetrievalEvalReport>;
export declare function checkRetrievalThresholds(aggregateResult: RetrievalAggregate, thresholds: RetrievalThresholds): ThresholdCheck;
export declare function compareToBaseline(current: RetrievalEvalReport, baseline: RetrievalBaseline, options?: BaselineOptions): BaselineComparison;
