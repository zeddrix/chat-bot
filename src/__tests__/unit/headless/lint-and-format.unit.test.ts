import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../../../../', import.meta.url).pathname;

const FORMATTED_FILES = [
	'src/lib/components/ChatInput.svelte',
	'src/lib/components/ChatMessage.svelte',
	'src/lib/components/ChatWidget.svelte',
	'src/lib/server/groq.ts',
	'src/lib/server/prompt-builder.ts',
	'src/lib/server/rate-limit.ts'
];

function run(args: string[], input?: string): { status: number | null; stdout: string } {
	const result = spawnSync('pnpm', ['exec', ...args], {
		cwd: ROOT,
		encoding: 'utf8',
		...(input !== undefined ? { input } : {})
	});
	return { status: result.status, stdout: result.stdout };
}

describe('lint and format of the pre-MAID sources', () => {
	it('given the component directory, when it is linted with no warnings allowed, then it is clean', () => {
		const result = run(['eslint', '--max-warnings', '0', 'src/lib/components']);

		expect(result.stdout).toBe('');
		expect(result.status).toBe(0);
	}, 120_000);

	it('given a component with an unkeyed each block, when it is linted, then the run fails on svelte/require-each-key', () => {
		const source =
			'<script lang="ts">\n\texport let items: string[];\n</script>\n\n{#each items as item}<p>{item}</p>{/each}\n';

		const result = run(
			['eslint', '--stdin', '--stdin-filename', 'src/lib/components/Probe.svelte'],
			source
		);

		expect(result.status).toBe(1);
		expect(result.stdout).toContain('svelte/require-each-key');
	}, 120_000);

	it('given the six formerly ignored sources, when prettier resolves each, then none is ignored and every one passes the format check', () => {
		for (const file of FORMATTED_FILES) {
			const info = JSON.parse(run(['prettier', '--file-info', file]).stdout) as {
				ignored: boolean;
				inferredParser: string | null;
			};
			expect(info.ignored, file).toBe(false);
			expect(info.inferredParser, file).not.toBeNull();
		}

		const check = run(['prettier', '--check', ...FORMATTED_FILES]);

		expect(check.status).toBe(0);
	}, 120_000);
});
