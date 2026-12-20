import { resolve } from 'node:path';
import { resolveConfig } from 'vitest/node';
import { describe, expect, it } from 'vitest';
import config from '../../../../vitest.config.js';

const ROOT = resolve(import.meta.dirname, '../../../..');

interface ProjectShape {
	resolve?: Record<string, unknown>;
	plugins?: unknown[];
	test?: Record<string, unknown>;
}

const projectsOf = (): ProjectShape[] => (config.test?.projects ?? []) as unknown as ProjectShape[];

describe('vitest worker cap', () => {
	it('given the vitest config, when it is resolved, then the root maxWorkers is a positive integer of at most 4', async () => {
		const resolved = await resolveConfig({
			config: resolve(ROOT, 'vitest.config.ts'),
			watch: false
		});
		const workers = resolved.vitestConfig.maxWorkers;

		expect(Number.isInteger(workers)).toBe(true);
		expect(workers).toBeGreaterThan(0);
		expect(workers).toBeLessThanOrEqual(4);
	}, 30_000);

	it('given the vitest config, when the projects are read, then node and dom keep their names, globs and environments', () => {
		const [node, dom, ...rest] = projectsOf();

		expect(rest).toEqual([]);
		expect(node?.test).toStrictEqual({
			name: 'node',
			include: ['src/__tests__/**/*.test.ts'],
			exclude: ['**/node_modules/**', 'src/__tests__/**/*.dom.test.ts'],
			environment: 'node'
		});
		expect(dom?.test).toStrictEqual({
			name: 'dom',
			include: ['src/__tests__/**/*.dom.test.ts'],
			environment: 'jsdom'
		});
	});

	it('given the vitest config, when its keys are listed, then no timeout, pool or isolation setting was added at the root or in a project', () => {
		expect(Object.keys(config).sort()).toEqual(['resolve', 'test']);
		expect(Object.keys(config.test ?? {}).sort()).toEqual(['maxWorkers', 'projects']);
		for (const project of projectsOf()) {
			expect(Object.keys(project.test ?? {})).not.toContain('maxWorkers');
			expect(Object.keys(project.test ?? {})).not.toContain('testTimeout');
			expect(Object.keys(project.test ?? {})).not.toContain('hookTimeout');
			expect(Object.keys(project.test ?? {})).not.toContain('pool');
		}
	});

	it('given the vitest config, when the root maxWorkers is read, then it is set at the root of test and not in a project', () => {
		expect(typeof config.test?.maxWorkers).toBe('number');
		expect(projectsOf().filter((project) => 'maxWorkers' in (project.test ?? {}))).toEqual([]);
	});
});
