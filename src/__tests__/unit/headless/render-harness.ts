import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';
import type { ViteDevServer } from 'vite';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

export type SlotRenderers = Record<string, (props: Record<string, unknown>) => string>;

interface SsrComponent {
	render(props: Record<string, unknown>, options?: { $$slots?: SlotRenderers }): { html: string };
}

export interface SvelteRenderer {
	render(path: string, props?: Record<string, unknown>, slots?: SlotRenderers): Promise<string>;
	close(): Promise<void>;
}

export async function startSvelteRenderer(): Promise<SvelteRenderer> {
	const server: ViteDevServer = await createServer({
		root: ROOT,
		configFile: false,
		logLevel: 'silent',
		appType: 'custom',
		server: { middlewareMode: true, hmr: false, watch: null },
		resolve: { alias: { $lib: `${ROOT}src/lib` } },
		plugins: [
			svelte({
				configFile: false,
				preprocess: vitePreprocess(),
				hot: false,
				emitCss: false
			})
		]
	});
	return {
		async render(path, props = {}, slots) {
			const loaded = await server.ssrLoadModule(path);
			const component = loaded.default as SsrComponent;
			return component.render(props, slots ? { $$slots: slots } : undefined).html;
		},
		close: () => server.close()
	};
}
