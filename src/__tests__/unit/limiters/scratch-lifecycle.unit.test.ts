import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	assertDockerEndpoint,
	assertScratchImage,
	scratchRunArgs,
	startScratchPostgres,
	type ScratchStartOptions
} from '../../integration/limiters/scratch-postgres.js';

const FAKE_DOCKER = `#!/bin/sh
printf '%s\\t' "$@" >> "$FAKE_DOCKER_LOG"
printf '\\n' >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) echo "\${FAKE_DOCKER_ENDPOINT:-unix:///fake/docker.sock}"; exit 0;;
  info) echo 27; exit 0;;
  image) exit 0;;
  pull) exit 0;;
  run)
    if [ "$FAKE_DOCKER_MODE" = run-fails ]; then exit 1; fi
    echo fakeid; exit 0;;
  logs)
    if [ "$FAKE_DOCKER_MODE" = never-ready ]; then echo starting; exit 0; fi
    echo "database system is ready to accept connections"
    echo "database system is ready to accept connections"
    exit 0;;
  exec)
    case "$*" in
      *pg_isready*) exit 0;;
      *) cat > /dev/null; echo 1; exit 0;;
    esac;;
  rm) exit 0;;
esac
exit 0
`;
const NAME = /^cbpg-[0-9a-f]{16}$/;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const FAST: ScratchStartOptions = { readyAttempts: 3, pollMs: 1 };

let dir: string;
let log: string;
const saved: Record<string, string | undefined> = {};
const KEYS = [
	'PATH',
	'FAKE_DOCKER_LOG',
	'FAKE_DOCKER_MODE',
	'FAKE_DOCKER_ENDPOINT',
	'DOCKER_HOST',
	'CHAT_BOT_PG_IMAGE'
];

function calls(): string[][] {
	return readFileSync(log, 'utf8')
		.split('\n')
		.filter((line) => line.length > 0)
		.map((line) => line.split('\t').filter((part, index, all) => index < all.length - 1 || part));
}

function verbs(): string[] {
	return calls().map((call) => call[0]);
}

function counts(): Record<string, number> {
	const result: Record<string, number> = { exit: process.listenerCount('exit') };
	for (const signal of SIGNALS) result[signal] = process.listenerCount(signal);
	return result;
}

beforeEach(() => {
	for (const key of KEYS) saved[key] = process.env[key];
	dir = mkdtempSync(join(tmpdir(), 'cbpg-fake-'));
	log = join(dir, 'calls.log');
	writeFileSync(log, '');
	writeFileSync(join(dir, 'docker'), FAKE_DOCKER);
	chmodSync(join(dir, 'docker'), 0o755);
	process.env.PATH = `${dir}${delimiter}${saved.PATH ?? ''}`;
	process.env.FAKE_DOCKER_LOG = log;
	process.env.FAKE_DOCKER_MODE = 'ok';
	delete process.env.FAKE_DOCKER_ENDPOINT;
	delete process.env.DOCKER_HOST;
	delete process.env.CHAT_BOT_PG_IMAGE;
});

afterEach(() => {
	for (const key of KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
	rmSync(dir, { recursive: true, force: true });
});

describe('scratchRunArgs', () => {
	const NAME_OK = 'cbpg-0123456789abcdef';
	const args = scratchRunArgs(NAME_OK, 'postgres:17', 'pw');

	it('given a name and image, when the run arguments are built, then the container is detached, removed on exit, networkless, on tmpfs, labelled and named', () => {
		expect(args[0]).toBe('run');
		expect(args).toContain('--rm');
		expect(args).toContain('-d');
		expect(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2)).toEqual([
			'--network',
			'none'
		]);
		expect(args.filter((arg) => arg === '--network')).toHaveLength(1);
		expect(args[args.indexOf('--name') + 1]).toBe(NAME_OK);
		expect(args[args.indexOf('--tmpfs') + 1]).toMatch(/^\/var\/lib\/postgresql\/data:/);
		expect(args).toContain('cbpg-scratch=1');
		expect(args).toContain('--memory');
	});

	it('given the run arguments, when they are scanned, then nothing publishes a port, mounts a volume or widens privileges', () => {
		const forbidden = [
			'-p',
			'--publish',
			'-P',
			'--publish-all',
			'-v',
			'--volume',
			'--mount',
			'--privileged',
			'--pid',
			'--ipc',
			'--cap-add',
			'--device',
			'--net',
			'--userns',
			'--uts'
		];

		for (const flag of forbidden) expect(args, flag).not.toContain(flag);
		expect(args.some((arg) => /^(-p|--publish|--volume|--mount)=/.test(arg))).toBe(false);
		expect(args.some((arg) => /^--net(work)?=/.test(arg))).toBe(false);
		expect(args.some((arg) => /^-[a-zA-Z]*[pPv]\d*:/.test(arg))).toBe(false);
		expect(args.filter((arg) => /^\d+:\d+$/.test(arg))).toEqual([]);
	});

	it('given the run arguments, when the entrypoint is read, then the self destruct and the image come before the server arguments', () => {
		const script = args[args.indexOf('-c') + 1];

		expect(script).toBe('sleep 1800 && kill -INT 1 & exec docker-entrypoint.sh "$@"');
		expect(args[args.indexOf('--entrypoint') + 1]).toBe('sh');
		expect(args.indexOf('postgres:17')).toBeLessThan(args.indexOf('-c'));
		expect(args).toContain('POSTGRES_PASSWORD=pw');
	});

	it('given a name that is not a test-created name, when the arguments are built, then it throws', () => {
		for (const bad of [
			'',
			'postgres',
			'supabase_db_queue',
			'cbpg-xyz',
			'CBPG-0123456789ABCDEF',
			'-v'
		]) {
			expect(() => scratchRunArgs(bad, 'postgres:17', 'pw'), bad).toThrow(/refusing to start/);
		}
	});

	it('given an image name, when it is validated, then plain references pass and anything that could become a flag or shell text is refused', () => {
		for (const ok of [
			'postgres:17',
			'public.ecr.aws/supabase/postgres:15.20.0.004',
			'a/b@sha256:abc',
			'pg_x-1'
		]) {
			expect(() => assertScratchImage(ok), ok).not.toThrow();
		}
		for (const bad of [
			'',
			'-v',
			'--privileged',
			'-p',
			'x y',
			'x;rm',
			'Postgres',
			'/abs',
			'a'.repeat(201),
			'x\ny'
		]) {
			expect(() => assertScratchImage(bad), bad).toThrow(/refusing to start/);
			expect(() => scratchRunArgs('cbpg-0123456789abcdef', bad, 'pw'), bad).toThrow();
		}
	});

	it('given a docker endpoint, when it is validated, then only a unix socket passes', () => {
		expect(() => assertDockerEndpoint('unix:///var/run/docker.sock')).not.toThrow();
		for (const bad of ['tcp://10.0.0.5:2375', 'ssh://host', '', 'npipe:////./pipe/docker_engine']) {
			expect(() => assertDockerEndpoint(bad), bad).toThrow(/not a local unix socket/);
		}
	});
});

describe('startScratchPostgres lifecycle with a fake docker', () => {
	it('given a run that fails, when the scratch database starts, then it rejects, removes the container it named and leaves no listeners', async () => {
		process.env.FAKE_DOCKER_MODE = 'run-fails';
		const before = counts();

		await expect(startScratchPostgres(FAST)).rejects.toThrow();

		const all = calls();
		const run = all.find((call) => call[0] === 'run');
		const removal = all.find((call) => call[0] === 'rm');
		expect(run).toBeDefined();
		expect(removal).toEqual(['rm', '-f', '-v', run?.[run.indexOf('--name') + 1]]);
		expect(removal?.[3]).toMatch(NAME);
		expect(counts()).toEqual(before);
	});

	it('given a container that never becomes ready, when the scratch database starts, then it rejects after the bounded attempts, removes the container and leaves no listeners', async () => {
		process.env.FAKE_DOCKER_MODE = 'never-ready';
		const before = counts();

		await expect(startScratchPostgres(FAST)).rejects.toThrow(/did not become ready/);

		const all = calls();
		const run = all.find((call) => call[0] === 'run');
		const name = run?.[(run?.indexOf('--name') ?? 0) + 1];
		expect(all.filter((call) => call[0] === 'logs')).toHaveLength(3);
		expect(all.filter((call) => call[0] === 'rm')).toEqual([['rm', '-f', '-v', name]]);
		expect(all.filter((call) => call[0] === 'exec')).toEqual([]);
		expect(counts()).toEqual(before);
	});

	it('given a running scratch database, when it is used and stopped twice, then every exec, logs and rm targets the created name, the second stop is a no-op and the listeners are back', async () => {
		const before = counts();

		const db = await startScratchPostgres(FAST);
		const during = counts();
		const lines = await db.psql('select 1;', { role: 'service_role', vars: { p_x: '1' } });
		await db.stop();
		await db.stop();

		const all = calls();
		const run = all.find((call) => call[0] === 'run');
		expect(run?.[run.indexOf('--name') + 1]).toBe(db.name);
		expect(db.name).toMatch(NAME);
		expect(lines).toEqual(['1']);
		for (const call of all.filter((c) => ['exec', 'logs', 'rm'].includes(c[0]))) {
			const target = call[0] === 'exec' ? call[call[1] === '-i' ? 2 : 1] : call[call.length - 1];
			expect(target, call.join(' ')).toBe(db.name);
		}
		const execs = all.filter((call) => call[0] === 'exec');
		expect(execs.length).toBeGreaterThan(1);
		expect(all.filter((call) => call[0] === 'rm')).toEqual([['rm', '-f', '-v', db.name]]);
		expect(during.exit).toBe(before.exit + 1);
		for (const signal of SIGNALS) expect(during[signal]).toBe(before[signal] + 1);
		expect(counts()).toEqual(before);
		expect(verbs().indexOf('run')).toBeLessThan(verbs().indexOf('logs'));
	});

	it('given a running scratch database, when the process exit hook fires before stop, then the container is removed', async () => {
		const db = await startScratchPostgres(FAST);
		const hooks = process.listeners('exit');
		const hook = hooks[hooks.length - 1] as () => void;

		hook();

		expect(calls().filter((call) => call[0] === 'rm')).toEqual([['rm', '-f', '-v', db.name]]);
		await db.stop();
	});

	it('given a remote DOCKER_HOST, a remote docker context endpoint or a flag-like image, when the scratch database starts, then it refuses before any run', async () => {
		process.env.DOCKER_HOST = 'tcp://10.0.0.5:2375';
		await expect(startScratchPostgres(FAST)).rejects.toThrow(/DOCKER_HOST/);
		delete process.env.DOCKER_HOST;
		process.env.FAKE_DOCKER_ENDPOINT = 'tcp://10.0.0.5:2375';
		await expect(startScratchPostgres(FAST)).rejects.toThrow(/docker context/);
		delete process.env.FAKE_DOCKER_ENDPOINT;
		process.env.CHAT_BOT_PG_IMAGE = '--privileged';
		await expect(startScratchPostgres(FAST)).rejects.toThrow(/image name/);

		expect(verbs()).not.toContain('run');
		expect(verbs()).not.toContain('rm');
	});
});
