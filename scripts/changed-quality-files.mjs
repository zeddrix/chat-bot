#!/usr/bin/env node

import { existsSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FORMAT_EXTENSIONS = new Set([
	'.js',
	'.mjs',
	'.cjs',
	'.ts',
	'.mts',
	'.cts',
	'.svelte',
	'.json',
	'.md',
	'.yaml',
	'.yml'
]);
const LINT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.svelte']);
const USAGE = 'Usage: changed-quality-files.mjs <format|lint> [--fix|--list]';

function gitPaths(cwd, args) {
	const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		const detail = result.stderr.trim();
		throw new Error(detail || `git ${args.join(' ')} exited ${result.status ?? 'without status'}`);
	}
	return result.stdout.split('\0').filter(Boolean);
}

export function collectChangedFiles(cwd = process.cwd()) {
	const paths = new Set([
		...gitPaths(cwd, ['diff', '--name-only', '--diff-filter=d', '-z', '--']),
		...gitPaths(cwd, ['diff', '--cached', '--name-only', '--diff-filter=d', '-z', '--']),
		...gitPaths(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--'])
	]);

	return [...paths].filter((path) => existsSync(resolve(cwd, path))).sort();
}

export function runChangedQuality(mode, flag = '', cwd = process.cwd()) {
	const extensions = mode === 'format' ? FORMAT_EXTENSIONS : LINT_EXTENSIONS;
	const files = collectChangedFiles(cwd).filter((path) =>
		extensions.has(extname(path).toLowerCase())
	);

	if (flag === '--list') {
		for (const file of files) console.log(file);
		return 0;
	}
	if (files.length === 0) {
		console.log(`No changed files to ${mode}.`);
		return 0;
	}

	const toolArguments =
		mode === 'format'
			? ['exec', 'prettier', '--write', '--ignore-unknown', '--', ...files]
			: [
					'exec',
					'eslint',
					'--no-warn-ignored',
					...(flag === '--fix' ? ['--fix'] : []),
					'--',
					...files
				];
	const result = spawnSync('pnpm', toolArguments, { cwd, stdio: 'inherit' });
	if (result.error) throw result.error;
	return result.status ?? 1;
}

function main() {
	const [mode, flag = '', ...extra] = process.argv.slice(2);
	const validFlag = flag === '' || flag === '--list' || (flag === '--fix' && mode === 'lint');
	if (!['format', 'lint'].includes(mode) || extra.length > 0 || !validFlag) {
		console.error(USAGE);
		return 2;
	}

	try {
		return runChangedQuality(mode, flag);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	}
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
	process.exitCode = main();
}
