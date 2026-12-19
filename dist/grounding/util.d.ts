export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function codePointLength(text: string): number;
export declare function takeCodePoints(text: string, count: number): string;
export declare function cleanText(text: string): string;
export declare function oneLine(text: string, maxChars: number): string;
export declare function escapeMarkup(text: string): string;
export declare function cleanUrl(value: string, maxChars: number): string | undefined;
