const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const DEFAULT_LIMITS: BatchLimits = { gatePolls: 6000, phasePolls: 12000, settlePolls: 6000 };

export interface BatchJob {
	sql: string;
	role?: string;
	vars?: Record<string, string>;
}

export interface BatchGate {
	controller: BatchJob;
	ready: BatchJob;
	abort?: BatchJob;
}

export interface BatchSpec {
	gate?: BatchGate;
	phases: BatchJob[][];
	after?: BatchJob;
}

export interface BatchLimits {
	gatePolls: number;
	phasePolls: number;
	settlePolls: number;
}

export type GateState = 'none' | 'ok' | 'controller_ended' | 'ready_failed' | 'bound';

export interface BatchOutcome {
	status: number | null;
	lines: string[];
	stderr: string;
}

export interface BatchResult {
	gate: GateState;
	controller: BatchOutcome | null;
	ready: BatchOutcome | null;
	abort: BatchOutcome | null;
	phases: BatchOutcome[][];
	after: BatchOutcome | null;
}

export interface BuiltBatch {
	script: string;
	input: string;
}

export class BatchJobError extends Error {
	readonly exitCode: number | null;
	readonly stderr: string;

	constructor(label: string, exitCode: number | null, stderr: string) {
		super(`batch job ${label} failed with status ${exitCode}: ${stderr.trim().slice(0, 600)}`);
		this.name = 'BatchJobError';
		this.exitCode = exitCode;
		this.stderr = stderr;
	}
}

export class BatchError extends BatchJobError {
	readonly result: BatchResult;

	constructor(label: string, outcome: BatchOutcome, result: BatchResult) {
		super(label, outcome.status, outcome.stderr);
		this.name = 'BatchError';
		this.result = result;
	}
}

export interface BatchCollector {
	add(job: BatchJob): Promise<string[]>;
}

function quote(text: string): string {
	if (text.includes('\0')) throw new Error('a batch argument contains a NUL byte');
	return `'${text.replace(/'/g, `'\\''`)}'`;
}

function jobText(job: BatchJob): string {
	if (job.role !== undefined && !IDENTIFIER.test(job.role)) {
		throw new Error('invalid psql role name');
	}
	return (job.role ? `set role ${job.role};\n` : '') + job.sql;
}

function psqlCommand(job: BatchJob): string {
	const parts = ['psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1'];
	for (const [variable, value] of Object.entries(job.vars ?? {})) {
		if (!IDENTIFIER.test(variable)) throw new Error('invalid psql variable name');
		parts.push('-v', quote(`${variable}=${value}`));
	}
	parts.push('-U', 'postgres', '-d', 'postgres');
	return parts.join(' ');
}

function polls(limits: BatchLimits): void {
	for (const value of [limits.gatePolls, limits.phasePolls, limits.settlePolls]) {
		if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
			throw new Error('invalid batch poll bound');
		}
	}
}

export function buildBatch(spec: BatchSpec, limits: BatchLimits = DEFAULT_LIMITS): BuiltBatch {
	polls(limits);
	const input: string[] = [];
	const register = (id: string, job: BatchJob): string => {
		input.push(`${id} ${Buffer.from(jobText(job), 'utf8').toString('base64')}\n`);
		return `run ${id} ${psqlCommand(job)}`;
	};
	const lines: string[] = [
		'd=$(mktemp -d "${TMPDIR:-/tmp}/cbpg-batch.XXXXXXXX") || exit 70',
		'stop_all() {',
		'  for f in "$d"/*.pid; do',
		'    [ -f "$f" ] || continue',
		'    id=${f##*/}; id=${id%.pid}',
		'    [ -f "$d/$id.st" ] || kill "$(cat "$f")" 2>/dev/null',
		'  done',
		'}',
		'finish() { stop_all; rm -rf "$d"; }',
		'trap finish EXIT',
		"trap 'exit 143' HUP INT TERM",
		"b64() { base64 | tr -d '\\n'; }",
		'run() {',
		'  id=$1; shift',
		'  (',
		'    p=""; t=0',
		'    trap \'t=1; [ -n "$p" ] && kill "$p" 2>/dev/null\' TERM',
		'    "$@" < "$d/$id.sql" > "$d/$id.out" 2> "$d/$id.err" &',
		'    p=$!',
		'    [ "$t" = 1 ] && kill "$p" 2>/dev/null',
		'    while :; do',
		'      wait "$p"',
		'      s=$?',
		'      [ "$s" = 127 ] && break',
		'      kill -0 "$p" 2>/dev/null || break',
		'    done',
		'    echo $s > "$d/$id.st.tmp"',
		'    mv "$d/$id.st.tmp" "$d/$id.st"',
		'  ) 2>/dev/null &',
		'  echo $! > "$d/$id.pid"',
		'}',
		'await_st() {',
		'  i=0',
		'  while [ ! -f "$d/$1.st" ]; do',
		'    i=$((i+1))',
		'    if [ "$i" -gt "$2" ]; then stop_all; return 1; fi',
		'    sleep 0.005',
		'  done',
		'  return 0',
		'}',
		'emit() {',
		'  if [ -f "$d/$1.st" ]; then',
		'    read s < "$d/$1.st"',
		'    o=$(b64 < "$d/$1.out"); e=$(b64 < "$d/$1.err")',
		'    [ -n "$o" ] || o=-',
		'    [ -n "$e" ] || e=-',
		'    printf \'%s %s %s %s\\n\' "$2" "$s" "$o" "$e"',
		'  else',
		'    printf \'%s - - -\\n\' "$2"',
		'  fi',
		'}',
		'while IFS=" " read -r n b; do printf \'%s\' "$b" | base64 -d > "$d/$n.sql"; done',
		'ok=1',
		'gate=none'
	];
	const gate = spec.gate;
	if (gate?.abort) {
		lines.push(
			'fire_abort() {',
			'  [ -f "$d/abort.fired" ] && return 0',
			'  : > "$d/abort.fired"',
			`  ${register('a', gate.abort)}`,
			'}'
		);
	} else {
		lines.push('fire_abort() { :; }');
	}
	lines.push(
		'await_abort() { [ -f "$d/abort.fired" ] && await_st a ' + limits.settlePolls + '; return 0; }',
		'await_phase() {',
		'  i=0',
		'  while :; do',
		'    n=0; bad=0',
		'    for id in $1; do',
		'      if [ -f "$d/$id.st" ]; then',
		'        n=$((n+1)); read s < "$d/$id.st"; [ "$s" = 0 ] || bad=1',
		'      fi',
		'    done',
		'    if [ "$bad" = 1 ]; then ok=0; fire_abort; fi',
		'    [ "$n" = "$2" ] && return 0',
		'    i=$((i+1))',
		`    if [ "$i" -gt ${limits.phasePolls} ]; then ok=0; fire_abort; stop_all; return 1; fi`,
		'    sleep 0.005',
		'  done',
		'}'
	);
	if (gate) {
		lines.push(
			register('c', gate.controller),
			register('r', gate.ready),
			'i=0',
			'while [ ! -f "$d/r.st" ] && [ ! -f "$d/c.st" ]; do',
			'  i=$((i+1))',
			`  [ "$i" -gt ${limits.gatePolls} ] && break`,
			'  sleep 0.005',
			'done',
			'gate=bound',
			'if [ -f "$d/c.st" ]; then gate=controller_ended',
			'elif [ -f "$d/r.st" ]; then',
			'  read rs < "$d/r.st"',
			'  if [ "$rs" = 0 ]; then gate=ok; else gate=ready_failed; fi',
			'fi',
			'if [ "$gate" != ok ]; then ok=0; fire_abort; await_abort; stop_all; fi'
		);
	}
	spec.phases.forEach((jobs, phase) => {
		const ids = jobs.map((_job, index) => `p${phase}_${index}`);
		lines.push('if [ "$ok" = 1 ]; then');
		jobs.forEach((job, index) => lines.push(`  ${register(ids[index], job)}`));
		lines.push(`  await_phase "${ids.join(' ')}" ${jobs.length}`, 'fi');
	});
	if (gate) lines.push(`await_st c ${limits.settlePolls} || ok=0`);
	if (spec.after) {
		lines.push(
			'if [ "$ok" = 1 ]; then',
			`  ${register('z', spec.after)}`,
			`  await_st z ${limits.settlePolls} || ok=0`,
			'fi'
		);
	}
	lines.push('await_abort');
	if (gate) {
		lines.push('emit c C', 'emit r R', ...(gate.abort ? ['emit a A'] : []));
	}
	spec.phases.forEach((jobs, phase) =>
		jobs.forEach((_job, index) => lines.push(`emit p${phase}_${index} P${phase}.${index}`))
	);
	if (spec.after) lines.push('emit z Z');
	lines.push('printf \'GATE %s\\nEND\\n\' "$gate"', 'wait');
	return { script: lines.join('\n') + '\n', input: input.join('') };
}

function decode(field: string): string {
	return field === '-' ? '' : Buffer.from(field, 'base64').toString('utf8');
}

function outcomeOf(frames: Map<string, string[]>, label: string): BatchOutcome {
	const parts = frames.get(label);
	if (!parts) throw new Error(`batch output is missing ${label}`);
	return {
		status: parts[0] === '-' ? null : Number(parts[0]),
		lines: decode(parts[1])
			.split('\n')
			.filter((line) => line.length > 0),
		stderr: decode(parts[2])
	};
}

export function parseBatch(spec: BatchSpec, stdout: string): BatchResult {
	const rows = stdout.split('\n').filter((line) => line.length > 0);
	if (rows[rows.length - 1] !== 'END') throw new Error('batch output is incomplete');
	const frames = new Map<string, string[]>();
	let gate: string | undefined;
	for (const row of rows) {
		const parts = row.split(' ');
		if (parts[0] === 'GATE') gate = parts[1];
		else if (parts.length === 4) frames.set(parts[0], parts.slice(1));
	}
	if (gate === undefined) throw new Error('batch output has no gate state');
	const optional = (present: boolean, label: string) => (present ? outcomeOf(frames, label) : null);
	return {
		gate: gate as GateState,
		controller: optional(Boolean(spec.gate), 'C'),
		ready: optional(Boolean(spec.gate), 'R'),
		abort: optional(Boolean(spec.gate?.abort), 'A'),
		phases: spec.phases.map((jobs, phase) =>
			jobs.map((_job, index) => outcomeOf(frames, `P${phase}.${index}`))
		),
		after: optional(Boolean(spec.after), 'Z')
	};
}

export function assertBatchOk(result: BatchResult): BatchResult {
	if (result.gate !== 'none' && result.gate !== 'ok') {
		const outcome = result.controller ?? { status: null, lines: [], stderr: '' };
		throw new BatchError(`gate (${result.gate})`, outcome, result);
	}
	const ordered: Array<[string, BatchOutcome | null]> = [
		...result.phases.flatMap((jobs, phase): Array<[string, BatchOutcome | null]> =>
			jobs.map((outcome, index) => [`phase ${phase} job ${index}`, outcome])
		),
		['after', result.after],
		['controller', result.controller]
	];
	const failed =
		ordered.find(([, outcome]) => outcome && outcome.status !== null && outcome.status !== 0) ??
		ordered.find(([, outcome]) => outcome && outcome.status === null);
	if (failed && failed[1]) throw new BatchError(failed[0], failed[1], result);
	return result;
}

export function createBatchCollector(
	expected: number,
	run: (jobs: BatchJob[]) => Promise<BatchOutcome[]>
): BatchCollector {
	if (!Number.isInteger(expected) || expected < 1) throw new Error('invalid collector size');
	const jobs: BatchJob[] = [];
	const waiting: Array<{ resolve(lines: string[]): void; reject(error: unknown): void }> = [];
	return {
		add(job: BatchJob): Promise<string[]> {
			if (jobs.length >= expected) return Promise.reject(new Error('the batch is already full'));
			const pending = new Promise<string[]>((resolve, reject) => {
				waiting.push({ resolve, reject });
			});
			jobs.push(job);
			if (jobs.length === expected) {
				run(jobs).then(
					(outcomes) =>
						waiting.forEach((entry, position) => {
							const outcome = outcomes[position];
							if (outcome && outcome.status === 0) entry.resolve(outcome.lines);
							else {
								entry.reject(
									new BatchJobError(
										`job ${position}`,
										outcome ? outcome.status : null,
										outcome ? outcome.stderr : 'no outcome'
									)
								);
							}
						}),
					(error: unknown) => waiting.forEach((entry) => entry.reject(error))
				);
			}
			return pending;
		}
	};
}

export interface SessionFrame {
	id: number;
	lines: string[];
}

export function sessionInput(token: string, id: number, sql: string): string {
	return `${sql}\n\\echo ${token}:${id}\n`;
}

export function createSessionReader(token: string): { push(chunk: string): SessionFrame[] } {
	let tail = '';
	let lines: string[] = [];
	const prefix = `${token}:`;
	return {
		push(chunk: string): SessionFrame[] {
			const frames: SessionFrame[] = [];
			const parts = (tail + chunk).split('\n');
			tail = parts.pop() ?? '';
			for (const line of parts) {
				if (line.startsWith(prefix) && /^\d+$/.test(line.slice(prefix.length))) {
					frames.push({ id: Number(line.slice(prefix.length)), lines });
					lines = [];
				} else if (line.length > 0) lines.push(line);
			}
			return frames;
		}
	};
}
