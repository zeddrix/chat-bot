export declare const TAG: RegExp;
export declare const TOOL_TAG: RegExp;
export declare const TOOL_MODE_LEAK_TEXTS: readonly string[];
export declare function escapeRegExp(text: string): string;
export declare function leakPattern(text: string): RegExp;
export declare function neutralLeakTexts(count: number): string[];
export declare function neutralLeakPatterns(count: number): RegExp[];
export declare function neutralToolLeakTexts(count: number): string[];
export declare function neutralToolLeakPatterns(count: number): RegExp[];
