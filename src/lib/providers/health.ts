import { ProviderError } from './errors.js';
import { streamOf } from './stream-fallback.js';
import type {
	ChatProvider,
	HealthCheckOptions,
	MetricsHealthOptions,
	ProviderEvent,
	ProviderHealth,
	ProviderHealthVerdict,
	ProviderRequest,
	ProviderResult,
	ProviderStreamEvent
} from './types.js';

const DEFAULT_RUNNING_METRIC = 'vllm:num_requests_running';
const DEFAULT_WAITING_METRIC = 'vllm:num_requests_waiting';
const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_TTL_MS = 5000;
const DEFAULT_FAILURE_TTL_MS = 10_000;
const LABELS = String.raw`(?:\{(?:[^}"]|"(?:[^"\\]|\\.)*")*\})?`;
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

type Reading = Omit<ProviderHealthVerdict, 'cached'>;

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parsePrometheusMetric(text: string, name: string): number | undefined {
	const escaped = escapeRegExp(name);
	const mention = new RegExp(`^${escaped}(?=[{\\s]|$)`);
	const series = new RegExp(`^${escaped}${LABELS}[ \\t]+(\\S+)(?:[ \\t]+-?\\d+)?$`);
	let total: number | undefined;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith('#') || !mention.test(line)) continue;
		const match = series.exec(line);
		if (!match || !NUMBER.test(match[1])) return undefined;
		const value = Number(match[1]);
		if (!Number.isFinite(value) || value < 0) return undefined;
		total = (total ?? 0) + value;
	}
	return total;
}

function positive(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function nonNegative(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function positiveInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function metricName(value: unknown): value is string {
	return typeof value === 'string' && value !== '';
}

function webUrl(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	try {
		const { protocol } = new URL(value);
		return protocol === 'http:' || protocol === 'https:';
	} catch {
		return false;
	}
}

export function createMetricsHealth(options: MetricsHealthOptions): ProviderHealth {
	if (typeof options !== 'object' || options === null || !webUrl(options.metricsUrl)) {
		throw new TypeError('metricsUrl must be an http or https URL');
	}
	const metricsUrl = options.metricsUrl;
	const name = options.name ?? 'metrics';
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
	const failureTtlMs = options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS;
	const skipWhenWaiting = options.skipWhenWaiting ?? 1;
	const skipWhenRunning = options.skipWhenRunning ?? 2;
	const runningMetric = options.runningMetric ?? DEFAULT_RUNNING_METRIC;
	const waitingMetric = options.waitingMetric ?? DEFAULT_WAITING_METRIC;
	if (!metricName(name)) throw new TypeError('name must be a non-empty string');
	if (!positive(timeoutMs)) throw new TypeError('timeoutMs must be a positive number');
	if (!nonNegative(ttlMs) || !nonNegative(failureTtlMs)) {
		throw new TypeError('ttlMs and failureTtlMs must be non-negative numbers');
	}
	if (!positiveInteger(skipWhenWaiting) || !positiveInteger(skipWhenRunning)) {
		throw new TypeError('skipWhenWaiting and skipWhenRunning must be positive integers');
	}
	if (!metricName(runningMetric) || !metricName(waitingMetric)) {
		throw new TypeError('metric names must be non-empty strings');
	}
	const now = options.now ?? Date.now;
	const send = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
	let entry: { reading: Reading; expiresAt: number } | null = null;
	let flight: Promise<Reading> | null = null;

	function classify(text: string): Reading {
		const running = parsePrometheusMetric(text, runningMetric);
		const waiting = parsePrometheusMetric(text, waitingMetric);
		if (running === undefined || waiting === undefined) return { ok: false, reason: 'invalid' };
		if (waiting >= skipWhenWaiting || running >= skipWhenRunning) {
			return { ok: false, reason: 'busy', running, waiting };
		}
		return { ok: true, running, waiting };
	}

	function startRead(): Promise<Reading> {
		const startedAt = now();
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const work = (async (): Promise<Reading> => {
			try {
				const response = await send(metricsUrl, {
					method: 'GET',
					headers: { ...options.headers },
					signal: controller.signal,
					redirect: 'error'
				});
				if (!response.ok) {
					void response.body?.cancel().catch(() => undefined);
					return { ok: false, reason: 'unreachable' };
				}
				return classify(await response.text());
			} catch {
				return { ok: false, reason: 'unreachable' };
			}
		})();
		const deadline = new Promise<Reading>((resolve) => {
			timer = setTimeout(() => {
				resolve({ ok: false, reason: 'slow' });
				controller.abort();
			}, timeoutMs);
		});
		return Promise.race([work, deadline]).then((reading) => {
			clearTimeout(timer);
			const fresh = reading.ok || reading.reason === 'busy';
			entry = { reading, expiresAt: startedAt + (fresh ? ttlMs : failureTtlMs) };
			flight = null;
			return reading;
		});
	}

	function aborted(): ProviderError {
		return new ProviderError('ABORTED', name);
	}

	function waitFor(pending: Promise<Reading>, signal: AbortSignal | undefined): Promise<Reading> {
		if (!signal) return pending;
		return new Promise<Reading>((resolve, reject) => {
			const onAbort = () => reject(aborted());
			signal.addEventListener('abort', onAbort, { once: true });
			pending.then(
				(reading) => {
					signal.removeEventListener('abort', onAbort);
					resolve(reading);
				},
				(error: unknown) => {
					signal.removeEventListener('abort', onAbort);
					reject(error);
				}
			);
		});
	}

	async function check(signal?: AbortSignal): Promise<ProviderHealthVerdict> {
		if (signal?.aborted) throw aborted();
		if (entry && now() < entry.expiresAt) return { ...entry.reading, cached: true };
		flight ??= startRead();
		const reading = await waitFor(flight, signal);
		return { ...reading, cached: false };
	}

	return { check };
}

export function withHealthCheck(
	provider: ChatProvider,
	health: ProviderHealth,
	options: HealthCheckOptions = {}
): ChatProvider {
	const now = options.now ?? Date.now;

	function emit(event: ProviderEvent): void {
		const sink = options.onEvent;
		if (!sink) return;
		try {
			void Promise.resolve(sink(event)).catch(() => undefined);
		} catch {
			return;
		}
	}

	async function gate(request: ProviderRequest): Promise<void> {
		if (request.signal?.aborted) throw new ProviderError('ABORTED', provider.name);
		const started = now();
		const verdict = await health.check(request.signal);
		if (!verdict.ok) {
			const reason = verdict.reason ?? 'unreachable';
			const event: ProviderEvent = {
				kind: 'skipped',
				provider: provider.name,
				reason,
				cached: verdict.cached,
				durationMs: now() - started
			};
			if (verdict.running !== undefined) event.running = verdict.running;
			if (verdict.waiting !== undefined) event.waiting = verdict.waiting;
			emit(event);
			throw new ProviderError('SKIPPED', provider.name, { category: reason });
		}
	}

	async function generate(request: ProviderRequest): Promise<ProviderResult> {
		await gate(request);
		return provider.generate(request);
	}

	async function* stream(
		request: ProviderRequest
	): AsyncGenerator<ProviderStreamEvent, void, undefined> {
		await gate(request);
		yield* streamOf(provider, request);
	}

	return { name: provider.name, generate, stream };
}
