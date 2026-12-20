import { compile } from 'svelte/compiler';
import { describe, expect, it, vi } from 'vitest';
import {
	commentCount,
	compileExamples,
	exampleFiles,
	readDoc,
	readPackageJson,
	repoFileExists
} from './docs-harness.js';

vi.setConfig({ testTimeout: 120_000 });

const ENTRIES = Object.keys(readPackageJson().exports);
const SPECIFIERS = ENTRIES.map((entry) =>
	entry === '.' ? '@zeddrix/chat-bot' : `@zeddrix/chat-bot/${entry.slice(2)}`
);
const ALLOWED_OTHER = new Set(['$env/static/private', '@supabase/supabase-js', 'node:fs/promises']);
const SVELTE_EXAMPLE = 'examples/stream-widget.svelte';

function importedModules(source: string): string[] {
	return [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1] ?? '');
}

describe('the examples folder', () => {
	it('given the examples tsconfig, when the examples are compiled with their own configuration, then there are no diagnostics', () => {
		const files = exampleFiles();

		expect(files).toStrictEqual(
			[
				'examples/ambient.d.ts',
				'examples/eval-runner.ts',
				'examples/limiters.ts',
				'examples/retrieval-and-providers.ts',
				'examples/sveltekit-route.ts',
				'examples/stream-store.ts',
				'examples/tools.ts'
			].sort()
		);
		expect(compileExamples()).toStrictEqual([]);
	});

	it('given every example file, when its imports are read, then each one is a public entry, a dev dependency, a node module or the app env module', () => {
		const files = [...exampleFiles(), SVELTE_EXAMPLE];
		const packageEntries = new Set<string>();

		for (const file of files) {
			for (const specifier of importedModules(readDoc(file))) {
				expect(SPECIFIERS.includes(specifier) || ALLOWED_OTHER.has(specifier)).toBe(true);
				if (specifier.startsWith('@zeddrix/chat-bot')) packageEntries.add(specifier);
			}
		}

		for (const required of [
			'@zeddrix/chat-bot/server',
			'@zeddrix/chat-bot/providers',
			'@zeddrix/chat-bot/retrieval',
			'@zeddrix/chat-bot/grounding',
			'@zeddrix/chat-bot/tools',
			'@zeddrix/chat-bot/limiters',
			'@zeddrix/chat-bot/evals',
			'@zeddrix/chat-bot/stream',
			'@zeddrix/chat-bot/core'
		]) {
			expect(packageEntries.has(required)).toBe(true);
		}
	});

	it('given the svelte example, when it is compiled with the svelte compiler, then it compiles without errors or warnings', () => {
		const source = readDoc(SVELTE_EXAMPLE);
		const result = compile(source, { filename: SVELTE_EXAMPLE });

		expect(source).toContain('StreamChatWidget');

		expect(result.warnings.map((warning) => warning.code)).toStrictEqual([]);
		expect(result.js.code.length).toBeGreaterThan(0);
	});

	it('given the example sources, when their tokens are scanned, then they hold no comments and no real key shapes', () => {
		expect(exampleFiles().length).toBeGreaterThanOrEqual(7);
		for (const file of exampleFiles()) {
			expect(commentCount(file)).toBe(0);
			expect(readDoc(file)).not.toMatch(/\b(?:gsk_|sk-|ghp_)[A-Za-z0-9_-]{16,}/);
		}
	});

	it('given the README, when it names the example files, then each named file exists and every example file is named', () => {
		const readme = readDoc('README.md');
		const files = [...exampleFiles(), SVELTE_EXAMPLE].filter(
			(file) => !file.endsWith('ambient.d.ts')
		);

		for (const file of files) {
			expect(repoFileExists(file)).toBe(true);
			expect(readme).toContain(file);
		}
		for (const match of readme.matchAll(/\]\((examples\/[A-Za-z0-9._-]+)\)/g)) {
			expect(repoFileExists(match[1] ?? '')).toBe(true);
		}
	});
});
