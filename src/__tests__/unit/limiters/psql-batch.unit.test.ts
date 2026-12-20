import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
	BatchError,
	BatchJobError,
	assertBatchOk,
	buildBatch,
	createBatchCollector,
	createSessionReader,
	parseBatch,
	sessionInput,
	type BatchCollector,
	type BatchJob,
	type BatchLimits,
	type BatchOutcome,
	type BatchSpec,
	type BuiltBatch,
	type GateState,
	type SessionFrame
} from '../../integration/limiters/psql-batch.js';
import {
	PsqlError,
	startScratchPostgres,
	type PsqlSession,
	type ScratchPostgres
} from '../../integration/limiters/scratch-postgres.js';

const FAKE_DOCKER = `#!/bin/sh
echo "$$" >> "$FAKE_DOCKER_PIDS"
if [ "$1" = exec ]; then printf '%s\\t' "$1" "$2" "$3" "$4" "$5" >> "$FAKE_DOCKER_LOG"; else printf '%s\\t' "$@" >> "$FAKE_DOCKER_LOG"; fi
printf '\\n' >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) echo "unix:///fake/docker.sock"; exit 0;;
  info) echo 27; exit 0;;
  image) exit 0;;
  pull) exit 0;;
  run) echo fakeid; exit 0;;
  logs)
    echo "database system is ready to accept connections"
    echo "database system is ready to accept connections"
    exit 0;;
  exec)
    shift
    if [ "$1" = -i ]; then shift; fi
    shift
    case "$1" in
      pg_isready) exit 0;;
      sh) shift; TMPDIR="$FAKE_TMPDIR" exec "\${FAKE_SHELL:-sh}" "$@";;
      *) exec "$@";;
    esac;;
  rm) exit 0;;
esac
exit 0
`;
const FAKE_PSQL = `#!/bin/sh
echo "$$" >> "$FAKE_PSQL_PIDS"
T=$(printf '\\t')
row=""
for a in "$@"; do row="$row$a$T"; done
printf '%s\\n' "$row" >> "$FAKE_PSQL_ARGV"
B="\${FAKE_BARRIER:-/nonexistent}"
count() { n=0; for f in "$B"/w.*; do [ -f "$f" ] && n=$((n+1)); done; echo "$n"; }
await_file() {
  i=0
  while [ ! -f "$1" ]; do
    i=$((i+1))
    if [ "$i" -gt "$2" ]; then echo "barrier bound" >&2; exit "$3"; fi
    sleep 0.01
  done
}
await_count() {
  i=0
  while [ "$(count)" -lt "$1" ]; do
    [ -f "$B/stop" ] && exit 5
    i=$((i+1))
    if [ "$i" -gt 300 ]; then echo "barrier bound" >&2; exit "$2"; fi
    sleep 0.01
  done
}
while IFS= read -r line || [ -n "$line" ]; do
  line="\${line%;}"
  case "$line" in
    "OUT "*) printf '%s\\n' "\${line#OUT }";;
    "ERR "*) printf '%s\\n' "\${line#ERR }" >&2;;
    "EXIT "*) exit "\${line#EXIT }";;
    "SLEEP "*) sleep "\${line#SLEEP }";;
    "HOLD "*) : > "$B/held"; await_count "\${line#HOLD }" 8; : > "$B/released";;
    "BARRIER "*) : > "$B/w.$$"; await_count "\${line#BARRIER }" 9;;
    READY) await_file "$B/held" 300 6;;
    WORKER)
      if [ ! -f "$B/held" ]; then : > "$B/early"; echo early >&2; exit 7; fi
      : > "$B/w.$$"
      await_file "$B/released" 300 9;;
    STOP) : > "$B/stop"; : > "$B/released";;
    HANG) i=0; while [ "$i" -lt 300 ]; do i=$((i+1)); sleep 0.01; done; : > "$B/hang-done.$$";;
    RAN) : > "$B/ran.$$";;
    ECHO) cat; exit 0;;
    "\\\\echo "*)
      msg="$(printf '%s' "$line" | cut -c7-)"
      if [ -f "$B/skew" ]; then msg="\${msg%:*}:$(( \${msg##*:} + 1 ))"; fi
      printf '%s\\n' "$msg";;
  esac
done
exit 0
`;
const NAME = /^cbpg-[0-9a-f]{16}$/;
const FAST = { readyAttempts: 3, pollMs: 1 };
const KEYS = [
	'PATH',
	'FAKE_DOCKER_LOG',
	'FAKE_DOCKER_PIDS',
	'FAKE_PSQL_PIDS',
	'FAKE_PSQL_ARGV',
	'FAKE_BARRIER',
	'FAKE_TMPDIR',
	'FAKE_SHELL',
	'DOCKER_HOST',
	'CHAT_BOT_PG_IMAGE'
];
const SHELL = existsSync('/bin/dash') ? '/bin/dash' : 'sh';
const saved: Record<string, string | undefined> = {};

let dir: string;
let barrier: string;
let scratchTmp: string;
let shared: ScratchPostgres;

function file(name: string): string {
	return join(dir, name);
}

function table(name: string): string[][] {
	return readFileSync(file(name), 'utf8')
		.split('\n')
		.filter((line) => line.length > 0)
		.map((line) => line.split('\t').filter((part, index, all) => index < all.length - 1 || part));
}

function pids(name: string): number[] {
	return readFileSync(file(name), 'utf8')
		.split('\n')
		.filter((line) => line.length > 0)
		.map(Number);
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function execs(): string[][] {
	return table('docker.log').filter((call) => call[0] === 'exec' && call.includes('sh'));
}

function argv(): string[][] {
	return existsSync(file('psql.argv')) ? table('psql.argv') : [];
}

function hung(): string[] {
	return readdirSync(barrier).filter((name) => name.startsWith('hang-done.'));
}

function ran(): string[] {
	return readdirSync(barrier).filter((name) => name.startsWith('ran.'));
}

const worker = (...commands: string[]): BatchJob => ({ sql: commands.join('\n') });
const gateSpec = (waiters: number, workers: BatchJob[], abort = true): BatchSpec => ({
	gate: {
		controller: worker(`HOLD ${waiters}`),
		ready: worker('READY'),
		...(abort ? { abort: worker('STOP') } : {})
	},
	phases: [workers]
});

beforeAll(async () => {
	for (const key of KEYS) saved[key] = process.env[key];
	dir = mkdtempSync(join(tmpdir(), 'cbpg-batch-'));
	barrier = join(dir, 'barrier');
	scratchTmp = join(dir, 'tmp');
	writeFileSync(file('docker'), FAKE_DOCKER);
	writeFileSync(file('psql'), FAKE_PSQL);
	writeFileSync(file('badshell'), '#!/bin/sh\necho oops >&2\nexit 1\n');
	for (const name of ['docker', 'psql', 'badshell']) chmodSync(file(name), 0o755);
	process.env.PATH = `${dir}${delimiter}${saved.PATH ?? ''}`;
	process.env.FAKE_DOCKER_LOG = file('docker.log');
	process.env.FAKE_DOCKER_PIDS = file('docker.pids');
	process.env.FAKE_PSQL_PIDS = file('psql.pids');
	process.env.FAKE_PSQL_ARGV = file('psql.argv');
	process.env.FAKE_BARRIER = barrier;
	process.env.FAKE_TMPDIR = scratchTmp;
	process.env.FAKE_SHELL = SHELL;
	delete process.env.DOCKER_HOST;
	delete process.env.CHAT_BOT_PG_IMAGE;
	shared = await startScratchPostgres(FAST);
});

beforeEach(() => {
	for (const name of ['docker.log', 'docker.pids', 'psql.pids']) writeFileSync(file(name), '');
	rmSync(file('psql.argv'), { force: true });
	for (const folder of [barrier, scratchTmp]) {
		rmSync(folder, { recursive: true, force: true });
		mkdirSync(folder);
	}
	process.env.FAKE_SHELL = SHELL;
});

afterEach(() => {
	expect(readdirSync(scratchTmp), 'temporary files left behind').toEqual([]);
	for (const pid of [...pids('docker.pids'), ...pids('psql.pids')]) {
		expect(alive(pid), `process ${pid} left running`).toBe(false);
	}
});

afterAll(async () => {
	await shared.stop();
	for (const key of KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
	rmSync(dir, { recursive: true, force: true });
});

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const frame = (label: string, status: string, out = '', err = '') =>
	`${label} ${status} ${out ? b64(out) : '-'} ${err ? b64(err) : '-'}`;

describe('buildBatch', () => {
	const NASTY = [
		"select 'it''s' || $q$x$q$ || `touch pwned` || $(touch pwned2) || \"a\" \\ ; -- é 日本\r",
		'END',
		'GATE ok',
		'\\echo token:1'
	].join('\n');

	it('given jobs with hostile text, when the batch is built, then the script carries no job text and the input is only ids and base64', () => {
		const spec: BatchSpec = {
			gate: { controller: { sql: NASTY }, ready: { sql: NASTY }, abort: { sql: NASTY } },
			phases: [[{ sql: NASTY, role: 'service_role' }, { sql: NASTY }], [{ sql: NASTY }]],
			after: { sql: NASTY }
		};

		const built: BuiltBatch = buildBatch(spec);

		for (const piece of ['touch pwned', 'select', 'GATE ok', 'token:1', 'service_role']) {
			expect(built.script).not.toContain(piece);
		}
		const rows = built.input.split('\n').filter((row) => row.length > 0);
		expect(rows.map((row) => row.split(' ')[0])).toEqual([
			'a',
			'c',
			'r',
			'p0_0',
			'p0_1',
			'p1_0',
			'z'
		]);
		for (const row of rows) expect(row).toMatch(/^[a-z0-9_]+ [A-Za-z0-9+/=]*$/);
		const decoded = (id: string) =>
			Buffer.from(
				rows.find((row) => row.startsWith(`${id} `))?.split(' ')[1] ?? '',
				'base64'
			).toString('utf8');
		expect(decoded('p0_0')).toBe(`set role service_role;\n${NASTY}`);
		expect(decoded('p0_1')).toBe(NASTY);
		expect(buildBatch(spec)).toEqual(built);
	});

	it('given variables with quotes and shell syntax, when the batch is built, then each is one single-quoted psql argument', () => {
		const value = `it's $(touch x); \`id\` "q" \\`;

		const { script } = buildBatch({ phases: [[{ sql: 'select 1;', vars: { p_a: value } }]] });

		expect(script).toContain(
			`run p0_0 psql -X -q -A -t -v ON_ERROR_STOP=1 -v 'p_a=it'\\''s $(touch x); \`id\` "q" \\' -U postgres -d postgres`
		);
	});

	it('given an invalid role, variable name, NUL byte or poll bound, when the batch is built, then it throws before anything can run', () => {
		const phases = (job: BatchJob): BatchSpec => ({ phases: [[job]] });
		for (const role of ['', 'a b', 'x;drop', 'Role', '1x', 'a\nb']) {
			if (role === '') continue;
			expect(() => buildBatch(phases({ sql: 'x', role })), role).toThrow(/invalid psql role/);
		}
		for (const name of ['', 'A', 'a-b', 'a b', 'x=y', '1a']) {
			expect(() => buildBatch(phases({ sql: 'x', vars: { [name]: 'v' } })), name).toThrow(
				/invalid psql variable/
			);
		}
		expect(() => buildBatch(phases({ sql: 'x', vars: { p_a: 'a\0b' } }))).toThrow(/NUL/);
		const limits: BatchLimits = { gatePolls: 1, phasePolls: 1, settlePolls: 1 };
		for (const bad of [0, -1, 1.5, Number.NaN, 1_000_001]) {
			for (const key of ['gatePolls', 'phasePolls', 'settlePolls'] as const) {
				expect(
					() => buildBatch(phases({ sql: 'x' }), { ...limits, [key]: bad }),
					`${key} ${bad}`
				).toThrow(/poll bound/);
			}
		}
	});
});

describe('parseBatch and assertBatchOk', () => {
	const spec: BatchSpec = {
		gate: { controller: { sql: 'c' }, ready: { sql: 'r' }, abort: { sql: 'a' } },
		phases: [[{ sql: 'w0' }, { sql: 'w1' }, { sql: 'w2' }]],
		after: { sql: 'z' }
	};
	const rows = (statuses: [string, string, string], gate = 'ok') =>
		[
			frame('C', '0'),
			frame('R', '0'),
			frame('A', '-'),
			frame('P0.0', statuses[0], 'zero\nline two', ''),
			frame('P0.1', statuses[1], '', 'boom'),
			frame('P0.2', statuses[2], 'two'),
			frame('Z', '0', 'tail'),
			`GATE ${gate}`,
			'END'
		].join('\n');

	it('given the framed output, when it is parsed, then every worker keeps its own status, lines and stderr in worker order', () => {
		const result = parseBatch(spec, rows(['0', '3', '0']));

		expect(result.gate).toBe('ok');
		expect(result.phases[0].map((outcome) => outcome.status)).toEqual([0, 3, 0]);
		expect(result.phases[0].map((outcome) => outcome.lines)).toEqual([
			['zero', 'line two'],
			[],
			['two']
		]);
		expect(result.phases[0][1].stderr).toBe('boom');
		expect(result.after?.lines).toEqual(['tail']);
		expect(result.abort?.status).toBeNull();
	});

	it('given output without the end marker, a missing frame or no gate line, when it is parsed, then it throws instead of guessing', () => {
		expect(() => parseBatch(spec, rows(['0', '0', '0']).replace('END', ''))).toThrow(/incomplete/);
		expect(() => parseBatch(spec, rows(['0', '0', '0']).replace(/P0\.1.*\n/, ''))).toThrow(
			/missing P0.1/
		);
		expect(() => parseBatch(spec, rows(['0', '0', '0']).replace('GATE ok\n', ''))).toThrow(
			/no gate/
		);
	});

	it('given a failed worker, when the batch result is asserted, then the error names the worker, its status and its stderr and keeps the whole result', () => {
		const result = parseBatch(spec, rows(['0', '3', '0']));

		let caught: unknown;
		try {
			assertBatchOk(result);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(BatchError);
		const error = caught as BatchError;
		expect(error.exitCode).toBe(3);
		expect(error.stderr).toBe('boom');
		expect(error.message).toContain('phase 0 job 1');
		expect(error.message).toContain('boom');
		expect(error.result).toBe(result);
	});

	it('given a bad gate or a worker that never ran, when the batch result is asserted, then each fails and a clean result passes through', () => {
		expect(() =>
			assertBatchOk(parseBatch(spec, rows(['0', '0', '0'], 'controller_ended')))
		).toThrow(/gate \(controller_ended\)/);
		expect(() => assertBatchOk(parseBatch(spec, rows(['0', '-', '0'])))).toThrow(/phase 0 job 1/);
		const clean = parseBatch(spec, rows(['0', '0', '0']));
		expect(assertBatchOk(clean)).toBe(clean);
	});
});

describe('createBatchCollector', () => {
	const outcome = (status: number, lines: string[], stderr = ''): BatchOutcome => ({
		status,
		lines,
		stderr
	});

	it('given N jobs, when the last is added, then the batch runs once with the jobs in order and each caller gets its own lines', async () => {
		const runs: BatchJob[][] = [];
		const collector: BatchCollector = createBatchCollector(3, async (jobs) => {
			runs.push(jobs);
			return jobs.map((job, index) => outcome(0, [`${job.sql}:${index}`]));
		});

		const first = collector.add({ sql: 'a' });
		const second = collector.add({ sql: 'b' });
		await Promise.resolve();
		expect(runs).toHaveLength(0);
		const third = collector.add({ sql: 'c' });

		expect(await Promise.all([first, second, third])).toEqual([['a:0'], ['b:1'], ['c:2']]);
		expect(runs).toHaveLength(1);
		expect(runs[0].map((job) => job.sql)).toEqual(['a', 'b', 'c']);
	});

	it('given a failing job, a failing batch or an extra add, when they settle, then each caller is rejected with the real status and stderr', async () => {
		const failing = createBatchCollector(2, async () => [
			outcome(0, ['ok']),
			outcome(3, [], 'denied')
		]);
		const ok = failing.add({ sql: 'a' });
		const bad = failing.add({ sql: 'b' });
		expect(await ok).toEqual(['ok']);
		const error = (await bad.catch((caught: unknown) => caught)) as BatchJobError;
		expect(error).toBeInstanceOf(BatchJobError);
		expect([error.exitCode, error.stderr]).toEqual([3, 'denied']);

		const broken = createBatchCollector(2, () => Promise.reject(new Error('exec died')));
		const pair = [broken.add({ sql: 'a' }), broken.add({ sql: 'b' })];
		for (const settled of await Promise.allSettled(pair)) expect(settled.status).toBe('rejected');
		await expect(broken.add({ sql: 'c' })).rejects.toThrow(/already full/);
		expect(() => createBatchCollector(0, async () => [])).toThrow(/collector size/);
	});
});

describe('session framing', () => {
	it('given output split at every byte, when it is read, then each sentinel closes exactly the lines before it', () => {
		const text = ['one', 'two', 'tok:1', 'three', 'tok:2', 'tok:3', ''].join('\n');
		const reader = createSessionReader('tok');

		const frames: SessionFrame[] = [...text].flatMap((character) => reader.push(character));

		expect(frames).toEqual([
			{ id: 1, lines: ['one', 'two'] },
			{ id: 2, lines: ['three'] },
			{ id: 3, lines: [] }
		]);
	});

	it('given lines that only look like a sentinel, when they are read, then they stay data and the input carries the sentinel after the statement', () => {
		const reader = createSessionReader('tok');

		const frames = reader.push('tokx:1\ntok:x\n tok:1\nnext tok:1\ntok:7\n');

		expect(frames).toEqual([{ id: 7, lines: ['tokx:1', 'tok:x', ' tok:1', 'next tok:1'] }]);
		expect(sessionInput('tok', 4, 'select 1;')).toBe('select 1;\n\\echo tok:4\n');
	});
});

describe('psqlBatch with a fake docker', () => {
	it('given six workers that finish in reverse order, when the batch runs, then one exec serves them all and the outputs come back in worker order', async () => {
		const delays = ['0.12', '0.10', '0.08', '0.06', '0.04', '0.02'];

		const result = await shared.psqlBatch({
			phases: [delays.map((delay, index) => worker(`SLEEP ${delay}`, `OUT worker-${index}`, 'RAN'))]
		});

		assertBatchOk(result);
		expect(result.phases[0].map((outcome) => outcome.lines)).toEqual(
			[0, 1, 2, 3, 4, 5].map((index) => [`worker-${index}`])
		);
		expect(execs()).toHaveLength(1);
		expect(argv()).toHaveLength(6);
		expect(ran()).toHaveLength(6);
	});

	it('given five workers that each wait for the other four, when the batch runs, then all five are running at once', async () => {
		const result = await shared.psqlBatch({
			phases: [Array.from({ length: 5 }, (_, index) => worker('BARRIER 5', `OUT w${index}`))]
		});

		expect(assertBatchOk(result).phases[0].map((outcome) => outcome.lines)).toEqual(
			[0, 1, 2, 3, 4].map((index) => [`w${index}`])
		);
		expect(execs()).toHaveLength(1);
	});

	it('given a controller gate, when the workers run, then they start only after the controller holds its lock and the controller waits for all of them', async () => {
		const result = assertBatchOk(
			await shared.psqlBatch({
				...gateSpec(
					4,
					Array.from({ length: 4 }, (_, index) => worker('WORKER', `OUT w${index}`))
				),
				after: worker('OUT done')
			})
		);

		const gate: GateState = result.gate;
		expect(gate).toBe('ok');
		expect(result.controller?.status).toBe(0);
		expect(result.phases[0].map((outcome) => outcome.lines)).toEqual(
			[0, 1, 2, 3].map((index) => [`w${index}`])
		);
		expect(result.after?.lines).toEqual(['done']);
		expect(existsSync(join(barrier, 'early'))).toBe(false);
		expect(execs()).toHaveLength(1);
		expect(result.abort?.status).toBeNull();
	});

	it('given two phases behind one gate, when the batch runs, then the first phase finishes before the second starts and the final job runs last', async () => {
		const result = assertBatchOk(
			await shared.psqlBatch({
				gate: { controller: worker('HOLD 1'), ready: worker('READY') },
				phases: [[worker('OUT first')], [worker('WORKER', 'OUT second')]],
				after: worker('OUT last')
			})
		);

		expect(result.phases.map((phase) => phase.map((outcome) => outcome.lines))).toEqual([
			[['first']],
			[['second']]
		]);
		expect(result.after?.lines).toEqual(['last']);
		expect(execs()).toHaveLength(1);
	});

	it('given a worker that fails while the others wait, when the batch runs, then its status and stderr are reported, the gate is aborted and nothing hangs', async () => {
		const result = await shared.psqlBatch(
			gateSpec(3, [
				worker('WORKER', 'OUT a'),
				worker('ERR denied by test', 'EXIT 3'),
				worker('WORKER', 'OUT c')
			])
		);

		expect(result.phases[0].map((outcome) => outcome.status)).toEqual([0, 3, 0]);
		expect(result.phases[0][1].stderr).toBe('denied by test\n');
		expect(result.abort?.status).toBe(0);
		expect(result.controller?.status).toBe(5);
		let error: unknown;
		try {
			assertBatchOk(result);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(BatchError);
		expect((error as BatchError).exitCode).toBe(3);
		expect((error as BatchError).message).toContain('phase 0 job 1');
		expect(existsSync(join(barrier, 'stop'))).toBe(true);
	});

	it('given a controller that ends before it holds its lock, when the batch runs, then the gate fails, no worker starts and the ready check is stopped', async () => {
		const result = await shared.psqlBatch({
			gate: { controller: worker('EXIT 5'), ready: worker('READY'), abort: worker('STOP') },
			phases: [[worker('RAN', 'WORKER'), worker('RAN', 'WORKER')]]
		});

		expect(result.gate).toBe('controller_ended');
		expect(ran()).toEqual([]);
		expect(result.phases[0].map((outcome) => outcome.status)).toEqual([null, null]);
		expect(result.ready?.status).not.toBe(0);
		expect(() => assertBatchOk(result)).toThrow(/gate \(controller_ended\)/);
	});

	it('given a gate that never opens and a poll bound of one, when the batch runs, then it stops by iteration count with the gate marked bound and the hanging jobs are killed before they finish', async () => {
		const result = await shared.psqlBatch(
			{
				gate: { controller: worker('HANG'), ready: worker('HANG'), abort: worker('OUT aborted') },
				phases: [[worker('RAN')]]
			},
			{ gatePolls: 1, phasePolls: 1, settlePolls: 2000 }
		);

		expect(result.gate).toBe('bound');
		expect(hung()).toEqual([]);
		expect(result.abort?.lines).toEqual(['aborted']);
		expect(result.phases[0][0].status).toBeNull();
		expect(ran()).toEqual([]);
	});

	it('given a worker that never ends and a poll bound of one, when the batch runs, then the phase is stopped by iteration count and its worker is killed before it finishes', async () => {
		const result = await shared.psqlBatch(
			{ phases: [[worker('HANG'), worker('OUT fine')]] },
			{ gatePolls: 1, phasePolls: 1, settlePolls: 3 }
		);

		expect(hung()).toEqual([]);
		expect(result.phases[0][0].status).not.toBe(0);
		expect(() => assertBatchOk(result)).toThrow(BatchError);
	});

	it('given hostile sql and variable values, when the batch runs, then the sql reaches psql byte for byte, the values arrive as single arguments and nothing is executed', async () => {
		const sql = [
			'ECHO',
			"select 'it''s' || $q$x$q$ || `touch pwned` || $(touch pwned2) || \"a\" \\ ; -- é 日本\ttab",
			'END',
			'GATE ok',
			'\\echo token:1',
			'last line without newline'
		].join('\n');
		const value = `it's $(touch ${join(dir, 'pwned3')}); \`id\` "q" \\`;

		const result = await shared.psqlBatch({
			phases: [[{ sql, role: 'service_role', vars: { p_a: value, p_b: '' } }]]
		});

		expect(result.phases[0][0].lines).toEqual(
			sql
				.split('\n')
				.slice(1)
				.filter((line) => line.length > 0)
		);
		expect(argv()[0]).toEqual([
			'-X',
			'-q',
			'-A',
			'-t',
			'-v',
			'ON_ERROR_STOP=1',
			'-v',
			`p_a=${value}`,
			'-v',
			'p_b=',
			'-U',
			'postgres',
			'-d',
			'postgres'
		]);
		for (const name of ['pwned', 'pwned2', 'pwned3']) {
			expect(existsSync(join(dir, name))).toBe(false);
			expect(existsSync(join(process.cwd(), name))).toBe(false);
		}
	});

	it('given success, a failed worker, a failed gate and a bound, when the batches run together, then each ends with the temporary files inside the container gone', async () => {
		const results = await Promise.all([
			shared.psqlBatch({ phases: [[worker('OUT a', 'RAN'), worker('OUT b')]] }),
			shared.psqlBatch({ phases: [[worker('EXIT 3'), worker('OUT b')]] }),
			shared.psqlBatch(gateSpec(1, [worker('WORKER')])),
			shared.psqlBatch(
				{ gate: { controller: worker('HANG'), ready: worker('HANG') }, phases: [[worker('RAN')]] },
				{ gatePolls: 2, phasePolls: 2, settlePolls: 2 }
			)
		]);

		expect(results.map((result) => result.gate)).toEqual(['none', 'none', 'ok', 'bound']);
		expect(readdirSync(scratchTmp)).toEqual([]);
	});

	it('given an exec that prints nothing usable, when the batch runs, then it rejects with the exit status and stderr instead of an empty result', async () => {
		process.env.FAKE_SHELL = file('badshell');

		const error = (await shared
			.psqlBatch({ phases: [[worker('OUT a')]] })
			.catch((caught: unknown) => caught)) as PsqlError;

		expect(error).toBeInstanceOf(PsqlError);
		expect(error.exitCode).toBe(1);
		expect(error.stderr).toContain('oops');
	});
});

describe('openSession with a fake docker', () => {
	it('given calls on one session and a statement that fails, when they run, then one exec serves them, each gets its own lines in order and the failure and every later call reject with the status and stderr', async () => {
		const session: PsqlSession = shared.openSession({ role: 'service_role' });
		const [first, second, third] = await Promise.all([
			session.run('OUT one\nOUT uno;'),
			session.run('OUT two;'),
			session.run('RAN;')
		]);
		const bad = (await session
			.run('ERR no such table\nEXIT 3;')
			.catch((caught: unknown) => caught)) as PsqlError;
		const later = (await session.run('OUT never;').catch((caught: unknown) => caught)) as PsqlError;
		await session.close();

		expect([first, second, third]).toEqual([['one', 'uno'], ['two'], []]);
		const calls = table('docker.log').filter((call) => call[0] === 'exec' && call.includes('psql'));
		expect(calls).toHaveLength(1);
		expect(calls[0].slice(0, 4)).toEqual(['exec', '-i', shared.name, 'psql']);
		expect(argv()).toHaveLength(1);
		expect(bad).toBeInstanceOf(PsqlError);
		expect([bad.exitCode, bad.stderr]).toEqual([3, 'no such table\n']);
		expect(later).toBeInstanceOf(PsqlError);
	});
});

describe('session guards with a fake docker', () => {
	it('given a statement without a closing semicolon, when it is run, then it is refused before anything is sent and the session keeps working', async () => {
		const session = shared.openSession();

		const refused = (await session.run('OUT lost\n  ').catch((caught: unknown) => caught)) as Error;
		const fine = await session.run('OUT fine;\n');
		await session.close();

		expect(refused.message).toMatch(/semicolon/);
		expect(fine).toEqual(['fine']);
		expect(argv()).toHaveLength(1);
	});

	it('given a frame whose id does not match the pending statement, when it arrives, then the pending call and every later call reject instead of being dropped', async () => {
		const session = shared.openSession();
		await session.run('OUT before;');
		writeFileSync(join(barrier, 'skew'), '');

		const skewed = (await session
			.run('OUT after;')
			.catch((caught: unknown) => caught)) as PsqlError;
		const later = (await session.run('OUT never;').catch((caught: unknown) => caught)) as Error;
		await session.close();

		expect(skewed).toBeInstanceOf(PsqlError);
		expect(skewed.message).toMatch(/does not match/);
		expect(later).toBeInstanceOf(Error);
	});
});

describe('a stopped scratch database with a fake docker', () => {
	it('given batches, a session and a stop, when every exec is read, then each targets only the created container, the session ends and a stopped database refuses before any new exec', async () => {
		const scratch = await startScratchPostgres(FAST);
		await scratch.psqlBatch({ phases: [[worker('OUT a')]] });
		await scratch.psqlBatch(gateSpec(1, [worker('WORKER')]));
		expect(() => scratch.openSession({ role: 'x;drop' })).toThrow(/invalid psql role/);
		const session = scratch.openSession();
		await session.run('OUT up;');
		const before = table('docker.log').filter(
			(call) => call[0] === 'exec' && !call.includes('pg_isready')
		);

		await scratch.stop();
		const refused = await scratch
			.psqlBatch({ phases: [[worker('OUT a')]] })
			.catch((caught: unknown) => caught);
		const after = (await session.run('OUT down').catch((caught: unknown) => caught)) as Error;
		await session.close();

		expect(refused).toBeInstanceOf(Error);
		expect((refused as Error).message).toMatch(/refusing to connect/);
		expect(after).toBeInstanceOf(Error);
		expect(() => scratch.openSession()).toThrow(/refusing to connect/);
		const all = table('docker.log').filter(
			(call) => call[0] === 'exec' && !call.includes('pg_isready')
		);
		expect(before).toHaveLength(3);
		expect(all).toHaveLength(3);
		for (const call of all) expect(call.slice(0, 3)).toEqual(['exec', '-i', scratch.name]);
		expect(scratch.name).toMatch(NAME);
		expect(scratch.name).not.toBe(shared.name);
	});
});
