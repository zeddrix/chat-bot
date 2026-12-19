import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const NAME_PATTERN = /^cbpg-[0-9a-f]{16}$/;
const IMAGE_PATTERN = /^[a-z0-9][a-z0-9._/:@-]*$/;
const DEFAULT_IMAGE = 'postgres:17';
const DEFAULT_READY_ATTEMPTS = 120;
const DEFAULT_POLL_MS = 500;
const LIFETIME_SECONDS = 1800;
const READY_MESSAGE = 'database system is ready to accept connections';
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const live = new Set<string>();

export interface PsqlOptions {
	role?: string;
	vars?: Record<string, string>;
}

export interface ScratchPostgres {
	readonly name: string;
	psql(sql: string, options?: PsqlOptions): Promise<string[]>;
	stop(): Promise<void>;
}

export interface ScratchStartOptions {
	readyAttempts?: number;
	pollMs?: number;
}

export class PsqlError extends Error {
	readonly exitCode: number | null;
	readonly stderr: string;

	constructor(exitCode: number | null, stderr: string) {
		super(`psql failed with exit code ${exitCode}: ${stderr.trim().slice(0, 600)}`);
		this.name = 'PsqlError';
		this.exitCode = exitCode;
		this.stderr = stderr;
	}
}

export function assertScratchTarget(target: string, created: string | null): void {
	if (created === null || created.length === 0) {
		throw new Error('refusing to connect: no scratch database was created by this test');
	}
	if (!NAME_PATTERN.test(created)) {
		throw new Error('refusing to connect: the scratch name is not a test-created name');
	}
	if (target !== created) {
		throw new Error(
			'refusing to connect: the target is not the scratch container this test created'
		);
	}
}

export function assertScratchImage(image: string): void {
	if (typeof image !== 'string' || image.length > 200 || !IMAGE_PATTERN.test(image)) {
		throw new Error('refusing to start: the image name is not a plain image reference');
	}
}

export function assertLocalDocker(dockerHost: string | undefined): void {
	if (dockerHost !== undefined && dockerHost !== '' && !dockerHost.startsWith('unix://')) {
		throw new Error('refusing to start: DOCKER_HOST is not a local unix socket');
	}
}

export function assertDockerEndpoint(endpoint: string): void {
	if (!endpoint.startsWith('unix://')) {
		throw new Error('refusing to start: the active docker context is not a local unix socket');
	}
}

function guard(target: string): void {
	assertScratchTarget(target, live.has(target) ? target : null);
}

function readEndpoint(): string {
	return execFileSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'ignore'],
		timeout: 30_000
	}).trim();
}

export function dockerAvailable(): boolean {
	try {
		assertLocalDocker(process.env.DOCKER_HOST);
		assertDockerEndpoint(readEndpoint());
	} catch {
		return false;
	}
	const probe = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
		stdio: 'ignore',
		timeout: 30_000
	});
	return probe.status === 0;
}

export function scratchRunArgs(name: string, image: string, password: string): string[] {
	if (!NAME_PATTERN.test(name)) {
		throw new Error('refusing to start: the scratch name is not a test-created name');
	}
	assertScratchImage(image);
	const args = [
		'run',
		'-d',
		'--rm',
		'--name',
		name,
		'--label',
		'cbpg-scratch=1',
		'--network',
		'none',
		'--memory',
		'768m',
		'--tmpfs',
		'/var/lib/postgresql/data:rw,mode=1777',
		'-e',
		`POSTGRES_PASSWORD=${password}`,
		'--entrypoint',
		'sh',
		image,
		'-c',
		`sleep ${LIFETIME_SECONDS} && kill -INT 1 & exec docker-entrypoint.sh "$@"`,
		'sh',
		'postgres',
		'-c',
		'fsync=off',
		'-c',
		'synchronous_commit=off',
		'-c',
		'full_page_writes=off',
		'-c',
		'max_connections=60',
		'-c',
		'shared_buffers=32MB'
	];
	return args;
}

function docker(args: string[], timeout = 120_000): string {
	return execFileSync('docker', args, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout
	});
}

function removeSync(name: string): void {
	guard(name);
	try {
		execFileSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore', timeout: 60_000 });
	} catch {
		return;
	}
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startScratchPostgres(
	options: ScratchStartOptions = {}
): Promise<ScratchPostgres> {
	assertLocalDocker(process.env.DOCKER_HOST);
	assertDockerEndpoint(readEndpoint());
	const image = process.env.CHAT_BOT_PG_IMAGE ?? DEFAULT_IMAGE;
	assertScratchImage(image);
	const readyAttempts = options.readyAttempts ?? DEFAULT_READY_ATTEMPTS;
	const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
	const name = `cbpg-${randomBytes(8).toString('hex')}`;
	live.add(name);
	let stopped = false;
	const release = () => {
		process.removeListener('exit', onExit);
		for (const signal of SIGNALS) process.removeListener(signal, onSignal);
	};
	const onExit = () => {
		if (!stopped) removeSync(name);
	};
	const onSignal = (signal: NodeJS.Signals) => {
		onExit();
		release();
		process.kill(process.pid, signal);
	};
	process.once('exit', onExit);
	for (const signal of SIGNALS) process.on(signal, onSignal);
	try {
		try {
			docker(['image', 'inspect', image]);
		} catch {
			docker(['pull', '--quiet', image], 600_000);
		}
		docker(scratchRunArgs(name, image, randomBytes(12).toString('hex')));
		let ready = false;
		for (let attempt = 0; attempt < readyAttempts && !ready; attempt += 1) {
			await pause(pollMs);
			guard(name);
			const logs = spawnSync('docker', ['logs', name], { encoding: 'utf8', timeout: 30_000 });
			const text = `${logs.stdout ?? ''}${logs.stderr ?? ''}`;
			const count = text.split(READY_MESSAGE).length - 1;
			if (count >= 2) {
				const probe = spawnSync('docker', ['exec', name, 'pg_isready', '-U', 'postgres'], {
					stdio: 'ignore',
					timeout: 30_000
				});
				ready = probe.status === 0;
			}
		}
		if (!ready) throw new Error('scratch Postgres did not become ready');
	} catch (error) {
		stopped = true;
		release();
		removeSync(name);
		live.delete(name);
		throw error;
	}

	function psql(sql: string, options: PsqlOptions = {}): Promise<string[]> {
		guard(name);
		const args = ['exec', '-i', name, 'psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1'];
		for (const [variable, value] of Object.entries(options.vars ?? {})) {
			if (!/^[a-z_][a-z0-9_]*$/.test(variable)) throw new Error('invalid psql variable name');
			args.push('-v', `${variable}=${value}`);
		}
		args.push('-U', 'postgres', '-d', 'postgres');
		const script = (options.role ? `set role ${options.role};\n` : '') + sql;
		return new Promise<string[]>((resolveRun, rejectRun) => {
			const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
			let out = '';
			let err = '';
			child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
			child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')));
			child.on('error', (error) => rejectRun(error));
			child.on('close', (code) => {
				if (code === 0) resolveRun(out.split('\n').filter((line) => line.length > 0));
				else rejectRun(new PsqlError(code, err));
			});
			child.stdin.end(script);
		});
	}

	async function stop(): Promise<void> {
		if (stopped) return;
		stopped = true;
		release();
		removeSync(name);
		live.delete(name);
	}

	return { name, psql, stop };
}
