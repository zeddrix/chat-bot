import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chainProviders } from '../../../lib/providers/chain.js';
import * as providers from '../../../lib/providers/index.js';
import * as server from '../../../lib/server.js';
import { ProviderError } from '../../../lib/providers/errors.js';
import {
	createMetricsHealth,
	parsePrometheusMetric,
	withHealthCheck
} from '../../../lib/providers/health.js';
import { openAICompatible } from '../../../lib/providers/openai-compatible.js';
import type {
	ChainOptions,
	ChatProvider,
	HealthCheckOptions,
	MetricsHealthOptions,
	ProviderErrorCode,
	ProviderEvent,
	ProviderHealth,
	ProviderHealthVerdict,
	ProviderRequest,
	ProviderResult,
	ProviderSkipReason,
	ProviderTimeoutPhase
} from '../../../lib/providers/types.js';

const T0 = Date.UTC(2026, 11, 19, 10, 0, 0);
const METRICS_URL = 'https://llm.example.test/metrics';
const ACCESS = {
	'CF-Access-Client-Id': 'access-id.example',
	'CF-Access-Client-Secret': 'access-secret-value'
};
const REQUEST: ProviderRequest = {
	system: 'You answer support questions.',
	messages: [{ role: 'user', content: 'Where is the settings page?' }]
};

function clock(start = T0) {
	let current = start;
	return {
		now: () => current,
		advance(ms: number) {
			current += ms;
		}
	};
}

function exposition(running: number | string, waiting: number | string): string {
	return [
		'# HELP vllm:num_requests_running Number of requests in model execution batches.',
		'# TYPE vllm:num_requests_running gauge',
		`vllm:num_requests_running{engine="0",model_name="qwen3.8-27b-nvfp4"} ${running}`,
		'# HELP vllm:num_requests_waiting Number of requests waiting to be processed.',
		'# TYPE vllm:num_requests_waiting gauge',
		`vllm:num_requests_waiting{engine="0",model_name="qwen3.8-27b-nvfp4"} ${waiting}`,
		'vllm:kv_cache_usage_perc{engine="0",model_name="qwen3.8-27b-nvfp4"} 0.09',
		''
	].join('\n');
}

type MetricsReply = { status?: number; body?: string } | 'hang' | 'network' | 'stallBody';

interface MetricsCall {
	url: string;
	method: string;
	headers: Headers;
	signal: AbortSignal | null;
	redirect: RequestRedirect | undefined;
	body: unknown;
}

function metricsFetch(script: (call: MetricsCall, index: number) => MetricsReply) {
	const calls: MetricsCall[] = [];
	const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const call: MetricsCall = {
			url: String(input),
			method: init?.method ?? 'GET',
			headers: new Headers(init?.headers),
			signal: init?.signal ?? null,
			redirect: init?.redirect,
			body: init?.body ?? null
		};
		calls.push(call);
		const reply = script(call, calls.length - 1);
		if (reply === 'network') throw new TypeError('fetch failed');
		if (reply === 'hang') {
			return new Promise<Response>((_, reject) => {
				init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
			});
		}
		if (reply === 'stallBody') {
			return new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), {
				status: 200
			});
		}
		return new Response(reply.body ?? exposition(0, 0), { status: reply.status ?? 200 });
	});
	return { fetch: fn as unknown as typeof fetch, calls };
}

function gatedFetch() {
	const gates: Array<(reply: Response) => void> = [];
	const calls: MetricsCall[] = [];
	const fn = vi.fn(
		(input: string | URL | Request, init?: RequestInit) =>
			new Promise<Response>((resolve) => {
				calls.push({
					url: String(input),
					method: init?.method ?? 'GET',
					headers: new Headers(init?.headers),
					signal: init?.signal ?? null,
					redirect: init?.redirect,
					body: init?.body ?? null
				});
				gates.push(resolve);
			})
	);
	return {
		fetch: fn as unknown as typeof fetch,
		calls,
		release(index: number, body: string, status = 200) {
			gates[index](new Response(body, { status }));
		}
	};
}

function health(
	script: (call: MetricsCall, index: number) => MetricsReply,
	options: Partial<MetricsHealthOptions> = {}
) {
	const time = clock();
	const { fetch, calls } = metricsFetch(script);
	const probe = createMetricsHealth({
		metricsUrl: METRICS_URL,
		fetch,
		now: time.now,
		...options
	});
	return { probe, calls, time };
}

function fakeProvider(
	name: string,
	behavior: (request: ProviderRequest) => Promise<ProviderResult> | ProviderResult
) {
	const generate = vi.fn(async (request: ProviderRequest) => behavior(request));
	const provider: ChatProvider = { name, generate };
	return { provider, generate };
}

function answer(name: string, text = `${name} answer`): ProviderResult {
	return { text, provider: name, model: `${name}-model` };
}

function failing(name: string, code: ProviderErrorCode, details: { retryAfterMs?: number } = {}) {
	return fakeProvider(name, () => {
		throw new ProviderError(code, name, details);
	});
}

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(ProviderError);
		return error as ProviderError;
	}
	throw new Error('expected a rejection');
}

function events() {
	const list: ProviderEvent[] = [];
	return { list, onEvent: (event: ProviderEvent) => void list.push(event) };
}

async function within<T>(promise: Promise<T>, ms = 2000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadlock = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('deadlock: did not settle')), ms);
	});
	try {
		return await Promise.race([promise, deadlock]);
	} finally {
		clearTimeout(timer);
	}
}

describe('provider entries', () => {
	it('given the providers and server entries, when their exports are listed, then the busy check, wrapper, chain and parser are exposed and identical', () => {
		const entry = providers as Record<string, unknown>;
		const listed = {
			createMetricsHealth,
			withHealthCheck,
			chainProviders,
			parsePrometheusMetric
		};
		for (const [name, fn] of Object.entries(listed)) {
			expect(typeof entry[name], name).toBe('function');
			expect(entry[name], name).toBe(fn);
			expect((server as Record<string, unknown>)[name], name).toBe(fn);
		}
	});
});

describe('parsePrometheusMetric', () => {
	it('given a vLLM exposition, when parsed, then the named series is read and similarly named series, comments and other metrics are ignored', () => {
		const text = [
			exposition(1, 2),
			'vllm:num_requests_running_total{engine="0"} 99',
			'vllm:num_requests_waiting_by_reason{reason="capacity"} 7'
		].join('\n');

		expect(parsePrometheusMetric(text, 'vllm:num_requests_running')).toBe(1);
		expect(parsePrometheusMetric(text, 'vllm:num_requests_waiting')).toBe(2);
		expect(parsePrometheusMetric(text, 'vllm:kv_cache_usage_perc')).toBe(0.09);
	});

	it('given several series, no labels, exponents, timestamps and braces inside label values, when parsed, then the values are read and summed', () => {
		const text = [
			'# TYPE queue_depth gauge',
			'queue_depth{engine="0"} 1',
			'queue_depth{engine="1",note="a } b \\" c"} 2.5e0 1700000000000',
			'queue_depth 1E1',
			'  '
		].join('\n');

		expect(parsePrometheusMetric(text, 'queue_depth')).toBe(13.5);
		expect(parsePrometheusMetric('depth 4\r\nother 1\r\n', 'depth')).toBe(4);
	});

	it('given a missing metric, a NaN, infinite, negative or garbled value, when parsed, then nothing is returned', () => {
		expect(parsePrometheusMetric('', 'depth')).toBeUndefined();
		expect(parsePrometheusMetric('<html>502 Bad Gateway</html>', 'depth')).toBeUndefined();
		expect(parsePrometheusMetric('other 1', 'depth')).toBeUndefined();
		for (const value of ['NaN', '+Inf', 'Inf', '-1', '1,5', 'abc', '']) {
			expect(parsePrometheusMetric(`depth{a="b"} ${value}`, 'depth'), value).toBeUndefined();
		}
		expect(parsePrometheusMetric('depth 1\ndepth{a="b"} NaN', 'depth')).toBeUndefined();
	});
});

describe('createMetricsHealth reading', () => {
	it('given bad options, when created, then it throws', () => {
		const make = (options: Record<string, unknown>) =>
			createMetricsHealth({ metricsUrl: METRICS_URL, ...options } as MetricsHealthOptions);
		expect(() => createMetricsHealth({} as MetricsHealthOptions)).toThrow(TypeError);
		expect(() => make({ metricsUrl: '' })).toThrow(TypeError);
		for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5']) {
			expect(() => make({ timeoutMs: bad }), `timeoutMs ${String(bad)}`).toThrow(TypeError);
		}
		for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, '5']) {
			expect(() => make({ ttlMs: bad }), `ttlMs ${String(bad)}`).toThrow(TypeError);
			expect(() => make({ failureTtlMs: bad }), `failureTtlMs ${String(bad)}`).toThrow(TypeError);
		}
		for (const bad of [0, -1, 1.5, Number.NaN, '2']) {
			expect(() => make({ skipWhenRunning: bad }), `running ${String(bad)}`).toThrow(TypeError);
			expect(() => make({ skipWhenWaiting: bad }), `waiting ${String(bad)}`).toThrow(TypeError);
		}
		for (const badUrl of [
			'ftp://llm.example.test/metrics',
			'file:///etc/hosts',
			'javascript:alert(1)',
			'/metrics',
			'not a url',
			42
		]) {
			expect(() => make({ metricsUrl: badUrl }), String(badUrl)).toThrow(TypeError);
		}
		expect(() => make({ metricsUrl: 'http://127.0.0.1:8000/metrics' })).not.toThrow();
		expect(() => make({ runningMetric: '' })).toThrow(TypeError);
		expect(() => make({ waitingMetric: 3 })).toThrow(TypeError);
	});

	it('given an idle box, when checked, then the verdict is ok with the counts and the metrics are fetched with GET and the extra headers', async () => {
		const { probe, calls } = health(() => ({ body: exposition(0, 0) }), { headers: ACCESS });

		const verdict = await probe.check();

		expect(verdict).toMatchObject({ ok: true, running: 0, waiting: 0, cached: false });
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(METRICS_URL);
		expect(calls[0].method).toBe('GET');
		expect(calls[0].body).toBeNull();
		expect(calls[0].headers.get('cf-access-client-id')).toBe(ACCESS['CF-Access-Client-Id']);
		expect(calls[0].headers.get('cf-access-client-secret')).toBe(ACCESS['CF-Access-Client-Secret']);
		expect(calls[0].signal).toBeInstanceOf(AbortSignal);
		expect(calls[0].redirect).toBe('error');
	});

	it('given counts around the thresholds, when checked, then waiting at 1 or running at 2 is busy by default and both thresholds and metric names are configurable', async () => {
		const table: Array<{
			running: number;
			waiting: number;
			options: Partial<MetricsHealthOptions>;
			busy: boolean;
		}> = [
			{ running: 0, waiting: 0, options: {}, busy: false },
			{ running: 1, waiting: 0, options: {}, busy: false },
			{ running: 2, waiting: 0, options: {}, busy: true },
			{ running: 0, waiting: 1, options: {}, busy: true },
			{ running: 1, waiting: 0, options: { skipWhenRunning: 1 }, busy: true },
			{ running: 0, waiting: 2, options: { skipWhenWaiting: 3 }, busy: false },
			{ running: 0, waiting: 3, options: { skipWhenWaiting: 3 }, busy: true },
			{ running: 7, waiting: 0, options: { skipWhenRunning: 8 }, busy: false }
		];
		for (const row of table) {
			const { probe } = health(() => ({ body: exposition(row.running, row.waiting) }), row.options);
			const verdict = await probe.check();
			expect(verdict.ok, JSON.stringify(row)).toBe(!row.busy);
			expect(verdict).toMatchObject({ running: row.running, waiting: row.waiting });
			if (row.busy) expect(verdict).toMatchObject({ reason: 'busy' });
		}

		const custom = health(() => ({ body: 'my_active 1\nmy_queued 0\n' }), {
			runningMetric: 'my_active',
			waitingMetric: 'my_queued',
			skipWhenRunning: 1
		});
		expect(await custom.probe.check()).toMatchObject({ ok: false, reason: 'busy', running: 1 });
	});

	it('given an unreachable box, an error status or a body that is not metrics, when checked, then the verdict says why and never throws', async () => {
		const cases: Array<[MetricsReply, ProviderSkipReason]> = [
			['network', 'unreachable'],
			[{ status: 503, body: 'down' }, 'unreachable'],
			[{ status: 401, body: 'denied' }, 'unreachable'],
			[{ body: '<html>login</html>' }, 'invalid'],
			[{ body: 'vllm:num_requests_running{a="b"} 0\n' }, 'invalid'],
			[{ body: exposition('NaN', 0) }, 'invalid']
		];
		for (const [reply, reason] of cases) {
			const { probe } = health(() => reply);
			expect(await probe.check(), JSON.stringify(reply)).toMatchObject({ ok: false, reason });
		}
	});

	it('given a box that answers slower than the timeout, when checked, then the read is aborted and the verdict is slow', async () => {
		const { probe, calls } = health(() => 'hang', { timeoutMs: 20 });

		const verdict = await within(probe.check());

		expect(verdict).toMatchObject({ ok: false, reason: 'slow' });
		expect(calls[0].signal?.aborted).toBe(true);
	});

	it('given headers that arrive but a body that never completes, when the timeout passes, then the verdict is slow', async () => {
		const { probe } = health(() => 'stallBody', { timeoutMs: 20 });

		expect(await within(probe.check())).toMatchObject({ ok: false, reason: 'slow' });
	});

	it('given the box answers with a redirect, when checked, then redirects are refused so the access headers are never forwarded and the verdict is unreachable', async () => {
		const { probe, calls } = health((call) =>
			call.redirect === 'error' ? 'network' : { status: 302, body: '' }
		);

		expect(await probe.check()).toMatchObject({ ok: false, reason: 'unreachable' });
		expect(calls).toHaveLength(1);
		expect(calls[0].redirect).toBe('error');
	});
});

describe('createMetricsHealth caching and concurrency', () => {
	it('given a busy reading, when checked again before the time to live ends and then after, then the cached verdict is served until it expires and a fresh reading replaces it', async () => {
		const readings = [exposition(0, 2), exposition(0, 0)];
		const { probe, calls, time } = health((_, index) => ({ body: readings[Math.min(index, 1)] }), {
			ttlMs: 5000
		});

		expect(await probe.check()).toMatchObject({ ok: false, reason: 'busy', cached: false });
		time.advance(4999);
		expect(await probe.check()).toMatchObject({ ok: false, reason: 'busy', cached: true });
		expect(calls).toHaveLength(1);

		time.advance(1);
		expect(await probe.check()).toMatchObject({ ok: true, waiting: 0, cached: false });
		expect(calls).toHaveLength(2);
		time.advance(100);
		expect(await probe.check()).toMatchObject({ ok: true, cached: true });
		expect(calls).toHaveLength(2);
	});

	it('given a read that takes longer than the time to live, when checked right after, then the verdict is already expired because the time to live counts from the read start', async () => {
		const time = clock();
		let reads = 0;
		const slowFetch = vi.fn(async () => {
			reads += 1;
			time.advance(6000);
			return new Response(exposition(0, 0), { status: 200 });
		}) as unknown as typeof fetch;
		const probe = createMetricsHealth({
			metricsUrl: METRICS_URL,
			fetch: slowFetch,
			now: time.now,
			ttlMs: 5000
		});

		expect(await probe.check()).toMatchObject({ ok: true, cached: false });
		expect(await probe.check()).toMatchObject({ ok: true, cached: false });
		expect(reads).toBe(2);
	});

	it('given a fresh verdict and later cached callers, when one caller changes its verdict object, then the others are unaffected', async () => {
		const { probe } = health(() => ({ body: exposition(1, 0) }));

		const first = await probe.check();
		const second = await probe.check();
		first.running = 99;
		first.ok = false;
		const third = await probe.check();

		expect(second).not.toBe(first);
		expect(second).toMatchObject({ ok: true, running: 1, cached: true });
		expect(third).toMatchObject({ ok: true, running: 1, cached: true });
		expect(third).not.toBe(second);
	});

	it('given an unreachable box, when checked again, then the failure is cached for its own time to live and the box is read again after it', async () => {
		let down = true;
		const { probe, calls, time } = health(() => (down ? 'network' : { body: exposition(0, 0) }), {
			ttlMs: 5000,
			failureTtlMs: 2000
		});

		expect(await probe.check()).toMatchObject({ ok: false, reason: 'unreachable', cached: false });
		time.advance(1999);
		expect(await probe.check()).toMatchObject({ ok: false, reason: 'unreachable', cached: true });
		expect(calls).toHaveLength(1);

		down = false;
		time.advance(1);
		expect(await probe.check()).toMatchObject({ ok: true, cached: false });
		expect(calls).toHaveLength(2);
	});

	it('given concurrent checks, when one read is in flight, then they share it and every caller gets the same verdict from one fetch', async () => {
		const gate = gatedFetch();
		const time = clock();
		const probe = createMetricsHealth({
			metricsUrl: METRICS_URL,
			fetch: gate.fetch,
			now: time.now
		});

		const checks = [probe.check(), probe.check(), probe.check(), probe.check()];
		await vi.waitFor(() => expect(gate.calls).toHaveLength(1));
		gate.release(0, exposition(1, 0));
		const verdicts = await within(Promise.all(checks));

		expect(gate.fetch).toHaveBeenCalledTimes(1);
		for (const verdict of verdicts) {
			expect(verdict).toMatchObject({ ok: true, running: 1, waiting: 0, cached: false });
		}
	});

	it('given a caller aborts while a shared read is in flight, when the read finishes, then only that caller fails ABORTED and the others and the cache keep the reading', async () => {
		const gate = gatedFetch();
		const time = clock();
		const probe = createMetricsHealth({
			metricsUrl: METRICS_URL,
			fetch: gate.fetch,
			now: time.now
		});
		const controller = new AbortController();

		const impatient = rejection(probe.check(controller.signal));
		const patient = probe.check();
		await vi.waitFor(() => expect(gate.calls).toHaveLength(1));
		controller.abort();

		expect(await within(impatient)).toMatchObject({ code: 'ABORTED' });
		expect(gate.calls[0].signal?.aborted).toBe(false);
		gate.release(0, exposition(0, 0));
		expect(await within(patient)).toMatchObject({ ok: true });
		expect(await probe.check()).toMatchObject({ ok: true, cached: true });
		expect(gate.fetch).toHaveBeenCalledTimes(1);
	});

	it('given a signal that is already aborted, when checked, then it fails ABORTED without reading the box', async () => {
		const { probe, calls } = health(() => ({ body: exposition(0, 0) }));
		const controller = new AbortController();
		controller.abort();

		expect(await rejection(probe.check(controller.signal))).toMatchObject({ code: 'ABORTED' });
		expect(calls).toHaveLength(0);
	});

	it('given a slow read that answers after it timed out, when a newer reading exists, then the late answer never replaces it', async () => {
		const late: Array<(reply: Response) => void> = [];
		const time = clock();
		let calls = 0;
		const lateFetch = vi.fn(() => {
			calls += 1;
			if (calls === 1) {
				return new Promise<Response>((resolve) => late.push(resolve));
			}
			return Promise.resolve(new Response(exposition(0, 5), { status: 200 }));
		}) as unknown as typeof fetch;
		const probe = createMetricsHealth({
			metricsUrl: METRICS_URL,
			fetch: lateFetch,
			now: time.now,
			timeoutMs: 20,
			ttlMs: 60_000,
			failureTtlMs: 1000
		});

		expect(await within(probe.check())).toMatchObject({ ok: false, reason: 'slow' });
		time.advance(1000);
		expect(await probe.check()).toMatchObject({ ok: false, reason: 'busy', waiting: 5 });
		late[0](new Response(exposition(0, 0), { status: 200 }));
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(await probe.check()).toMatchObject({
			ok: false,
			reason: 'busy',
			waiting: 5,
			cached: true
		});
	});
});

describe('withHealthCheck', () => {
	it('given an idle box, when generating, then the wrapped provider answers and keeps its name', async () => {
		const inner = fakeProvider('zorin', () => answer('zorin'));
		const { probe } = health(() => ({ body: exposition(0, 0) }));
		const guarded = withHealthCheck(inner.provider, probe);

		expect(guarded.name).toBe('zorin');
		expect(await guarded.generate(REQUEST)).toMatchObject({ text: 'zorin answer' });
		expect(inner.generate).toHaveBeenCalledTimes(1);
		expect(inner.generate.mock.calls[0][0]).toBe(REQUEST);
	});

	it('given a busy, unreachable, slow or invalid box, when generating, then the provider is skipped with a SKIPPED error naming the reason and a content-free skipped event', async () => {
		const cases: Array<[MetricsReply, ProviderSkipReason, Partial<MetricsHealthOptions>]> = [
			[{ body: exposition(2, 0) }, 'busy', {}],
			[{ body: exposition(0, 1) }, 'busy', {}],
			['network', 'unreachable', {}],
			['hang', 'slow', { timeoutMs: 20 }],
			['stallBody', 'slow', { timeoutMs: 20 }],
			[{ body: 'nope' }, 'invalid', {}]
		];
		for (const [reply, reason, options] of cases) {
			const inner = fakeProvider('zorin', () => answer('zorin'));
			const log = events();
			const { probe } = health(() => reply, { ...options, headers: ACCESS });
			const guarded = withHealthCheck(inner.provider, probe, { onEvent: log.onEvent });

			const error = await within(rejection(guarded.generate(REQUEST)));

			expect(error, reason).toMatchObject({ code: 'SKIPPED', provider: 'zorin', category: reason });
			expect(inner.generate).not.toHaveBeenCalled();
			expect(log.list).toHaveLength(1);
			expect(log.list[0]).toMatchObject({ kind: 'skipped', provider: 'zorin', reason });
			const serialized =
				JSON.stringify(log.list) +
				JSON.stringify({ ...error, message: error.message, cause: String(error.cause) });
			for (const secret of [
				'settings page',
				'support questions',
				METRICS_URL,
				'llm.example.test',
				ACCESS['CF-Access-Client-Id'],
				ACCESS['CF-Access-Client-Secret']
			]) {
				expect(serialized, `${reason} leaks ${secret}`).not.toContain(secret);
			}
		}
	});

	it('given a busy reading, when the skipped event is emitted, then it carries the counts, the check time and whether the verdict was cached', async () => {
		const inner = fakeProvider('zorin', () => answer('zorin'));
		const log = events();
		const { probe } = health(() => ({ body: exposition(2, 3) }), { headers: ACCESS });
		const guarded = withHealthCheck(inner.provider, probe, { onEvent: log.onEvent });

		await rejection(guarded.generate(REQUEST));
		await rejection(guarded.generate(REQUEST));

		expect(log.list).toMatchObject([
			{ kind: 'skipped', reason: 'busy', running: 2, waiting: 3, cached: false },
			{ kind: 'skipped', reason: 'busy', running: 2, waiting: 3, cached: true }
		]);
		expect(log.list[0].durationMs).toBeTypeOf('number');
		expect(JSON.stringify(log.list)).not.toContain(ACCESS['CF-Access-Client-Secret']);
	});

	it('given the caller aborts, when generating, then it fails ABORTED, not SKIPPED, and the wrapped provider is not called', async () => {
		const inner = fakeProvider('zorin', () => answer('zorin'));
		const gate = gatedFetch();
		const probe = createMetricsHealth({ metricsUrl: METRICS_URL, fetch: gate.fetch });
		const guarded = withHealthCheck(inner.provider, probe);
		const controller = new AbortController();

		const pending = rejection(guarded.generate({ ...REQUEST, signal: controller.signal }));
		await vi.waitFor(() => expect(gate.calls).toHaveLength(1));
		controller.abort();

		expect(await within(pending)).toMatchObject({ code: 'ABORTED' });
		expect(inner.generate).not.toHaveBeenCalled();
	});

	it('given a throwing or asynchronous event sink, when a provider is skipped, then the skip still happens', async () => {
		const inner = fakeProvider('zorin', () => answer('zorin'));
		const { probe } = health(() => ({ body: exposition(0, 4) }));
		const throwing = withHealthCheck(inner.provider, probe, {
			onEvent: () => {
				throw new Error('sink failed');
			}
		});
		const rejecting = withHealthCheck(inner.provider, probe, {
			onEvent: () => Promise.reject(new Error('sink failed'))
		});

		expect(await rejection(throwing.generate(REQUEST))).toMatchObject({ code: 'SKIPPED' });
		expect(await rejection(rejecting.generate(REQUEST))).toMatchObject({ code: 'SKIPPED' });
	});

	it('given onEvent re-enters generate synchronously, when a skipped provider reports, then the nested call is skipped too from the cached verdict and nothing deadlocks', async () => {
		const inner = fakeProvider('zorin', () => answer('zorin'));
		const { probe, calls } = health(() => ({ body: exposition(0, 1) }));
		const nested: Array<Promise<ProviderError>> = [];
		const log: ProviderEvent[] = [];
		const guarded: ChatProvider = withHealthCheck(inner.provider, probe, {
			onEvent: (event) => {
				log.push(event);
				if (log.length === 1) nested.push(rejection(guarded.generate(REQUEST)));
			}
		});

		await within(rejection(guarded.generate(REQUEST)));
		const [second] = await within(Promise.all(nested));

		expect(second).toMatchObject({ code: 'SKIPPED', category: 'busy' });
		expect(log).toHaveLength(2);
		expect(log[1]).toMatchObject({ cached: true });
		expect(calls).toHaveLength(1);
		expect(inner.generate).not.toHaveBeenCalled();
	});

	it('given repeated attempts, when the box is busy and then idle, then retries are skipped from the cache and the provider is called once per request after it frees', async () => {
		const readings = [exposition(2, 1), exposition(0, 0)];
		const inner = fakeProvider('zorin', () => answer('zorin'));
		const { probe, calls, time } = health((_, index) => ({ body: readings[Math.min(index, 1)] }), {
			ttlMs: 5000
		});
		const guarded = withHealthCheck(inner.provider, probe);

		await rejection(guarded.generate(REQUEST));
		await rejection(guarded.generate(REQUEST));
		await rejection(guarded.generate(REQUEST));
		expect(calls).toHaveLength(1);
		expect(inner.generate).not.toHaveBeenCalled();

		time.advance(5000);
		await guarded.generate(REQUEST);
		await guarded.generate(REQUEST);
		expect(calls).toHaveLength(2);
		expect(inner.generate).toHaveBeenCalledTimes(2);
	});

	it('given a custom health source, when generating, then its verdict decides whether the provider is called', async () => {
		const inner = fakeProvider('zorin', () => answer('zorin'));
		const verdicts: ProviderHealthVerdict[] = [
			{ ok: true, cached: false },
			{ ok: false, reason: 'busy', cached: true }
		];
		const custom: ProviderHealth = {
			check: vi.fn(async () => verdicts.shift() as ProviderHealthVerdict)
		};
		const guarded = withHealthCheck(inner.provider, custom);

		expect(await guarded.generate(REQUEST)).toMatchObject({ text: 'zorin answer' });
		expect(await rejection(guarded.generate(REQUEST))).toMatchObject({
			code: 'SKIPPED',
			category: 'busy'
		});
		expect(inner.generate).toHaveBeenCalledTimes(1);
	});
});

describe('chainProviders', () => {
	it('given no providers or a bad entry, when created, then it throws', () => {
		expect(() => chainProviders([])).toThrow(TypeError);
		expect(() => chainProviders([{} as ChatProvider])).toThrow(TypeError);
		expect(() =>
			chainProviders([fakeProvider('a', () => answer('a')).provider], { name: '' })
		).toThrow(TypeError);
	});

	it('given the first provider answers, when generating, then the others are never called and the same request reaches it', async () => {
		const first = fakeProvider('zorin', () => answer('zorin'));
		const second = fakeProvider('groq', () => answer('groq'));
		const chain = chainProviders([first.provider, second.provider]);

		expect(chain.name).toBe('chain');
		expect(await chain.generate(REQUEST)).toMatchObject({ provider: 'zorin' });
		expect(first.generate.mock.calls[0][0]).toBe(REQUEST);
		expect(second.generate).not.toHaveBeenCalled();
		expect(chainProviders([first.provider], { name: 'primary' }).name).toBe('primary');
	});

	it('given the first provider is skipped, rate limited, slow, down or unauthorized, when generating, then the next provider answers with the same request', async () => {
		const codes: ProviderErrorCode[] = [
			'SKIPPED',
			'RATE_LIMITED',
			'TIMEOUT',
			'UNAVAILABLE',
			'UNAUTHORIZED',
			'SDK_MISSING'
		];
		for (const code of codes) {
			const first = failing('zorin', code);
			const second = fakeProvider('groq', () => answer('groq'));
			const chain = chainProviders([first.provider, second.provider]);

			expect(await chain.generate(REQUEST), code).toMatchObject({ provider: 'groq' });
			expect(second.generate.mock.calls[0][0]).toBe(REQUEST);
		}
	});

	it('given a plain error from a provider, when generating, then the chain treats it as unavailable and continues', async () => {
		const first = fakeProvider('zorin', () => {
			throw new Error('socket hang up');
		});
		const second = fakeProvider('groq', () => answer('groq'));

		expect(await chainProviders([first.provider, second.provider]).generate(REQUEST)).toMatchObject(
			{
				provider: 'groq'
			}
		);
	});

	it('given a bad request, a refusal or an abort, when generating, then the chain stops and the next provider is never called', async () => {
		for (const code of ['BAD_REQUEST', 'REFUSED', 'ABORTED'] as const) {
			const first = failing('zorin', code);
			const second = fakeProvider('groq', () => answer('groq'));
			const chain = chainProviders([first.provider, second.provider]);

			expect(await rejection(chain.generate(REQUEST)), code).toMatchObject({ code });
			expect(second.generate).not.toHaveBeenCalled();
		}
	});

	it('given the caller aborts after the first provider fails, when the chain continues, then it fails ABORTED and the next provider is not called', async () => {
		const controller = new AbortController();
		const first = fakeProvider('zorin', () => {
			controller.abort();
			throw new ProviderError('UNAVAILABLE', 'zorin');
		});
		const second = fakeProvider('groq', () => answer('groq'));
		const chain = chainProviders([first.provider, second.provider]);

		expect(
			await rejection(chain.generate({ ...REQUEST, signal: controller.signal }))
		).toMatchObject({
			code: 'ABORTED'
		});
		expect(second.generate).not.toHaveBeenCalled();

		const already = new AbortController();
		already.abort();
		const third = fakeProvider('x', () => answer('x'));
		expect(
			await rejection(
				chainProviders([third.provider]).generate({ ...REQUEST, signal: already.signal })
			)
		).toMatchObject({ code: 'ABORTED' });
		expect(third.generate).not.toHaveBeenCalled();
	});

	it('given every provider fails, when generating, then the last real failure is thrown with its retry hint and a skip never hides it', async () => {
		const skipped = failing('zorin', 'SKIPPED');
		const limited = failing('groq', 'RATE_LIMITED', { retryAfterMs: 7000 });
		const error = await rejection(
			chainProviders([skipped.provider, limited.provider]).generate(REQUEST)
		);
		expect(error).toMatchObject({ code: 'RATE_LIMITED', provider: 'groq', retryAfterMs: 7000 });

		const trailing = failing('later', 'SKIPPED');
		const trailed = await rejection(
			chainProviders([limited.provider, trailing.provider]).generate(REQUEST)
		);
		expect(trailed).toMatchObject({ code: 'RATE_LIMITED', provider: 'groq' });

		const onlySkips = await rejection(
			chainProviders([skipped.provider, trailing.provider]).generate(REQUEST)
		);
		expect(onlySkips).toMatchObject({ code: 'SKIPPED', provider: 'later' });
	});

	it('given a custom health source that throws, when chained ahead of another provider, then the chain treats it as unavailable and the next provider answers', async () => {
		const inner = fakeProvider('zorin', () => answer('zorin'));
		const broken: ProviderHealth = {
			check: vi.fn(async () => {
				throw new Error('health backend down');
			})
		};
		const next = fakeProvider('groq', () => answer('groq'));
		const chain = chainProviders([withHealthCheck(inner.provider, broken), next.provider]);

		expect(await chain.generate(REQUEST)).toMatchObject({ provider: 'groq' });
		expect(inner.generate).not.toHaveBeenCalled();
	});

	it('given repeated requests, when the first provider keeps failing, then every request walks the chain from the start with no state kept', async () => {
		const first = failing('zorin', 'UNAVAILABLE');
		const second = fakeProvider('groq', () => answer('groq'));
		const chain = chainProviders([first.provider, second.provider]);

		await chain.generate(REQUEST);
		await chain.generate(REQUEST);

		expect(first.generate).toHaveBeenCalledTimes(2);
		expect(second.generate).toHaveBeenCalledTimes(2);
	});

	it('given the option and verdict types, when composed, then they carry the documented fields', () => {
		const verdict: ProviderHealthVerdict = {
			ok: false,
			reason: 'busy',
			running: 2,
			waiting: 1,
			cached: true
		};
		const metrics: MetricsHealthOptions = {
			metricsUrl: METRICS_URL,
			headers: ACCESS,
			fetch: globalThis.fetch,
			now: () => T0,
			name: 'zorin',
			timeoutMs: 1500,
			ttlMs: 5000,
			failureTtlMs: 10_000,
			skipWhenWaiting: 1,
			skipWhenRunning: 2,
			runningMetric: 'vllm:num_requests_running',
			waitingMetric: 'vllm:num_requests_waiting'
		};
		const guard: HealthCheckOptions = { onEvent: () => undefined, now: () => T0 };
		const chain: ChainOptions = { name: 'zorin-then-groq' };
		const phase: ProviderTimeoutPhase = 'first_byte';

		expect(verdict.ok).toBe(false);
		expect(Object.keys(metrics)).toHaveLength(12);
		expect(Object.keys(guard)).toEqual(['onEvent', 'now']);
		expect(chain.name).toBe('zorin-then-groq');
		expect(phase).toBe('first_byte');
	});
});

describe('local box ahead of Groq', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function routedFetch(routes: {
		metrics: () => MetricsReply;
		local: () => 'hang' | 'network' | { status: number; body?: unknown };
		groq: () => { status: number; body?: unknown };
	}) {
		const seen: Array<{ url: string; headers: Headers }> = [];
		const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			seen.push({ url, headers: new Headers(init?.headers) });
			if (url === METRICS_URL) {
				const reply = routes.metrics();
				if (reply === 'network') throw new TypeError('fetch failed');
				if (reply === 'hang' || reply === 'stallBody') {
					return new Promise<Response>((_, reject) => {
						init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
					});
				}
				return new Response(reply.body ?? exposition(0, 0), { status: reply.status ?? 200 });
			}
			const reply = url.startsWith('https://llm.example.test/') ? routes.local() : routes.groq();
			if (reply === 'network') throw new TypeError('fetch failed');
			if (reply === 'hang') {
				return new Promise<Response>((_, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
				});
			}
			return new Response(JSON.stringify(reply.body), { status: reply.status });
		});
		return { fetch: fn as unknown as typeof fetch, seen };
	}

	function completion(text: string) {
		return { choices: [{ message: { role: 'assistant', content: text } }] };
	}

	function build(fetcher: typeof fetch, onEvent?: (event: ProviderEvent) => void) {
		const time = clock();
		const probe = createMetricsHealth({
			metricsUrl: METRICS_URL,
			headers: ACCESS,
			fetch: fetcher,
			now: time.now,
			timeoutMs: 50
		});
		const zorin = withHealthCheck(
			openAICompatible({
				name: 'zorin',
				baseUrl: 'https://llm.example.test/v1',
				models: ['qwen3.8-27b-nvfp4'],
				headers: ACCESS,
				timeoutMs: 400,
				firstByteTimeoutMs: 40,
				fetch: fetcher,
				onEvent
			}),
			probe,
			{ onEvent }
		);
		const groq = openAICompatible({
			keys: [{ key: 'gsk_one', group: 'org' }],
			fetch: fetcher,
			onEvent
		});
		return chainProviders([zorin, groq]);
	}

	it('given an idle box, when chatting, then the box answers with the access headers and no Authorization and Groq is never called', async () => {
		const routes = routedFetch({
			metrics: () => ({ body: exposition(0, 0) }),
			local: () => ({ status: 200, body: completion('from the box') }),
			groq: () => ({ status: 200, body: completion('from groq') })
		});

		const result = await build(routes.fetch).generate(REQUEST);

		expect(result).toMatchObject({ text: 'from the box', provider: 'zorin' });
		const chat = routes.seen.find((call) => call.url.endsWith('/chat/completions'));
		expect(chat?.url).toBe('https://llm.example.test/v1/chat/completions');
		expect(chat?.headers.get('cf-access-client-id')).toBe(ACCESS['CF-Access-Client-Id']);
		expect(chat?.headers.get('authorization')).toBeNull();
		expect(routes.seen.some((call) => call.url.startsWith('https://api.groq.com'))).toBe(false);
	});

	it('given a busy or unreachable box, when chatting, then Groq answers and the box receives no chat request', async () => {
		for (const metrics of [{ body: exposition(0, 2) }, 'network' as const, 'hang' as const]) {
			const log = events();
			const routes = routedFetch({
				metrics: () => metrics,
				local: () => ({ status: 200, body: completion('from the box') }),
				groq: () => ({ status: 200, body: completion('from groq') })
			});

			const pending = build(routes.fetch, log.onEvent).generate(REQUEST);
			await vi.advanceTimersByTimeAsync(60);
			const result = await pending;

			expect(result).toMatchObject({ text: 'from groq', provider: 'groq' });
			expect(
				routes.seen.some((call) => call.url === 'https://llm.example.test/v1/chat/completions')
			).toBe(false);
			expect(log.list.some((event) => event.kind === 'skipped')).toBe(true);
		}
	});

	it('given an idle box that then stalls, when chatting, then the first-byte timeout hands off to Groq well before the total timeout', async () => {
		const log = events();
		const routes = routedFetch({
			metrics: () => ({ body: exposition(0, 0) }),
			local: () => 'hang',
			groq: () => ({ status: 200, body: completion('from groq') })
		});
		let settled = false;

		const pending = build(routes.fetch, log.onEvent).generate(REQUEST);
		void pending.then(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(45);

		expect(settled).toBe(true);
		expect(await pending).toMatchObject({ text: 'from groq' });
		expect(
			log.list.find((event) => event.provider === 'zorin' && event.outcome === 'timeout')
		).toMatchObject({
			phase: 'first_byte'
		});
	});
});
