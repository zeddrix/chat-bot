export interface CitationRun {
    start: number;
    end: number;
    text: string;
}
export declare function scanCitations(text: string): CitationRun[];
export declare function citedNumbers(text: string, count: number): number[];
export declare function stripUnknownCitations(text: string, count: number): {
    text: string;
    removed: number;
};
