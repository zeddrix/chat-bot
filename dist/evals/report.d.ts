import type { AnswerEvalReport, BaselineComparison, RetrievalEvalReport, ThresholdCheck } from './types.js';
export declare function formatRetrievalReport(report: RetrievalEvalReport, check?: ThresholdCheck, comparison?: BaselineComparison): string;
export declare function formatAnswerReport(report: AnswerEvalReport): string;
