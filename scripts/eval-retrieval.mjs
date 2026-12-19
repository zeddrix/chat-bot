import { readFile } from 'node:fs/promises';
import { runRetrievalEvalCli } from '../dist/evals/index.js';

process.exitCode = await runRetrievalEvalCli(process.argv.slice(2), {
	out: (text) => console.log(text),
	err: (text) => console.error(text),
	readText: (path) => readFile(path, 'utf8')
});
