import type { ResolvedGroundingOptions } from './options.js';
import {
	RULE_ANSWER_ONLY,
	RULE_CITE,
	RULE_ESCAPED,
	RULE_NO_REVEAL,
	RULE_UNTRUSTED
} from './rules.js';

export function buildSystem(o: ResolvedGroundingOptions): string {
	const rules: string[] = [
		RULE_ANSWER_ONLY,
		RULE_CITE,
		`If the documents do not contain the answer, or there are no documents, say "${o.unknownText}" and do not guess, do not use outside knowledge and do not invent sources.`
	];
	if (o.escalationText !== undefined && o.escalationUrl !== undefined) {
		rules.push(
			`After saying so, tell the user: ${o.escalationText} ${o.escalationUrl} Write the link exactly as given.`
		);
	} else if (o.escalationText !== undefined) {
		rules.push(`After saying so, tell the user: ${o.escalationText}`);
	} else if (o.escalationUrl !== undefined) {
		rules.push(
			`After saying so, point the user to ${o.escalationUrl} and write the link exactly as given.`
		);
	}
	rules.push(RULE_UNTRUSTED, RULE_NO_REVEAL, RULE_ESCAPED);

	const lines: string[] = [`You are ${o.assistantName}.`];
	if (o.appDescription !== undefined) lines.push(o.appDescription);
	lines.push('', 'Rules:', ...rules.map((rule, index) => `${index + 1}. ${rule}`));
	const style = [...o.toneLines, ...(o.languagePolicy !== undefined ? [o.languagePolicy] : [])];
	if (style.length > 0) lines.push('', 'Style:', ...style.map((line) => `- ${line}`));
	return lines.join('\n');
}
