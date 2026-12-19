import type { ProviderRequest, ProviderTool, ProviderToolRound } from './types.js';

export const MAX_WIRE_TOOL_CALLS = 16;

export function wireArguments(value: unknown): string {
	if (typeof value === 'string') return value;
	if (typeof value !== 'object' || value === null) return '';
	try {
		return JSON.stringify(value) ?? '';
	} catch {
		return '';
	}
}

function isValidRound(round: unknown): round is ProviderToolRound {
	if (typeof round !== 'object' || round === null) return false;
	const { text, calls, results } = round as Partial<ProviderToolRound>;
	return (
		typeof text === 'string' &&
		Array.isArray(calls) &&
		Array.isArray(results) &&
		calls.length === results.length &&
		calls.every(
			(call) =>
				typeof call === 'object' &&
				call !== null &&
				typeof call.id === 'string' &&
				typeof call.name === 'string' &&
				typeof call.arguments === 'string'
		) &&
		results.every(
			(result) =>
				typeof result === 'object' && result !== null && typeof result.content === 'string'
		)
	);
}

export function readToolRequest(
	request: ProviderRequest
): { tools: ProviderTool[]; rounds: ProviderToolRound[] } | null | 'invalid' {
	if (!Array.isArray(request.tools) || request.tools.length === 0) return null;
	const rounds = request.toolRounds ?? [];
	if (!Array.isArray(rounds) || !rounds.every(isValidRound)) return 'invalid';
	return { tools: request.tools, rounds };
}

export function parseArgumentsObject(text: string): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === 'object' && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}
