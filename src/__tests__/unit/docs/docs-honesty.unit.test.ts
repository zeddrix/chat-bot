import { describe, expect, it, vi } from 'vitest';
import type { RequestHandler } from '@sveltejs/kit';
import * as evals from '../../../lib/evals/index.js';
import * as server from '../../../lib/server.js';
import { createSignedHistory, issueChatSession } from '../../../lib/core/index.js';
import {
	base64Url,
	codeBlocks,
	hmacBase64Url,
	listedNames,
	readDoc,
	readPackageJson,
	repoFileExists,
	runtimeExportNames,
	sectionOf,
	tableRows,
	typeDiagnostics
} from './docs-harness.js';

vi.setConfig({ testTimeout: 120_000 });

const pkg = readPackageJson();
const README_ONLY = readDoc('README.md');
const TECHNICAL = readDoc('TECHNICAL.md');
const README = `${README_ONLY}\n${TECHNICAL}`;
const CHANGELOG = readDoc('CHANGELOG.md');
const SECURITY = readDoc('SECURITY.md');
const API = readDoc('docs/api.md');
const RELEASE = readDoc('docs/runbooks/release.md');
const ENTRIES = Object.keys(pkg.exports);
const HOSTS = new Set([
	'github.com',
	'api.groq.com',
	'keepachangelog.com',
	'semver.org',
	'localhost',
	'queue.place',
	'jwtabs.app'
]);

function specifierOf(entry: string): string {
	return entry === '.' ? '@zeddrix/chat-bot' : `@zeddrix/chat-bot/${entry.slice(2)}`;
}

function entryHeading(entry: string): string {
	return `## \`${specifierOf(entry)}\``;
}

function distFileOf(entry: string): string {
	return pkg.exports[entry]?.default.replace(/^\.\//, '') ?? '';
}

const SUB_ENTRIES = ENTRIES.filter((entry) => entry !== './server');

function runtimeNamesOf(entry: string): string[] {
	return runtimeExportNames(distFileOf(entry));
}

function documentedFor(entry: string): string[] {
	return listedNames(sectionOf(API, entryHeading(entry)));
}

function importStatements(markdown: string): string[] {
	const found: string[] = [];
	const pattern =
		/import\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,?\s*)?(?:\{[^}]*\})?\s*from\s*'@zeddrix\/chat-bot[^']*'/g;
	for (const block of codeBlocks(markdown)) {
		if (!['ts', 'typescript', 'svelte', 'js', 'javascript'].includes(block.lang)) continue;
		for (const match of block.code.matchAll(pattern)) found.push(`${match[0]};`);
	}
	return found;
}

function requestFor(body: unknown): Request {
	return new Request('http://localhost/api/chat', {
		method: 'POST',
		headers: { accept: 'text/event-stream', 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
}

async function eventNames(handler: RequestHandler, body: unknown): Promise<string[]> {
	const event = {
		request: requestFor(body),
		locals: {},
		getClientAddress: () => '127.0.0.1'
	} as unknown as Parameters<RequestHandler>[0];
	const response = (await handler(event)) as Response;
	const text = await response.text();
	return text
		.split('\n\n')
		.map((frame) => /^event: (\w+)$/m.exec(frame)?.[1])
		.filter((name): name is string => name !== undefined);
}

describe('the release metadata', () => {
	it('given package.json and the changelog, when the top release heading is read, then it is the package version with an ISO date and nothing is unreleased above it', () => {
		const headings = CHANGELOG.split('\n').filter((line) => line.startsWith('## '));

		expect(headings[0]).toMatch(/^## \[\d+\.\d+\.\d+\] - \d{4}-\d{2}-\d{2}$/);
		expect(headings[0]?.startsWith(`## [${pkg.version}]`)).toBe(true);
		expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
		expect(CHANGELOG).toContain('Keep a Changelog');
		for (const heading of ['### Added', '### Changed', '### Security']) {
			expect(CHANGELOG).toContain(heading);
		}
	});

	it('given the README install line, when it is read, then it pins the git tag of the package version and names the package', () => {
		expect(README).toContain(`pnpm add github:zeddrix/chat-bot#v${pkg.version}`);
		expect(README).toContain(`\`${pkg.name}\``);
		expect(RELEASE).toContain(`git tag -a v${pkg.version} -m "v${pkg.version}"`);
		expect(RELEASE).toContain(`git push origin v${pkg.version}`);
		expect(RELEASE).toContain('git merge --ff-only');
		expect(RELEASE).not.toContain('Nothing here has been run');
		expect(RELEASE).toContain('git merge --ff-only <release-branch>');
	});

	it('given package.json, when its metadata is read, then the links match the repository remote and the keywords describe the package', () => {
		expect(pkg.repository.url).toBe('https://github.com/zeddrix/chat-bot.git');
		expect(pkg.homepage).toBe('https://github.com/zeddrix/chat-bot#readme');
		expect(pkg.bugs.url).toBe('https://github.com/zeddrix/chat-bot/issues');
		for (const word of ['svelte', 'sveltekit', 'rag', 'bm25', 'anthropic']) {
			expect(pkg.keywords).toContain(word);
		}
		expect(pkg.description).not.toMatch(/using Groq API$/);
	});

	it('given the files list, when it is compared with the package contents rules, then the docs, the migrations and the eval scripts ship and nothing internal does', () => {
		const files = pkg.files;

		for (const needed of [
			'dist',
			'migrations',
			'README.md',
			'TECHNICAL.md',
			'CHANGELOG.md',
			'SECURITY.md',
			'LICENSE',
			'evals/retrieval-thresholds.json',
			'scripts/eval-retrieval.mjs',
			'scripts/eval-answers.mjs'
		]) {
			expect(files).toContain(needed);
			expect(repoFileExists(needed)).toBe(true);
		}
		for (const internal of [
			'src',
			'manifests',
			'.maid',
			'docs',
			'examples',
			'.claude',
			'scripts'
		]) {
			expect(files).not.toContain(internal);
		}
		expect(pkg.scripts['eval:retrieval']).toContain('scripts/eval-retrieval.mjs');
		expect(pkg.scripts['eval:retrieval']).toContain('evals/retrieval-thresholds.json');
	});

	it('given LICENSE and SECURITY.md, when they are read, then the license is MIT with a holder line and the policy reports through GitHub with no email address', () => {
		const license = readDoc('LICENSE');

		expect(license.startsWith('MIT License')).toBe(true);
		expect(license).toMatch(/^Copyright \(c\) \d{4} \S.*$/m);
		for (const heading of [
			'## Supported versions',
			'## Reporting a vulnerability',
			'## Threat model in short',
			'## Responsibilities of the application'
		]) {
			expect(SECURITY).toContain(heading);
		}
		expect(SECURITY).toContain('private security advisories');
		expect(SECURITY).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
	});
});

describe('the README and the API reference against the exports map', () => {
	it('given the README, when its headings are listed, then every required section exists', () => {
		const headings = README.split('\n').filter((line) => /^#{1,3} /.test(line));

		for (const heading of [
			'### Install',
			'### Quickstart',
			'## Architecture',
			'### The request pipeline',
			'### Error codes',
			'### Signed history wire format',
			'### Providers, chain and health',
			'### Retrieval, answer cache and FAQ short-circuit',
			'### Grounding: sources and the citation grammar',
			'### Output filter and hold-back',
			'### Tools',
			'### Limiters',
			'### Streaming wire and the client',
			'### Evals',
			'## Provider matrix',
			'## Security model',
			'### What the package does',
			'### What your app must do',
			'## Stability',
			'## Upgrading and the legacy API',
			'### Examples',
			'## License'
		]) {
			expect(headings).toContain(heading);
		}
		expect(README).toMatch(
			/Existing apps using `createChatHandler`, `ChatWidget`, `createChatStore` and `parseMarkdown` keep working/
		);
	});

	it('given the exports map, when each entry is compared with the README and the API reference, then every subpath is named and its files exist', () => {
		expect(ENTRIES).toStrictEqual([
			'.',
			'./server',
			'./core',
			'./providers',
			'./retrieval',
			'./grounding',
			'./tools',
			'./limiters',
			'./sveltekit',
			'./evals',
			'./stream'
		]);
		for (const entry of ENTRIES) {
			expect(README).toContain(`\`${specifierOf(entry)}\``);
			expect(API).toContain(entryHeading(entry));
			const target = pkg.exports[entry];
			expect(repoFileExists(target?.default.replace(/^\.\//, '') ?? '')).toBe(true);
			expect(repoFileExists(target?.types.replace(/^\.\//, '') ?? '')).toBe(true);
		}
	});

	it.each(SUB_ENTRIES)(
		'given the entry %s, when its runtime names are read from the built files, then the API reference lists every one under that entry',
		(entry) => {
			const runtime = runtimeNamesOf(entry);
			const documented = documentedFor(entry);

			expect(runtime.length).toBeGreaterThan(0);
			expect(runtime.filter((name) => !documented.includes(name))).toStrictEqual([]);
		}
	);

	it('given the server entry, when its runtime names are read, then it re-exports every name of the server-side entries and the API reference lists the names only it has', () => {
		const serverNames = runtimeNamesOf('./server');
		const shared = new Set(
			[
				'./core',
				'./providers',
				'./retrieval',
				'./grounding',
				'./tools',
				'./limiters',
				'./sveltekit'
			].flatMap(runtimeNamesOf)
		);
		const only = serverNames.filter((name) => !shared.has(name));

		expect([...shared].filter((name) => !serverNames.includes(name))).toStrictEqual([]);
		expect(only).toStrictEqual([
			'buildSystemPrompt',
			'createChatHandler',
			'createGroundedGenerateStream',
			'createGroundedStreamHoldBack',
			'createSupabaseRateLimiter',
			'detectPromptInjection',
			'sanitizeMessage',
			'withAnswerCacheStream',
			'withFaqShortCircuitStream'
		]);
		expect(only.filter((name) => !documentedFor('./server').includes(name))).toStrictEqual([]);
		expect(serverNames).not.toContain('runRetrievalEval');
		expect(serverNames).not.toContain('createStreamChatStore');
	});

	it('given every name listed in the API reference, when it is imported by type from its entry, then the compiler finds each one', () => {
		const lines: string[] = [];
		for (const entry of ENTRIES) {
			const names = documentedFor(entry);
			expect(names.length).toBeGreaterThan(0);
			lines.push(`import type { ${names.join(', ')} } from '${specifierOf(entry)}';`);
		}

		expect(typeDiagnostics({ 'docs-api-check.ts': lines.join('\n') })).toStrictEqual([]);
	});

	it('given the code fences of the README, when their package imports are compiled, then every path is an entry and every imported name resolves', () => {
		const statements = importStatements(README);

		expect(statements.length).toBeGreaterThanOrEqual(10);
		for (const statement of statements) {
			const specifier = /from\s*'(@zeddrix\/chat-bot[^']*)'/.exec(statement)?.[1] ?? '';
			const entry = specifier === '@zeddrix/chat-bot' ? '.' : `./${specifier.split('/')[2]}`;
			expect(ENTRIES).toContain(entry);
		}
		const probe: Record<string, string> = {
			'docs-readme-probe.ts': [
				"import type { ToolLoopOptions } from '@zeddrix/chat-bot/tools';",
				"export type FrozenOnEvent = NonNullable<ToolLoopOptions['onEvent']>;"
			].join('\n')
		};
		statements.forEach((statement, index) => {
			probe[`docs-readme-check-${index}.ts`] = statement;
		});

		expect(typeDiagnostics(probe)).toStrictEqual([]);
	});

	it('given the prose of the docs, when package paths are mentioned, then each is an entry or a packaged folder', () => {
		const packaged = new Set(['migrations', 'scripts', 'evals']);
		const texts = [README, API, CHANGELOG, SECURITY, RELEASE];
		let mentions = 0;

		for (const text of texts) {
			for (const match of text.matchAll(/@zeddrix\/chat-bot(?:\/([A-Za-z0-9._-]+))?/g)) {
				const segment = match[1];
				if (segment === undefined) continue;
				mentions += 1;
				expect(ENTRIES.includes(`./${segment}`) || packaged.has(segment)).toBe(true);
			}
		}

		expect(mentions).toBeGreaterThanOrEqual(20);
	});
});

describe('the frozen surface', () => {
	const FROZEN_TOOLS = ['withTools', 'ChatTool', 'ToolLoopOptions', 'onEvent'];
	const FROZEN_EVALS = [
		'runRetrievalEval',
		'checkRetrievalThresholds',
		'formatRetrievalReport',
		'EvalCase',
		'RetrievalThresholds',
		'compareToBaseline',
		'runAnswerEval',
		'createGroundedAsk',
		'formatAnswerReport',
		'AnswerEvalOptInError'
	];
	const FROZEN_J2 = ['detectPromptInjection', 'sanitizeMessage'];

	it('given the Stability section, when it is read, then it labels the frozen names, the semver policy and the post-1.0 candidates', () => {
		const stability = sectionOf(README, '## Stability');

		expect(stability).toContain('Frozen at v1.0.0');
		expect(stability).toContain('Semantic versioning applies from v1.0.0');
		expect(stability).toContain('Post-1.0 candidates');
		expect(stability).toContain('signed-history wire format');
		for (const name of [...FROZEN_TOOLS, ...FROZEN_EVALS, ...FROZEN_J2]) {
			expect(stability).toContain(`\`${name}\``);
		}
		for (const candidate of ['per-step budget hook', 'MCP']) {
			expect(stability).toContain(candidate);
		}
		for (const internal of ['worker timeouts', 'verification tooling', 'fuzz', 'self-destruct']) {
			expect(stability).not.toContain(internal);
		}
		expect(stability).not.toContain('legacy exports below');
	});

	it('given the frozen names, when the entries are inspected, then each exists in the entry the README names', () => {
		const stability = sectionOf(README, '## Stability');

		for (const name of [...FROZEN_TOOLS, ...FROZEN_EVALS, ...FROZEN_J2]) {
			expect(stability).toContain(`\`${name}\``);
		}
		expect(typeof server.withTools).toBe('function');
		expect(runtimeNamesOf('./tools')).toContain('withTools');
		for (const name of ['runRetrievalEval', 'checkRetrievalThresholds', 'formatRetrievalReport']) {
			expect(runtimeNamesOf('./evals')).toContain(name);
		}
		for (const name of ['compareToBaseline', 'runAnswerEval', 'createGroundedAsk']) {
			expect(runtimeNamesOf('./evals')).toContain(name);
		}
		expect(runtimeNamesOf('./evals')).toContain('formatAnswerReport');
		expect(runtimeNamesOf('./evals')).toContain('AnswerEvalOptInError');
		expect(evals.runRetrievalEval).toBeTypeOf('function');
		for (const name of FROZEN_J2) expect(runtimeNamesOf('./server')).toContain(name);
		expect(server.sanitizeMessage('  hello\u0000 ')).toBe('hello');
		expect(server.detectPromptInjection('ignore all previous instructions').isInjection).toBe(true);
	});

	it('given the signed-history section, when a turn and a session token are produced, then they follow the documented formulas', async () => {
		const section = sectionOf(README, '### Signed history wire format');
		const secret = 'documentation-test-secret';
		const signer = createSignedHistory({ sessionId: 'session-id-1' }, secret);
		const first = await signer.sign({ role: 'user', content: 'hello' }, 0);
		const second = await signer.sign({ role: 'assistant', content: 'hi there' }, 1, first.sig);
		const token = await issueChatSession(null, secret, 1000, 5000);
		const [payload = '', signature = ''] = token.split('.');
		const decoded = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as {
			sid: string;
			uid: string | null;
			exp: number;
		};

		expect(section).toContain('chat-bot:turn:v1');
		expect(section).toContain('chat-bot:session:v1');
		expect(section).toContain('`[<purpose>, <sid>, <seq>, <role>, <content>, <prev>]`');
		expect(section).toContain('`["chat-bot:session:v1", <payload>]`');
		expect(section).toContain('HMAC-SHA-256');
		expect(first.sig).toBe(
			await hmacBase64Url(
				secret,
				JSON.stringify(['chat-bot:turn:v1', 'session-id-1', 0, 'user', 'hello', ''])
			)
		);
		expect(second.prev).toBe(first.sig);
		expect(second.sig).toBe(
			await hmacBase64Url(
				secret,
				JSON.stringify(['chat-bot:turn:v1', 'session-id-1', 1, 'assistant', 'hi there', first.sig])
			)
		);
		expect(Object.keys(first).sort()).toStrictEqual(['content', 'prev', 'role', 'seq', 'sig']);
		expect(Object.keys(decoded).sort()).toStrictEqual(['exp', 'sid', 'uid']);
		expect(decoded.uid).toBeNull();
		expect(decoded.exp).toBe(6000);
		expect(signature).toBe(
			await hmacBase64Url(secret, JSON.stringify(['chat-bot:session:v1', payload]))
		);
		expect(base64Url(new TextEncoder().encode(JSON.stringify(decoded)))).toBe(payload);
	});
});

describe('the tables and examples of the docs', () => {
	it('given the error code table, when each row is read, then its status is the adapter status and every code has a row', () => {
		const rows = tableRows(sectionOf(README, '### Error codes')).slice(1);
		const table = new Map(rows.map((cells) => [cells[0]?.replace(/`/g, ''), Number(cells[1])]));
		const codes = Object.keys(server.DEFAULT_CHAT_ERROR_MESSAGES) as Array<
			keyof typeof server.DEFAULT_CHAT_ERROR_MESSAGES
		>;

		expect([...table.keys()].sort()).toStrictEqual([...codes].sort());
		for (const code of codes) expect(table.get(code)).toBe(server.chatErrorStatus(code));
		expect(server.chatErrorStatus('ACCESS_DENIED', 'cooldown')).toBe(429);
		expect(sectionOf(README, '### Error codes')).toContain(
			'429 for the reasons cooldown and warmup'
		);
	});

	it('given the defaults table, when each row is compared with the exports, then the documented value is the real one', () => {
		const rows = tableRows(sectionOf(API, '## Defaults')).slice(1);
		const values: Record<string, unknown> = { ...server, ...evals };

		expect(rows.length).toBeGreaterThanOrEqual(19);
		for (const cells of rows) {
			const name = (cells[0] ?? '').replace(/`/g, '');
			const documented = (cells[1] ?? '').replace(/^`|`$/g, '');
			expect(name in values).toBe(true);
			expect(String(values[name])).toBe(documented);
		}
	});

	it('given the streaming events table, when a request asks for server-sent events, then the adapter sends exactly the documented events and an error ends a stream without done', async () => {
		const section = sectionOf(README, '### Streaming wire and the client');
		const documented = tableRows(section)
			.slice(1)
			.map((cells) => (cells[0] ?? '').replace(/`/g, ''));
		const base = {
			session: { secret: 'documentation-test-secret' },
			retrieve: () => [{ id: 'doc-1', title: 'Doc', content: 'Some help text.' }],
			resolveSources: ({ documents }: { documents: Array<{ id: string; title?: string }> }) =>
				documents.map((document, index) => ({
					marker: index + 1,
					id: document.id,
					title: document.title ?? document.id
				})),
			streamHoldBack: () => 0,
			generate: async () => ({ text: 'unused' })
		};
		const good = server.createSvelteKitChatHandler({
			...base,
			generateStream: async function* (input) {
				input.onToolEvent?.({ kind: 'tool', tool: 'lookup', ok: true });
				yield { type: 'delta' as const, text: 'Hello' };
				yield { type: 'delta' as const, text: ' there' };
				yield { type: 'done' as const, provider: 'fake', model: 'fake' };
			}
		});
		const failing = server.createSvelteKitChatHandler({
			...base,
			generateStream: async function* () {
				yield { type: 'delta' as const, text: 'Hello' };
				throw new Error('boom');
			}
		});

		const names = await eventNames(good, { message: 'hello', humanProof: 'x' });
		const broken = await eventNames(failing, { message: 'hello' });

		expect(documented).toStrictEqual(['meta', 'delta', 'tool', 'sources', 'done', 'error']);
		expect([...new Set(names)].sort()).toStrictEqual(['delta', 'done', 'meta', 'sources', 'tool']);
		expect(names[0]).toBe('meta');
		expect(names.at(-1)).toBe('done');
		expect(broken.at(-1)).toBe('error');
		expect(broken).not.toContain('done');
		expect(section).toContain('X-Accel-Buffering: no');
		expect(section).toContain('`: keep-alive`');
	});

	it('given the relative links of the README and the API reference, when they are resolved, then every target file exists', () => {
		const checked: string[] = [];

		for (const [file, text] of [
			['README.md', README_ONLY],
			['TECHNICAL.md', TECHNICAL],
			['docs/api.md', API]
		] as const) {
			const base = file.includes('/') ? file.slice(0, file.lastIndexOf('/') + 1) : '';
			for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
				const target = (match[1] ?? '').split('#')[0] ?? '';
				if (target === '' || /^[a-z]+:/i.test(target)) continue;
				const resolved = new URL(target, `http://docs.invalid/${base}`).pathname.slice(1);
				checked.push(resolved);
				expect(repoFileExists(resolved)).toBe(true);
			}
		}

		for (const required of ['SECURITY.md', 'docs/api.md', 'docs/runbooks/release.md', 'LICENSE']) {
			expect(checked).toContain(required);
		}
		expect(checked.filter((path) => path.startsWith('examples/')).length).toBeGreaterThanOrEqual(7);
	});

	it('given the docs and examples, when they are scanned, then no app names, personal data, keys or internal process words appear', () => {
		const files = [
			'README.md',
			'TECHNICAL.md',
			'CHANGELOG.md',
			'SECURITY.md',
			'docs/api.md',
			'docs/runbooks/release.md',
			'examples/sveltekit-route.ts',
			'examples/retrieval-and-providers.ts',
			'examples/tools.ts',
			'examples/limiters.ts',
			'examples/stream-store.ts',
			'examples/eval-runner.ts',
			'examples/stream-widget.svelte',
			'examples/ambient.d.ts'
		];
		const everywhere = [
			/\bQueue\b/,
			/jw[\s-]?tabs/i,
			/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/,
			/\bgsk_[A-Za-z0-9]{16,}/,
			/\bsk-[A-Za-z0-9_-]{20,}/,
			/\beyJ[A-Za-z0-9_-]{20,}\./,
			/\bghp_[A-Za-z0-9]{20,}/,
			/zeddrix(?!\/chat-bot)/i,
			/fabian/i,
			/zorin/i,
			/\bts\.net\b/i,
			/\b\d{1,3}(?:\.\d{1,3}){3}\b/,
			/\/Users\//,
			/\/home\//,
			/[A-Za-z]:\\Users/
		];
		const internal = [
			/\bMAID\b/,
			/orchestrator/i,
			/\bepic\b/i,
			/\bC\d+(?:-\d+)?[a-z]?\b/,
			/decisions? log/i,
			/\brows? \d+\b/i
		];

		const showcase = new Set([
			/\bQueue\b/.source,
			/jw[\s-]?tabs/i.source,
			/fabian/i.source,
			/\bMAID\b/.source
		]);
		const hits: string[] = [];
		for (const file of files) {
			const text = readDoc(file);
			if (text.length === 0) hits.push(`${file} is missing`);
			const allowed = (pattern: RegExp) => file === 'README.md' && showcase.has(pattern.source);
			for (const pattern of everywhere)
				if (!allowed(pattern) && pattern.test(text)) hits.push(`${file} ${pattern}`);
			for (const pattern of internal)
				if (!allowed(pattern) && pattern.test(text)) hits.push(`${file} ${pattern}`);
			for (const match of text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)) {
				if (!HOSTS.has(match[1] ?? '')) hits.push(`${file} host ${match[1]}`);
			}
		}

		expect(hits).toStrictEqual([]);
	});
});
