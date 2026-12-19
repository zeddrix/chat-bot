import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAnswerEvalCli } from '../dist/evals/index.js';

process.exitCode = await runAnswerEvalCli(process.argv.slice(2), {
	out: (text) => console.log(text),
	err: (text) => console.error(text),
	readText: (path) => readFile(path, 'utf8'),
	env: process.env,
	loadProvider: async (path) => {
		const loaded = await import(pathToFileURL(resolve(path)).href);
		return loaded.default;
	}
});
