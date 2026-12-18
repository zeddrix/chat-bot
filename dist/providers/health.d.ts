import type { ChatProvider, HealthCheckOptions, MetricsHealthOptions, ProviderHealth } from './types.js';
export declare function parsePrometheusMetric(text: string, name: string): number | undefined;
export declare function createMetricsHealth(options: MetricsHealthOptions): ProviderHealth;
export declare function withHealthCheck(provider: ChatProvider, health: ProviderHealth, options?: HealthCheckOptions): ChatProvider;
