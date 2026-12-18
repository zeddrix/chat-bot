import { execFileSync, spawnSync } from 'node:child_process';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = resolve(import.meta.dirname, '../../../..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const readJson = (path: string) => JSON.parse(read(path)) as Record<string, unknown>;

const MAID_SKILLS = [
	'maid-auditor',
	'maid-evolver',
	'maid-implement-draft',
	'maid-implementation-review',
	'maid-implementer',
	'maid-incident-logger',
	'maid-outcome-enrich',
	'maid-plan-review',
	'maid-planner',
	'maid-run-review'
];

const REQUIRED_SCRIPTS = [
	'test',
	'test:unit',
	'lint',
	'lint:changed',
	'format',
	'format:changed',
	'check',
	'quality:changed',
	'quality',
	'package'
];

interface WorkflowStep {
	run?: string;
	uses?: string;
	with?: Record<string, unknown>;
}

interface Workflow {
	on: Record<string, unknown>;
	jobs: Record<string, { steps: WorkflowStep[] }>;
}

const scratchDirs: string[] = [];
const makeScratch = () => {
	const dir = mkdtempSync(join(tmpdir(), 'chat-bot-f1-'));
	scratchDirs.push(dir);
	return dir;
};

afterEach(() => {
	while (scratchDirs.length > 0) {
		const dir = scratchDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
		cwd,
		encoding: 'utf8'
	});

describe('MAID bootstrap', () => {
	it('given the repo, when ./scripts/maid --version runs, then it executes the pinned 2.29.1 runner', () => {
		const wrapper = read('scripts/maid');
		const isExecutable = (statSync(join(ROOT, 'scripts/maid')).mode & 0o111) !== 0;
		const result = spawnSync('./scripts/maid', ['--version'], { cwd: ROOT, encoding: 'utf8' });

		expect(isExecutable).toBe(true);
		expect(wrapper).toContain('maid-runner[all]==2.29.1');
		expect(result.status).toBe(0);
		expect(result.stdout.trim()).toBe('maid 2.29.1');
	}, 60_000);

	it('given the repo, when .maidrc.yaml is parsed, then it points at manifests/ with schema 2', () => {
		const rc = parse(read('.maidrc.yaml')) as Record<string, unknown>;

		expect(rc.manifest_dir).toBe('manifests/');
		expect(rc.schema_version).toBe(2);
		expect(existsSync(join(ROOT, 'manifests/drafts/v1-rag.epic.yaml'))).toBe(true);
	});

	it('given package.json, when its scripts are read, then every required script exists and quality composes the gates', () => {
		const scripts = readJson('package.json').scripts as Record<string, string>;

		for (const name of REQUIRED_SCRIPTS) {
			expect(scripts[name], `missing script ${name}`).toBeTruthy();
		}
		expect(scripts['quality:changed']).toContain('format:changed');
		expect(scripts['quality:changed']).toContain('lint:changed');
		expect(scripts.quality.split('&&').map((part) => part.trim())).toEqual([
			'pnpm format:check',
			'pnpm lint',
			'pnpm check',
			'pnpm test'
		]);
		expect(scripts.test).toContain('vitest');
		expect(scripts.package).toContain('svelte-package');
		expect(Object.keys(scripts).filter((name) => name.startsWith('maid'))).toEqual([]);
	});

	it('given package.json, when peer and dev dependencies are read, then svelte 4 and 5 are both supported and vitest is installed', () => {
		const pkg = readJson('package.json');
		const peers = pkg.peerDependencies as Record<string, string>;
		const dev = pkg.devDependencies as Record<string, string>;

		expect(peers.svelte).toBe('^4.0.0 || ^5.0.0');
		expect(dev.vitest).toBeTruthy();
		expect(dev.eslint).toMatch(/\^9/);
		expect(pkg.packageManager).toMatch(/^pnpm@\d+/);
	});

	it('given the repo, when git is asked about the lockfile, then pnpm-lock.yaml exists and is not ignored', () => {
		expect(existsSync(join(ROOT, 'pnpm-lock.yaml'))).toBe(true);
		const ignored = spawnSync('git', ['check-ignore', '-q', 'pnpm-lock.yaml'], { cwd: ROOT });

		expect(ignored.status).toBe(1);
	});

	it('given the CI workflow, when parsed, then it installs uv and pnpm, installs frozen, and runs lint, check, test and package on LTS node', () => {
		const workflow = parse(read('.github/workflows/ci.yml')) as Workflow;
		const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
		const commands = steps.map((step) => step.run?.trim()).filter(Boolean);
		const nodeSetup = steps.find((step) => step.uses?.startsWith('actions/setup-node'));
		const uvIndex = steps.findIndex((step) => step.uses?.startsWith('astral-sh/setup-uv'));
		const testIndex = steps.findIndex((step) => step.run?.trim() === 'pnpm test');

		expect(Object.keys(workflow.on)).toEqual(expect.arrayContaining(['push', 'pull_request']));
		expect(commands).toEqual(
			expect.arrayContaining([
				'pnpm install --frozen-lockfile',
				'pnpm lint',
				'pnpm check',
				'pnpm test',
				'pnpm package'
			])
		);
		expect(commands.indexOf('pnpm install --frozen-lockfile')).toBeLessThan(
			commands.indexOf('pnpm lint')
		);
		expect(nodeSetup?.with?.['node-version']).toBe('lts/*');
		expect(steps.some((step) => step.uses?.startsWith('pnpm/action-setup'))).toBe(true);
		expect(uvIndex).toBeGreaterThanOrEqual(0);
		expect(uvIndex).toBeLessThan(testIndex);
	});

	it('given .claude, when listed, then the ten MAID skills, the orchestrator and both agents are real committed files', () => {
		for (const skill of [...MAID_SKILLS, 'epic-orchestrator']) {
			const path = join(ROOT, '.claude/skills', skill, 'SKILL.md');
			expect(existsSync(path), `missing ${skill}`).toBe(true);
			expect(read(`.claude/skills/${skill}/SKILL.md`)).toMatch(/^---\nname: /);
			expect(lstatSync(path).isSymbolicLink()).toBe(false);
			expect(lstatSync(join(ROOT, '.claude/skills', skill)).isSymbolicLink()).toBe(false);
		}
		for (const agent of ['maid-child-implementer', 'maid-reviewer']) {
			expect(read(`.claude/agents/${agent}.md`)).toContain(`name: ${agent}`);
			expect(lstatSync(join(ROOT, `.claude/agents/${agent}.md`)).isSymbolicLink()).toBe(false);
		}
		const tracked = spawnSync(
			'git',
			['check-ignore', '-q', '.claude/skills/epic-orchestrator/SKILL.md'],
			{
				cwd: ROOT
			}
		);
		expect(tracked.status).toBe(1);
	});

	it('given the adapted orchestrator and agents, when read, then they carry no JW Tabs lane specifics but keep the epic loop rules', () => {
		const files = [
			'.claude/skills/epic-orchestrator/SKILL.md',
			'.claude/agents/maid-child-implementer.md',
			'.claude/agents/maid-reviewer.md'
		].map(read);
		const all = files.join('\n');

		for (const jwSpecific of [
			/supabase/i,
			/\b4030\b/,
			/\b3001\b/,
			/\bPWA\b/,
			/playwright/i,
			/mockup/i,
			/What's New/i,
			/release:prepare/,
			/alphatab/i,
			/pnpm test:e2e/,
			/\.env\.test/
		]) {
			expect(all).not.toMatch(jwSpecific);
		}
		const orchestrator = files[0];
		expect(orchestrator).toContain('maid-baseline-2026-12');
		expect(orchestrator).toContain('--file-tracking-scope task --plan-lock-scope task');
		expect(orchestrator).toMatch(/owner approval/i);
		expect(orchestrator).toMatch(/opus/i);
		expect(orchestrator).toMatch(/4th implementation review/);
		expect(orchestrator).toMatch(/git worktree/);
	});

	it('given docs/agent, when the workflow and checklist are read, then they name the scripts, gates, baseline and stop rules', () => {
		const workflow = read('docs/agent/maid-workflow.md');
		const checklist = read('docs/agent/maid-child-checklist.md');

		for (const doc of [workflow, checklist]) {
			expect(doc).toContain('./scripts/maid');
			expect(doc).toContain('pnpm quality:changed');
			expect(doc).toContain('maid-baseline-2026-12');
			expect(doc).not.toMatch(/supabase|mockup|playwright|PWA/i);
		}
		expect(workflow).toContain('manifests/drafts/');
		expect(workflow).toContain('pnpm check');
		expect(workflow).toContain('pnpm quality');
		expect(checklist).toContain('plan revise');
		expect(checklist).toMatch(/Budgets and stop rules/);
		expect(checklist).toMatch(/Review scope fence/);
	});

	it('given CLAUDE.md, when read, then it states the package rules and points at the MAID workflow', () => {
		const claude = read('CLAUDE.md');

		expect(claude).toContain('docs/agent/maid-workflow.md');
		expect(claude).toContain('docs/agent/maid-child-checklist.md');
		expect(claude).toMatch(/Svelte 4 syntax/);
		expect(claude).toMatch(/mechanisms and hooks/);
		expect(claude).toMatch(/never push `?main`?/i);
		expect(claude).toContain('Co-Authored-By: Claude');
		expect(claude).toContain('createChatHandler');
	});

	it('given a git repo with edits, when changed-quality-files lists lint targets, then it returns changed and untracked code files only', () => {
		const dir = makeScratch();
		git(dir, 'init', '-q');
		mkdirSync(join(dir, 'src'));
		execFileSync(
			'sh',
			['-c', 'echo "const a = 1;" > src/kept.ts; echo "x" > src/gone.ts; echo "# t" > README.md'],
			{ cwd: dir }
		);
		git(dir, 'add', '.');
		git(dir, 'commit', '-q', '-m', 'init');
		execFileSync(
			'sh',
			[
				'-c',
				'echo "const b = 2;" >> src/kept.ts; rm src/gone.ts; echo "const c = 3;" > src/new.ts; echo "<p/>" > src/Widget.svelte; echo bin > src/pic.png; echo "# t2" >> README.md'
			],
			{ cwd: dir }
		);

		const script = join(ROOT, 'scripts/changed-quality-files.mjs');
		const lint = execFileSync('node', [script, 'lint', '--list'], { cwd: dir, encoding: 'utf8' });
		const format = execFileSync('node', [script, 'format', '--list'], {
			cwd: dir,
			encoding: 'utf8'
		});

		expect(lint.trim().split('\n')).toEqual(['src/Widget.svelte', 'src/kept.ts', 'src/new.ts']);
		expect(format.trim().split('\n')).toEqual([
			'README.md',
			'src/Widget.svelte',
			'src/kept.ts',
			'src/new.ts'
		]);
	});

	it('given a clean git repo, when changed-quality-files runs, then it reports nothing to do and exits 0', () => {
		const dir = makeScratch();
		git(dir, 'init', '-q');
		execFileSync('sh', ['-c', 'echo "const a = 1;" > a.ts'], { cwd: dir });
		git(dir, 'add', '.');
		git(dir, 'commit', '-q', '-m', 'init');

		const script = join(ROOT, 'scripts/changed-quality-files.mjs');
		const result = spawnSync('node', [script, 'lint'], { cwd: dir, encoding: 'utf8' });

		expect(result.status).toBe(0);
		expect(result.stdout).toContain('No changed files to lint.');
	});

	it('given an unknown mode, when changed-quality-files runs, then it exits 2 with usage', () => {
		const script = join(ROOT, 'scripts/changed-quality-files.mjs');
		const result = spawnSync('node', [script, 'bogus'], { cwd: ROOT, encoding: 'utf8' });

		expect(result.status).toBe(2);
		expect(result.stderr).toContain('Usage: changed-quality-files.mjs');
	});

	it('given the eslint config, when a file with an explicit any is linted, then the run fails on no-explicit-any', () => {
		const result = spawnSync(
			'pnpm',
			['exec', 'eslint', '--stdin', '--stdin-filename', 'src/lib/probe.ts'],
			{ cwd: ROOT, encoding: 'utf8', input: 'export const value: any = 1;\n' }
		);

		expect(result.status).toBe(1);
		expect(result.stdout).toContain('@typescript-eslint/no-explicit-any');
	}, 60_000);

	it('given the eslint config, when a svelte file with a type annotation is linted, then it parses without errors', () => {
		const source = '<script lang="ts">\n\texport let label: string;\n</script>\n\n<p>{label}</p>\n';
		const result = spawnSync(
			'pnpm',
			['exec', 'eslint', '--stdin', '--stdin-filename', 'src/lib/components/Probe.svelte'],
			{ cwd: ROOT, encoding: 'utf8', input: source }
		);

		expect(result.status).toBe(0);
	}, 60_000);

	it('given the vitest config, when a test imports through $lib, then the alias resolves to src/lib', async () => {
		const security = await import('$lib/server/security.js');

		expect(security.sanitizeMessage('  hello  ')).toBe('hello');
		expect(typeof security.detectPromptInjection).toBe('function');
	});
});
