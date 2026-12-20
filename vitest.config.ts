import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

const alias = { $lib: fileURLToPath(new URL('./src/lib', import.meta.url)) };

export default defineConfig({
	resolve: { alias },
	test: {
		maxWorkers: 3,
		projects: [
			{
				resolve: { alias },
				test: {
					name: 'node',
					include: ['src/__tests__/**/*.test.ts'],
					exclude: ['**/node_modules/**', 'src/__tests__/**/*.dom.test.ts'],
					environment: 'node'
				}
			},
			{
				resolve: { alias, conditions: ['browser'] },
				plugins: [svelte({ configFile: false, hot: false, preprocess: vitePreprocess() })],
				test: {
					name: 'dom',
					include: ['src/__tests__/**/*.dom.test.ts'],
					environment: 'jsdom'
				}
			}
		]
	}
});
