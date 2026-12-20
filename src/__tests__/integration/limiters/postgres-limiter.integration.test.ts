import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createChatPipeline } from '$lib/core/index.js';
import {
	MAX_LIMITER_TIMEOUT_MS,
	createSupabaseLimiter,
	hashLimiterKey,
	type RpcClient,
	type RpcResponse
} from '$lib/limiters/index.js';
import {
	BatchJobError,
	assertBatchOk,
	createBatchCollector,
	type BatchGate,
	type BatchJob,
	type BatchResult
} from './psql-batch.js';
import {
	PsqlError,
	type PsqlOptions,
	dockerAvailable,
	startScratchPostgres,
	type PsqlSession,
	type ScratchPostgres
} from './scratch-postgres.js';

const MIGRATION = readFileSync(
	new URL('../../../../migrations/002_rate_limits_secure.sql', import.meta.url),
	'utf8'
);
const ROLES_SETUP = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`;
const T0 = '2026-01-01T00:00:00.000Z';
const T0_MS = Date.parse(T0);
const SECRET = 'integration-secret-0123456789';

const available = dockerAvailable();
const ROWS_SQL = 'select limiter, key_hash, count from public.chat_rate_limits order by 1, 2;';
const ATTEMPT_SQL = [
	'create function pg_temp.attempt(stmt text) returns text language plpgsql as $f$',
	"begin execute stmt; return 'accepted'; exception when others then return sqlstate || '|' || sqlerrm; end $f$;"
].join('\n');
const attempt = (sql: string) => `select pg_temp.attempt($q$${sql.replace(/;\s*$/, '')}$q$);`;
const required = process.env.CHAT_BOT_REQUIRE_POSTGRES === '1';

function hash(n: number): string {
	return n.toString(16).padStart(64, '0');
}

function consumeSql(
	limiter: string,
	keyHash: string,
	windowMs: number,
	max: number,
	now?: string
): string {
	const at = now ? `, '${now}'::timestamptz` : '';
	return `select public.consume_rate_limit('${limiter}', '${keyHash}', ${windowMs}, ${max}${at});`;
}

interface Consumed {
	allowed: boolean;
	remaining: number;
	reset_at_ms: number;
}

function parse(lines: string[]): Consumed[] {
	return lines.map((line) => JSON.parse(line) as Consumed);
}

describe('postgres limiter prerequisites', () => {
	it('given CI requires Postgres, when Docker is probed, then a local Docker daemon answers', () => {
		if (required) expect(available).toBe(true);
		else expect(typeof available).toBe('boolean');
	});
});

describe('postgres limiter (scratch database)', { skip: !available }, () => {
	let db: ScratchPostgres;
	let resetSession: PsqlSession | undefined;
	const asService = (sql: string, vars?: Record<string, string>) =>
		db.psql(sql, { role: 'service_role', ...(vars ? { vars } : {}) });
	const asOwner = (sql: string) => db.psql(sql);

	async function rows(): Promise<string[]> {
		return asOwner(ROWS_SQL);
	}

	async function reset(): Promise<void> {
		if (!resetSession) throw new Error('the reset session is not open');
		await resetSession.run('truncate public.chat_rate_limits;');
	}

	let nextGate = 1000;
	const WAIT_BOUND = 6000;

	function waitUntil(condition: string): string {
		return `do $$ declare i integer := 0; begin loop exit when ${condition}; i := i + 1; if i > ${WAIT_BOUND} then raise exception 'gate bound exceeded'; end if; perform pg_sleep(0.005); end loop; end $$;`;
	}

	const advisoryWaiters = (key: number, n: number) =>
		`(select count(*) from pg_locks where locktype = 'advisory' and not granted and objid = ${key}) >= ${n}`;
	const rowWaiters = (n: number) =>
		`(select count(*) from pg_locks where locktype in ('transactionid', 'tuple') and not granted) >= ${n}`;
	const heldBy = (key: number) =>
		waitUntil(
			`exists (select 1 from pg_locks where locktype = 'advisory' and granted and objid = ${key})`
		);
	const service = (sql: string): BatchJob => ({ sql, role: 'service_role' });
	const terminate = (name: string) =>
		`select pg_terminate_backend(pid) from pg_stat_activity where application_name = '${name}';`;

	type Gate =
		| { kind: 'start' }
		| { kind: 'row'; lockSql: string; finish: 'commit' | 'rollback' }
		| { kind: 'hold'; lockSql: string };

	interface Gated {
		gate: BatchGate;
		prefix: string;
		key: number;
	}

	function gateOf(gate: Gate, waiters: number, prep = ''): Gated {
		const key = nextGate;
		nextGate += 2;
		const name = `gate-${key}`;
		const head = `set application_name = '${name}';\n${prep}\n`;
		let script: string;
		if (gate.kind === 'start') {
			script = `${head}select pg_advisory_lock(${key});\n${waitUntil(advisoryWaiters(key, waiters))}\nselect pg_advisory_unlock(${key});`;
		} else if (gate.kind === 'row') {
			script = `${head}begin;\n${gate.lockSql};\nselect pg_advisory_xact_lock(${key});\n${waitUntil(rowWaiters(waiters))}\n${gate.finish};`;
		} else {
			script = `${head}begin;\n${gate.lockSql};\nselect pg_advisory_xact_lock(${key});\nselect pg_advisory_xact_lock(${key + 1});\n${waitUntil(advisoryWaiters(key + 1, 1))}\ncommit;`;
		}
		return {
			gate: {
				controller: { sql: script },
				ready: { sql: heldBy(key) },
				abort: { sql: terminate(name) }
			},
			prefix: gate.kind === 'start' ? `select pg_advisory_lock_shared(${key});\n` : '',
			key
		};
	}

	async function runBatch(
		gated: Gated,
		phases: BatchJob[][],
		after?: string
	): Promise<BatchResult> {
		try {
			return assertBatchOk(
				await db.psqlBatch({
					gate: gated.gate,
					phases,
					...(after ? { after: { sql: after } } : {})
				})
			);
		} catch (error) {
			await asOwner(gated.gate.abort?.sql ?? 'select 1;').catch(() => undefined);
			throw error;
		}
	}

	async function race(
		gate: Gate,
		workers: string[],
		waiters = workers.length,
		prep = '',
		after?: string
	): Promise<{ outs: string[][]; rows: string[] }> {
		const gated = gateOf(gate, waiters, prep);
		const result = await runBatch(
			gated,
			[workers.map((worker) => service(gated.prefix + worker))],
			after
		);
		return {
			outs: result.phases[0].map((outcome) => outcome.lines),
			rows: result.after?.lines ?? []
		};
	}

	const lockRow = (limiter: string, keyHash: string) =>
		`select 1 from public.chat_rate_limits where limiter = '${limiter}' and key_hash = '${keyHash}' for update`;

	async function failure(sql: string, role?: string): Promise<string> {
		const options: PsqlOptions = role ? { role } : {};
		try {
			await db.psql(sql, options);
		} catch (error) {
			if (error instanceof PsqlError) {
				expect(error.exitCode).toBe(3);
				return error.stderr;
			}
			throw error;
		}
		throw new Error('expected the statement to fail');
	}

	beforeAll(async () => {
		db = await startScratchPostgres();
		await asOwner(ROLES_SETUP);
		await asOwner(MIGRATION);
		resetSession = db.openSession();
	}, 180_000);

	beforeEach(async () => {
		await reset();
	});

	afterAll(async () => {
		if (resetSession) await resetSession.close();
		if (db) await db.stop();
	}, 60_000);

	describe('security hygiene', () => {
		it('given the migration, when the catalog is read, then row level security is on and no policy exists', async () => {
			const flags = await asOwner(
				"select relrowsecurity from pg_class where oid = 'public.chat_rate_limits'::regclass;"
			);
			const policies = await asOwner(
				"select count(*) from pg_policies where tablename = 'chat_rate_limits';"
			);

			expect(flags).toEqual(['t']);
			expect(policies).toEqual(['0']);
		});

		it('given the migration, when table privileges are checked, then public, anon, authenticated and service_role hold none', async () => {
			const lines = await asOwner(`
				select r.rolname || ':' || p.priv || ':' || has_table_privilege(r.rolname, 'public.chat_rate_limits', p.priv)
				from (values ('anon'), ('authenticated'), ('service_role')) as r(rolname),
					(values ('select'), ('insert'), ('update'), ('delete'), ('truncate'), ('references'), ('trigger')) as p(priv)
				order by 1;
			`);
			const granted = lines.filter((line) => line.endsWith(':true'));
			const publicAcl = await asOwner(
				"select count(*) from pg_class c, aclexplode(c.relacl) a where c.oid = 'public.chat_rate_limits'::regclass and a.grantee = 0;"
			);

			expect(lines).toHaveLength(21);
			expect(granted).toEqual([]);
			expect(publicAcl).toEqual(['0']);
		});

		it('given both functions, when their definitions are read, then they are security definer with an empty search_path', async () => {
			const lines = await asOwner(`
				select proname || ':' || prosecdef || ':' || array_to_string(proconfig, ',')
				from pg_proc
				where pronamespace = 'public'::regnamespace and proname in ('consume_rate_limit', 'cleanup_rate_limits')
				order by 1;
			`);

			expect(lines).toEqual([
				'cleanup_rate_limits:true:search_path=""',
				'consume_rate_limit:true:search_path=""'
			]);
		});

		it('given both functions, when execute privileges are checked, then only service_role and the owner may run them', async () => {
			const lines = await asOwner(`
				select p.proname || ':' || r.rolname || ':' || has_function_privilege(r.rolname, p.oid, 'execute')
				from pg_proc p, (values ('anon'), ('authenticated'), ('service_role')) as r(rolname)
				where p.pronamespace = 'public'::regnamespace and p.proname in ('consume_rate_limit', 'cleanup_rate_limits')
				order by 1;
			`);
			const publicGrants = await asOwner(`
				select count(*) from pg_proc p, aclexplode(p.proacl) a
				where p.pronamespace = 'public'::regnamespace
					and p.proname in ('consume_rate_limit', 'cleanup_rate_limits') and a.grantee = 0;
			`);

			expect(lines).toEqual([
				'cleanup_rate_limits:anon:false',
				'cleanup_rate_limits:authenticated:false',
				'cleanup_rate_limits:service_role:true',
				'consume_rate_limit:anon:false',
				'consume_rate_limit:authenticated:false',
				'consume_rate_limit:service_role:true'
			]);
			expect(publicGrants).toEqual(['0']);
		});

		it('given anon and authenticated sessions, when they call the functions or read the table, then Postgres refuses every attempt', async () => {
			const statements = [
				consumeSql('chat', hash(1), 1000, 5),
				'select public.cleanup_rate_limits();',
				'select * from public.chat_rate_limits;',
				'delete from public.chat_rate_limits;'
			];
			const script = [
				ATTEMPT_SQL,
				...['anon', 'authenticated'].flatMap((role) => [
					`set role ${role};`,
					...statements.map(attempt),
					'reset role;'
				]),
				'set role service_role;',
				attempt('select * from public.chat_rate_limits;')
			].join('\n');

			const answers = await asOwner(script);

			const denied = [
				'function consume_rate_limit',
				'function cleanup_rate_limits',
				'table chat_rate_limits',
				'table chat_rate_limits'
			];
			expect(answers.map((answer) => answer.replace(/^42501\|permission denied for /, ''))).toEqual(
				[...denied, ...denied, 'table chat_rate_limits']
			);
			expect(await rows()).toEqual([]);
		});

		it('given a hostile search_path with a look-alike table first, when the function runs, then it still writes the real table', async () => {
			const lines = await asOwner(
				[
					'drop schema if exists evil cascade;',
					'create schema evil;',
					'create table evil.chat_rate_limits (limiter text, key_hash text, window_start timestamptz, expires_at timestamptz, count integer);',
					'set role service_role;',
					'set search_path = evil, public;',
					consumeSql('chat', hash(2), 60000, 5),
					'reset search_path;',
					'reset role;',
					ROWS_SQL,
					'select count(*) from evil.chat_rate_limits;',
					'drop schema evil cascade;'
				].join('\n')
			);

			expect((JSON.parse(lines[0]) as Consumed).allowed).toBe(true);
			expect(lines.slice(1)).toEqual([`chat|${hash(2)}|1`, '0']);
		});

		it('given the migration is applied a second time, when it runs, then it succeeds and keeps existing counters', async () => {
			const lines = await asOwner(
				`set role service_role;\n${consumeSql('chat', hash(3), 60000, 5)}\nreset role;\n${MIGRATION}\n${ROWS_SQL}`
			);

			expect(lines.slice(1)).toEqual([`chat|${hash(3)}|1`]);
		});
	});

	describe('consume semantics', () => {
		it('given a limit of 3, when one key consumes five times, then the first three pass with remaining 2, 1, 0 and the rest are denied', async () => {
			const out = parse(
				await asService(
					Array.from({ length: 5 }, () => consumeSql('chat', hash(10), 60000, 3, T0)).join('\n')
				)
			);

			expect(out.map((r) => [r.allowed, r.remaining])).toEqual([
				[true, 2],
				[true, 1],
				[true, 0],
				[false, 0],
				[false, 0]
			]);
			expect(out.every((r) => r.reset_at_ms === T0_MS + 60000)).toBe(true);
		});

		it('given denied attempts, when the row is read, then its count stops at limit plus one so the table never grows or overflows', async () => {
			await asService(
				Array.from({ length: 40 }, () => consumeSql('chat', hash(11), 60000, 3, T0)).join('\n')
			);

			expect(await rows()).toEqual([`chat|${hash(11)}|4`]);
		});

		it('given a window boundary, when calls land one millisecond before and exactly at expiry, then the first is counted and the second opens a new window', async () => {
			const at = (ms: number) => new Date(T0_MS + ms).toISOString();
			const out = parse(
				await asService(
					[
						consumeSql('chat', hash(12), 10000, 2, at(0)),
						consumeSql('chat', hash(12), 10000, 2, at(9999)),
						consumeSql('chat', hash(12), 10000, 2, at(9999)),
						consumeSql('chat', hash(12), 10000, 2, at(10000)),
						consumeSql('chat', hash(12), 10000, 2, at(10000))
					].join('\n')
				)
			);

			expect(out.map((r) => [r.allowed, r.remaining, r.reset_at_ms - T0_MS])).toEqual([
				[true, 1, 10000],
				[true, 0, 10000],
				[false, 0, 10000],
				[true, 1, 20000],
				[true, 0, 20000]
			]);
		});

		it('given the clock moves backwards, when a call arrives earlier than the window start, then it counts in the same window and does not reset', async () => {
			const out = parse(
				await asService(
					[
						consumeSql('chat', hash(13), 60000, 2, T0),
						consumeSql('chat', hash(13), 60000, 2, new Date(T0_MS - 3600000).toISOString()),
						consumeSql('chat', hash(13), 60000, 2, new Date(T0_MS - 7200000).toISOString())
					].join('\n')
				)
			);

			expect(out.map((r) => [r.allowed, r.remaining])).toEqual([
				[true, 1],
				[true, 0],
				[false, 0]
			]);
		});

		it('given the limit is lowered inside a live window, when the next call arrives, then the stored count is capped to the new limit plus one and denied', async () => {
			const lines = await asOwner(
				[
					'set role service_role;',
					...Array.from({ length: 5 }, () => consumeSql('chat', hash(14), 60000, 9, T0)),
					consumeSql('chat', hash(14), 60000, 2, T0),
					'reset role;',
					ROWS_SQL
				].join('\n')
			);

			expect(parse([lines[5]])[0]).toMatchObject({ allowed: false, remaining: 0 });
			expect(lines.slice(6)).toEqual([`chat|${hash(14)}|3`]);
		});

		it('given two limiter names and two keys, when they consume the same numbers, then each pair keeps its own counter', async () => {
			const out = parse(
				await asService(
					[
						consumeSql('chat-hour', hash(15), 60000, 1, T0),
						consumeSql('chat-day', hash(15), 60000, 1, T0),
						consumeSql('chat-hour', hash(16), 60000, 1, T0),
						consumeSql('chat-hour', hash(15), 60000, 1, T0)
					].join('\n')
				)
			);

			expect(out.map((r) => r.allowed)).toEqual([true, true, true, false]);
			expect(await rows()).toHaveLength(3);
		});

		it('given the database clock, when no time is passed, then the reset time is one window after a moment between two reads of the same database clock', async () => {
			const stamp = 'select floor(extract(epoch from clock_timestamp()) * 1000)::bigint;';
			const lines = await asService(
				`${stamp}\n${consumeSql('chat', hash(17), 3600000, 5)}\n${stamp.replace('floor', 'ceil')}`
			);

			const before = Number(lines[0]);
			const after = Number(lines[2]);
			const resetAt = (JSON.parse(lines[1]) as Consumed).reset_at_ms;
			expect(resetAt - 3600000).toBeGreaterThanOrEqual(before);
			expect(resetAt - 3600000).toBeLessThanOrEqual(after);
		});
	});

	describe('invalid arguments', () => {
		const GOOD = hash(20);
		const cases: Array<[string, string]> = [
			['an upper case limiter name', consumeSql('Chat', GOOD, 1000, 5)],
			['a limiter name with a space', consumeSql('chat bot', GOOD, 1000, 5)],
			['an empty limiter name', consumeSql('', GOOD, 1000, 5)],
			['a 65 character limiter name', consumeSql('a'.repeat(65), GOOD, 1000, 5)],
			['a short key hash', consumeSql('chat', 'abc', 1000, 5)],
			['an upper case key hash', consumeSql('chat', 'A'.repeat(64), 1000, 5)],
			['a raw identifier instead of a hash', consumeSql('chat', 'user-123@example.com', 1000, 5)],
			['a zero window', consumeSql('chat', GOOD, 0, 5)],
			['a window over one year', consumeSql('chat', GOOD, 31536000001, 5)],
			['a zero limit', consumeSql('chat', GOOD, 1000, 0)],
			['a limit over one million', consumeSql('chat', GOOD, 1000, 1000001)],
			['a null limit', `select public.consume_rate_limit('chat', '${GOOD}', 1000, null);`],
			['a null window', `select public.consume_rate_limit('chat', '${GOOD}', null, 5);`],
			['a null key hash', `select public.consume_rate_limit('chat', null, 1000, 5);`],
			['a null limiter', `select public.consume_rate_limit(null, '${GOOD}', 1000, 5);`]
		];

		it('given every invalid argument set, when consumed, then each fails with the fixed message and no echo of the input', async () => {
			const script = [
				ATTEMPT_SQL,
				'set role service_role;',
				...cases.map(([, sql]) => attempt(sql)),
				'reset role;',
				ROWS_SQL
			].join('\n');

			const answers = await asOwner(script);

			expect(answers).toEqual(cases.map(() => '22023|invalid rate limit arguments'));
		});

		it('given an invalid call as a whole statement, when it fails, then the error text echoes nothing and no row is written', async () => {
			const stderr = await failure(cases[6][1], 'service_role');

			expect(stderr).toContain('invalid rate limit arguments');
			expect(stderr).not.toContain('user-123');
			expect(await rows()).toEqual([]);
		});

		it('given a timestamp that is not finite, when consume or cleanup runs, then it fails with the fixed message and writes no row', async () => {
			const statements = ['infinity', '-infinity'].flatMap((at) => [
				attempt(consumeSql('chat', hash(21), 1000, 5, at)),
				attempt(`select public.cleanup_rate_limits(10, '${at}'::timestamptz)`)
			]);

			const answers = await asOwner(
				[ATTEMPT_SQL, 'set role service_role;', ...statements, 'reset role;', ROWS_SQL].join('\n')
			);

			expect(answers).toEqual(statements.map(() => '22023|invalid rate limit arguments'));
		});

		it('given a direct insert by the owner, when its name, hash, count or window breaks a table rule, then the check constraint refuses it', async () => {
			const base = (limiter: string, keyHash: string, count: number, expires: string) =>
				`insert into public.chat_rate_limits values ('${limiter}', '${keyHash}', now(), ${expires}, ${count})`;
			const cases = [
				base('Chat', hash(22), 1, "now() + interval '1 hour'"),
				base('', hash(22), 1, "now() + interval '1 hour'"),
				base('chat', 'abc', 1, "now() + interval '1 hour'"),
				base('chat', 'G'.repeat(64), 1, "now() + interval '1 hour'"),
				base('chat', hash(22), 0, "now() + interval '1 hour'"),
				base('chat', hash(22), 1, "now() - interval '1 hour'")
			];
			const script = [
				'create function pg_temp.attempt(stmt text) returns text language plpgsql as $f$',
				"begin execute stmt; return 'accepted'; exception when others then return sqlstate || '|' || (regexp_match(sqlerrm, 'constraint \"([a-z_]+)\"'))[1]; end $f$;",
				...cases.map(attempt),
				ROWS_SQL
			].join('\n');

			const answers = await asOwner(script);

			expect(answers).toEqual([
				'23514|chat_rate_limits_limiter_check',
				'23514|chat_rate_limits_limiter_check',
				'23514|chat_rate_limits_key_hash_check',
				'23514|chat_rate_limits_key_hash_check',
				'23514|chat_rate_limits_count_check',
				'23514|chat_rate_limits_window_check'
			]);
		});

		it('given a bad batch size, when cleanup runs, then it fails with the same fixed message', async () => {
			const script = [
				ATTEMPT_SQL,
				'set role service_role;',
				...['0', '100001', 'null'].map((batch) =>
					attempt(`select public.cleanup_rate_limits(${batch})`)
				)
			].join('\n');

			expect(await asOwner(script)).toEqual(Array(3).fill('22023|invalid rate limit arguments'));
		});
	});

	describe('concurrency', () => {
		const worker = (keyHash: string, limit: number, calls: number, limiter = 'chat') =>
			Array.from({ length: calls }, () => consumeSql(limiter, keyHash, 3600000, limit)).join('\n');
		const sortedRemaining = (all: Consumed[]) =>
			all
				.filter((r) => r.allowed)
				.map((r) => r.remaining)
				.sort((a, b) => a - b);
		const asServiceSql = (sql: string) => `set role service_role;\n${sql}\nreset role;`;

		it('given eight sessions all blocked on one locked row, when the lock is released, then exactly the limit passes and each remaining value is handed out once', async () => {
			const k = hash(30);

			const { outs, rows: after } = await race(
				{ kind: 'row', lockSql: lockRow('chat', k), finish: 'commit' },
				Array.from({ length: 8 }, () => worker(k, 3, 3)),
				8,
				asServiceSql(consumeSql('chat', k, 3600000, 3)),
				ROWS_SQL
			);
			const all = outs.flatMap(parse);

			expect(all).toHaveLength(24);
			expect(sortedRemaining(all)).toEqual([0, 1]);
			expect(all.filter((r) => !r.allowed).every((r) => r.remaining === 0)).toBe(true);
			expect(after).toEqual([`chat|${k}|4`]);
		});

		it('given a deliberately non-atomic reference function, when it runs through the same gate, then more calls than the limit are allowed, so the harness can see a lost update', async () => {
			const probe = `
				drop schema if exists probe cascade;
				create schema probe;
				create table probe.counter (key text primary key, count integer not null);
				create function probe.consume(p_key text, p_max integer) returns jsonb language plpgsql as $f$
				declare v integer;
				begin
					select c.count into v from probe.counter c where c.key = p_key;
					v := coalesce(v, 0);
					insert into probe.counter as c (key, count) values (p_key, v + 1)
						on conflict (key) do update set count = v + 1;
					return jsonb_build_object('allowed', v < p_max);
				end $f$;
				grant usage on schema probe to service_role;
				grant all on probe.counter to service_role;
				insert into probe.counter values ('k', 1);
			`;
			let cleaned = false;
			try {
				const call = "select probe.consume('k', 3);";

				const { outs, rows: after } = await race(
					{
						kind: 'row',
						lockSql: "select 1 from probe.counter where key = 'k' for update",
						finish: 'commit'
					},
					Array.from({ length: 8 }, () => call),
					8,
					probe,
					"select count from probe.counter where key = 'k';\ndrop schema if exists probe cascade;"
				);
				const allowed = outs
					.flat()
					.filter((line) => (JSON.parse(line) as { allowed: boolean }).allowed);
				cleaned = true;

				expect(allowed.length).toBeGreaterThan(3);
				expect(allowed).toHaveLength(8);
				expect(after).toEqual(['2']);
			} finally {
				if (!cleaned) await asOwner('drop schema if exists probe cascade;').catch(() => undefined);
			}
		});

		it('given sessions on several keys and several limiter names released together, when they consume, then every limiter and key pair gets exactly its own limit', async () => {
			const pairs = [
				['chat-a', hash(31)],
				['chat-a', hash(32)],
				['chat-b', hash(31)],
				['chat-b', hash(32)]
			];
			const workers = pairs.flatMap(([limiter, k]) => [
				worker(k, 7, 6, limiter),
				worker(k, 7, 6, limiter)
			]);

			const { outs, rows: after } = await race(
				{ kind: 'start' },
				workers,
				workers.length,
				'',
				ROWS_SQL
			);

			pairs.forEach((_pair, index) => {
				const mine = [outs[index * 2], outs[index * 2 + 1]].flatMap(parse);
				expect(mine.filter((r) => r.allowed)).toHaveLength(7);
				expect(sortedRemaining(mine)).toEqual([0, 1, 2, 3, 4, 5, 6]);
			});
			expect(after).toEqual(pairs.map(([limiter, k]) => `${limiter}|${k}|8`).sort());
		});

		it('given an expired row locked by another transaction and six racing sessions, when the lock is released, then the window resets once and exactly the limit passes', async () => {
			const k = hash(34);

			const { outs, rows: after } = await race(
				{ kind: 'row', lockSql: lockRow('chat', k), finish: 'commit' },
				Array.from({ length: 6 }, () => worker(k, 10, 5)),
				6,
				asServiceSql(consumeSql('chat', k, 1000, 2, '2020-01-01T00:00:00Z')),
				ROWS_SQL
			);
			const all = outs.flatMap(parse);

			expect(all.filter((r) => r.allowed)).toHaveLength(10);
			expect(sortedRemaining(all)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
			expect(after).toEqual([`chat|${k}|11`]);
		});

		it('given twelve first calls blocked behind an uncommitted insert of the same key, when it rolls back, then they race the insert, one row exists and the limit holds', async () => {
			const k = hash(35);

			const { outs, rows: after } = await race(
				{
					kind: 'row',
					lockSql: `insert into public.chat_rate_limits values ('chat', '${k}', now(), now() + interval '1 hour', 1)`,
					finish: 'rollback'
				},
				Array.from({ length: 12 }, () => worker(k, 4, 1)),
				12,
				'',
				ROWS_SQL
			);
			const all = outs.flatMap(parse);

			expect(all.filter((r) => r.allowed)).toHaveLength(4);
			expect(sortedRemaining(all)).toEqual([0, 1, 2, 3]);
			expect(after).toEqual([`chat|${k}|5`]);
		});

		it('given cleanup sessions and consuming sessions on one expired locked row, when the lock is released, then the cleanups delete nothing and the refreshed row survives with every consume counted', async () => {
			const k = hash(36);
			const cleanup = 'select public.cleanup_rate_limits();';

			const gated = gateOf(
				{ kind: 'row', lockSql: lockRow('chat', k), finish: 'commit' },
				4,
				asServiceSql(consumeSql('chat', k, 1000, 100, '2020-01-01T00:00:00Z'))
			);
			const result = await runBatch(
				gated,
				[
					[service(cleanup), service(cleanup)],
					Array.from({ length: 4 }, () => service(worker(k, 100, 5)))
				],
				ROWS_SQL
			);
			const [cleanups, consumers] = result.phases.map((phase) =>
				phase.map((outcome) => outcome.lines)
			);

			expect(cleanups).toEqual([['0'], ['0']]);
			expect(consumers.flatMap(parse).filter((r) => r.allowed)).toHaveLength(20);
			expect(result.after?.lines).toEqual([`chat|${k}|20`]);
		});

		it('given a row locked by another transaction, when cleanup runs, then it skips the locked expired row at once and deletes it only after the lock is gone', async () => {
			const k = hash(37);
			const sweep = `set role service_role;\nselect public.cleanup_rate_limits();\nreset role;\n${ROWS_SQL}`;
			const gated = gateOf(
				{ kind: 'hold', lockSql: lockRow('chat', k) },
				1,
				asServiceSql(consumeSql('chat', k, 1000, 5, '2020-01-01T00:00:00Z'))
			);

			const result = await runBatch(
				gated,
				[[{ sql: sweep }], [service(`select pg_advisory_lock_shared(${gated.key + 1});`)]],
				sweep
			);

			expect(result.phases[0][0].lines).toEqual(['0', `chat|${k}|1`]);
			expect(result.after?.lines).toEqual(['1']);
		});
	});

	describe('expiry and cleanup', () => {
		it('given 25 expired rows and 5 live rows, when cleanup runs in batches of 10, then only expired rows are deleted, 10 at a time, and the live rows stay', async () => {
			const script = [
				'set role service_role;',
				...Array.from({ length: 25 }, (_, i) =>
					consumeSql('chat', hash(100 + i), 1000, 5, '2020-01-01T00:00:00Z')
				),
				...Array.from({ length: 5 }, (_, i) => consumeSql('chat', hash(200 + i), 3600000, 5)),
				...Array.from({ length: 4 }, () => 'select public.cleanup_rate_limits(10);'),
				'reset role;',
				ROWS_SQL
			].join('\n');

			const lines = await asOwner(script);

			expect(lines.slice(30, 34)).toEqual(['10', '10', '5', '0']);
			expect(lines.slice(34)).toEqual(
				Array.from({ length: 5 }, (_, i) => `chat|${hash(200 + i)}|1`)
			);
		});

		it('given a row that expires exactly at the cleanup time, when cleanup runs with that time, then it is deleted, and one millisecond earlier it is kept', async () => {
			const early = new Date(T0_MS + 9999).toISOString();
			const exact = new Date(T0_MS + 10000).toISOString();

			const lines = await asOwner(
				[
					'set role service_role;',
					consumeSql('chat', hash(40), 10000, 5, T0),
					`select public.cleanup_rate_limits(10, '${early}'::timestamptz);`,
					`select public.cleanup_rate_limits(10, '${exact}'::timestamptz);`
				].join('\n')
			);

			expect(lines.slice(1)).toEqual(['0', '1']);
		});
	});

	describe('supabase limiter against the real function', () => {
		const literal = (value: unknown) => `'${String(value).replace(/'/g, "''")}'`;

		function client(run: (sql: string) => Promise<string[]>): RpcClient {
			return {
				async rpc(fn: string, args: Record<string, unknown>): Promise<RpcResponse> {
					if (fn !== 'consume_rate_limit' && fn !== 'cleanup_rate_limits') {
						throw new Error('unexpected rpc');
					}
					const names = Object.keys(args);
					for (const name of names) {
						if (!/^p_[a-z_]+$/.test(name)) throw new Error('unexpected argument');
					}
					const list = names.map((name) => `${name} => ${literal(args[name])}`).join(', ');
					try {
						const lines = await run(`select public.${fn}(${list});`);
						return { data: JSON.parse(lines[0]) as unknown, error: null };
					} catch (error) {
						return {
							data: null,
							error:
								error instanceof PsqlError || error instanceof BatchJobError
									? { message: error.stderr }
									: error
						};
					}
				}
			};
		}

		it('given a limit of 2, when one user consumes three times through the limiter, then two pass, the third is denied with the window end and the stored key is only a hash', async () => {
			const session = db.openSession({ role: 'service_role' });
			const limiter = createSupabaseLimiter({
				name: 'chat-hour',
				limit: 2,
				windowMs: 60000,
				client: client((sql) => session.run(sql)),
				secret: SECRET,
				timeoutMs: MAX_LIMITER_TIMEOUT_MS,
				now: () => T0_MS
			});
			const ctx = { userId: 'user-123@example.com' };

			const results = [];
			try {
				for (let i = 0; i < 3; i += 1)
					results.push(await limiter.consume('user-123@example.com', ctx));
			} finally {
				await session.close();
			}

			expect(results).toEqual([
				{ allowed: true, remaining: 1, resetAt: T0_MS + 60000 },
				{ allowed: true, remaining: 0, resetAt: T0_MS + 60000 },
				{ allowed: false, remaining: 0, resetAt: T0_MS + 60000 }
			]);
			const expected = await hashLimiterKey(SECRET, 'chat-hour', 'user-123@example.com');
			const stored = await asOwner(`${ROWS_SQL}\nselect * from public.chat_rate_limits;`);
			expect(stored[0]).toBe(`chat-hour|${expected}|3`);
			expect(stored.join('\n')).not.toContain('user-123');
			expect(stored.join('\n')).not.toContain('example.com');
		});

		it('given twelve consumes released together through one limiter with a limit of 3, when they settle, then exactly three are allowed', async () => {
			const gated = gateOf({ kind: 'start' }, 12);
			let batchError: unknown;
			const collector = createBatchCollector(12, async (jobs) => {
				try {
					return (await runBatch(gated, [jobs])).phases[0];
				} catch (error) {
					batchError = error;
					throw error;
				}
			});
			const limiter = createSupabaseLimiter({
				name: 'chat-hour',
				limit: 3,
				windowMs: 3600000,
				client: client((sql) => collector.add(service(gated.prefix + sql))),
				secret: SECRET,
				timeoutMs: MAX_LIMITER_TIMEOUT_MS
			});

			const results = await Promise.all(
				Array.from({ length: 12 }, () => limiter.consume('shared', { userId: null }))
			).catch((error: unknown) => {
				throw batchError ?? error;
			});

			expect(results.filter((r) => r.allowed)).toHaveLength(3);
			expect(
				results
					.filter((r) => r.allowed)
					.map((r) => r.remaining ?? -1)
					.sort((a, b) => a - b)
			).toEqual([0, 1, 2]);
		});

		it('given a per-limiter key and the chat pipeline, when a client sends three messages, then the third is RATE_LIMITED naming the limiter with a retry hint', async () => {
			const clock = T0_MS;
			const session = db.openSession({ role: 'service_role' });
			const limiter = createSupabaseLimiter({
				name: 'chat-ip',
				limit: 2,
				windowMs: 60000,
				client: client((sql) => session.run(sql)),
				secret: SECRET,
				timeoutMs: MAX_LIMITER_TIMEOUT_MS,
				now: () => clock,
				key: (ctx) => `ip:${ctx.clientId ?? 'none'}`
			});
			const pipeline = createChatPipeline({
				limiters: [limiter],
				now: () => clock,
				generate: async () => ({ text: 'ok' })
			});
			const ctx = { userId: 'someone', clientId: '203.0.113.9' };

			let first;
			let second;
			let third;
			let other;
			try {
				first = await pipeline.handle({ body: { message: 'hi' } }, ctx);
				second = await pipeline.handle({ body: { message: 'hi' } }, ctx);
				[third, other] = await Promise.all([
					pipeline.handle({ body: { message: 'hi' } }, ctx),
					pipeline.handle(
						{ body: { message: 'hi' } },
						{ userId: 'someone', clientId: '203.0.113.10' }
					)
				]);
			} finally {
				await session.close();
			}

			expect([first.ok, second.ok, third.ok]).toEqual([true, true, false]);
			expect(third).toMatchObject({
				ok: false,
				code: 'RATE_LIMITED',
				limiter: 'chat-ip',
				retryAfterMs: 60000
			});
			expect(other.ok).toBe(true);
			const stored = (await asOwner('select limiter, key_hash from public.chat_rate_limits;')).join(
				'\n'
			);
			expect(stored).not.toContain('203.0.113');
		});

		it('given the limiter cleanup, when expired rows exist, then it deletes them through the real function and returns the count', async () => {
			const session = db.openSession({ role: 'service_role' });
			const limiter = createSupabaseLimiter({
				name: 'chat-hour',
				limit: 3,
				windowMs: 60000,
				client: client((sql) => session.run(sql)),
				secret: SECRET,
				timeoutMs: MAX_LIMITER_TIMEOUT_MS
			});
			let first;
			let second;
			try {
				await session.run(
					Array.from({ length: 3 }, (_, i) =>
						consumeSql('chat', hash(300 + i), 1000, 5, '2020-01-01T00:00:00Z')
					).join('\n')
				);
				first = await limiter.cleanup(2);
				second = await limiter.cleanup(2);
			} finally {
				await session.close();
			}

			expect([first, second]).toEqual([2, 1]);
		});
	});
});
