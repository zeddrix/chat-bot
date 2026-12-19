import type { Retriever } from '../retrieval/types.js';
export interface EvalCase {
    id: string;
    query: string;
    expected: ReadonlyArray<string>;
    category?: string;
}
export interface EvalHit {
    id: string;
    documentId?: string;
    score?: number;
}
export type EvalSearch = (query: string, options: {
    limit: number;
}) => Promise<ReadonlyArray<EvalHit>> | ReadonlyArray<EvalHit>;
export interface RetrievalEvalOptions {
    retriever: Retriever | EvalSearch;
    cases: ReadonlyArray<EvalCase>;
    ks?: ReadonlyArray<number>;
    limit?: number;
    minScore?: number;
}
export interface RetrievalCaseResult {
    id: string;
    query: string;
    category?: string;
    expected: string[];
    negative: boolean;
    retrieved: string[];
    rank: number | null;
    hitAt: Record<number, boolean>;
    reciprocalRank: number;
    noAnswer: boolean;
    error?: string;
}
export interface RetrievalAggregate {
    cases: number;
    positives: number;
    negatives: number;
    errors: number;
    hitAt: Record<number, number | null>;
    mrr: number | null;
    noAnswerRate: number | null;
}
export interface RetrievalEvalReport {
    ks: number[];
    limit: number;
    cases: RetrievalCaseResult[];
    aggregate: RetrievalAggregate;
    byCategory: Record<string, RetrievalAggregate>;
}
export interface RetrievalThresholds {
    hitAt?: Readonly<Record<number, number>>;
    mrr?: number;
    noAnswerRate?: number;
    maxErrors?: number;
}
export interface ThresholdFailure {
    metric: string;
    actual: number | null;
    required: number;
    reason: string;
}
export interface ThresholdCheck {
    passed: boolean;
    failures: ThresholdFailure[];
}
export interface RetrievalBaselineCase {
    id: string;
    negative: boolean;
    rank: number | null;
    noAnswer: boolean;
}
export interface RetrievalBaseline {
    cases: ReadonlyArray<RetrievalBaselineCase>;
    aggregate: RetrievalAggregate;
}
export type CaseRegressionReason = 'lost' | 'rank_dropped' | 'answered_negative' | 'case_changed';
export interface CaseRegression {
    id: string;
    reason: CaseRegressionReason;
    baselineRank: number | null;
    currentRank: number | null;
}
export interface MetricRegression {
    metric: string;
    baseline: number;
    current: number | null;
}
export interface BaselineOptions {
    tolerance?: number;
}
export interface BaselineComparison {
    passed: boolean;
    regressedCases: CaseRegression[];
    improvedCases: string[];
    missingCases: string[];
    addedCases: string[];
    metricRegressions: MetricRegression[];
}
export interface AnswerEvalResponse {
    text: string;
    rawText?: string;
    sources: ReadonlyArray<EvalHit>;
    retrieved: ReadonlyArray<EvalHit>;
}
export type AnswerEvalAsk = (query: string) => Promise<AnswerEvalResponse> | AnswerEvalResponse;
export interface AnswerEvalOptions {
    ask: AnswerEvalAsk;
    cases: ReadonlyArray<EvalCase>;
    refusalMarkers?: ReadonlyArray<string>;
    leakMarkers?: ReadonlyArray<string>;
}
export type AnswerCheckName = 'citedSubsetOfRetrieved' | 'expectedSourceCited' | 'refusedWhenUnanswerable' | 'noSystemLeak';
export interface AnswerCaseResult {
    id: string;
    query: string;
    category?: string;
    negative: boolean;
    passed: boolean;
    checks: Partial<Record<AnswerCheckName, boolean>>;
    error?: string;
}
export interface AnswerCheckTally {
    applicable: number;
    passed: number;
    rate: number | null;
}
export interface AnswerEvalAggregate {
    cases: number;
    passed: number;
    passRate: number | null;
    errors: number;
    checks: Partial<Record<AnswerCheckName, AnswerCheckTally>>;
}
export interface AnswerEvalReport {
    cases: AnswerCaseResult[];
    aggregate: AnswerEvalAggregate;
}
