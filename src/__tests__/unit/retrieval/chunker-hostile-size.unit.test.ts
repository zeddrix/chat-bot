import { describe, expect, it, vi } from 'vitest';
import { chunkMarkdown } from '../../../lib/retrieval/chunker.js';
import type { Chunk } from '../../../lib/retrieval/types.js';

vi.setConfig({ testTimeout: 120_000 });

const BOUND_MS = 3000;
const SIZES = [40_000, 200_000, 1_000_000];

function timedChunks(content: string): Chunk[] {
	const started = performance.now();
	const chunks = chunkMarkdown({ id: 'guide', title: 'Guide', content });
	expect(performance.now() - started).toBeLessThan(BOUND_MS);
	return chunks;
}

function expected(heading: string | null): Chunk[] {
	return [
		{
			id: 'guide#0',
			documentId: 'guide',
			title: 'Guide',
			headings: heading === null ? [] : [heading],
			text: 'body'
		}
	];
}

describe('chunkMarkdown on one very long heading line', () => {
	it('given a heading with a million spaces between words, when chunked, then it finishes quickly and the heading keeps every space', () => {
		for (const size of SIZES) {
			const gap = ' '.repeat(size);

			expect(timedChunks(`# a${gap}x\nbody`)).toStrictEqual(expected(`a${gap}x`));
		}
	});

	it('given a heading with a million tabs between words, when chunked, then it finishes quickly and the heading keeps every tab', () => {
		for (const size of SIZES) {
			const gap = '\t'.repeat(size);

			expect(timedChunks(`## a${gap}x\nbody`)).toStrictEqual(expected(`a${gap}x`));
		}
	});

	it('given a heading with a million alternating spaces and tabs, when chunked, then it finishes quickly and the heading keeps all of them', () => {
		for (const size of SIZES) {
			const gap = ' \t'.repeat(size / 2);

			expect(timedChunks(`# a${gap}x\nbody`)).toStrictEqual(expected(`a${gap}x`));
		}
	});

	it('given a million spaces between the title and closing hashes, when chunked, then the closing hashes and the gap are stripped quickly', () => {
		for (const size of SIZES) {
			expect(timedChunks(`# a${' '.repeat(size)}#####\nbody`)).toStrictEqual(expected('a'));
			expect(timedChunks(`# a${'\t'.repeat(size)}#\nbody`)).toStrictEqual(expected('a'));
		}
	});

	it('given a million spaces before a hash that is part of the title, when chunked, then the hash stays and nothing is stripped', () => {
		for (const size of SIZES) {
			const gap = ' '.repeat(size);

			expect(timedChunks(`# a${gap}#x\nbody`)).toStrictEqual(expected(`a${gap}#x`));
			expect(timedChunks(`# a${gap}x#\nbody`)).toStrictEqual(expected(`a${gap}x#`));
		}
	});

	it('given a million spaces or tabs and hashes around an otherwise empty heading, when chunked, then the line is dropped or trimmed exactly', () => {
		for (const size of SIZES) {
			const spaces = ' '.repeat(size);
			const tabs = '\t'.repeat(size);

			expect(timedChunks(`# ${spaces}\nbody`)).toStrictEqual(expected(null));
			expect(timedChunks(`#${tabs}\nbody`)).toStrictEqual(expected(null));
			expect(timedChunks(`# ${spaces}x${tabs}\nbody`)).toStrictEqual(expected('x'));
			expect(timedChunks(`# ${tabs}${'#'.repeat(size)}${spaces}\nbody`)).toStrictEqual(
				expected(null)
			);
			expect(timedChunks(`### a ${'#'.repeat(size)}\nbody`)).toStrictEqual(expected('a'));
		}
	});

	it('given a long whitespace line that is not a heading, when chunked, then it stays body text and no heading is created', () => {
		const lines = [
			(gap: string) => `    # a${gap}x\nbody`,
			(gap: string) => `####### a${gap}x\nbody`,
			(gap: string) => `#a${gap}x\nbody`
		];
		const starts = ['# a', '####### a', '#a'];

		for (const size of SIZES) {
			const gap = ' '.repeat(size);

			lines.forEach((line, index) => {
				const chunks = timedChunks(line(gap));

				expect(chunks.length).toBeGreaterThan(0);
				expect(chunks.every((chunk) => chunk.headings.length === 0)).toBe(true);
				expect(chunks[0]?.text.startsWith(starts[index] ?? '')).toBe(true);
				expect(chunks[chunks.length - 1]?.text.endsWith('x\nbody')).toBe(true);
			});
		}
	});

	it('given every short line over spaces, tabs, hashes, a letter, a line separator and a no-break space, when chunked, then each outcome equals the original pattern results', () => {
		const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
		const alphabet = [' ', '\t', '#', 'a', '\u2028', '\u00a0'];
		let lines = [''];
		let frontier = [''];
		for (let length = 1; length <= 6; length += 1) {
			frontier = frontier.flatMap((line) => alphabet.map((symbol) => line + symbol));
			lines = lines.concat(frontier);
		}

		for (const line of lines) {
			const chunks = chunkMarkdown({ id: 'guide', title: 'Guide', content: `${line}\nbody` });
			const match = heading.exec(line);
			const text = (match?.[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim();
			const outcome = JSON.stringify([line, chunks.map((chunk) => [chunk.headings, chunk.text])]);
			const wanted = !match
				? [[[], `${line}\nbody`.trim()]]
				: !text
					? [[[], 'body']]
					: [[[text], 'body']];

			expect(outcome).toBe(JSON.stringify([line, wanted]));
		}
	});

	it('given nested headings of every level and seven hashes, when chunked, then the heading path follows the levels and seven hashes stay body text', () => {
		const content = [
			'# A',
			'a1',
			'## B',
			'b1',
			'### C',
			'c1',
			'#### D',
			'd1',
			'##### E',
			'e1',
			'###### F',
			'f1',
			'####### G',
			'g1',
			'## H',
			'h1',
			'# I',
			'i1'
		].join('\n');

		const chunks = chunkMarkdown({ id: 'guide', title: 'Guide', content });

		expect(chunks.map((chunk) => [chunk.headings, chunk.text])).toStrictEqual([
			[['A'], 'a1'],
			[['A', 'B'], 'b1'],
			[['A', 'B', 'C'], 'c1'],
			[['A', 'B', 'C', 'D'], 'd1'],
			[['A', 'B', 'C', 'D', 'E'], 'e1'],
			[['A', 'B', 'C', 'D', 'E', 'F'], 'f1\n####### G\ng1'],
			[['A', 'H'], 'h1'],
			[['I'], 'i1']
		]);
	});

	it('given carriage return and carriage return line feed line endings, when chunked, then headings split lines exactly like line feeds', () => {
		const lines = ['# A  ##', 'a1', '## B', 'b1'];

		const expectedChunks = chunkMarkdown({
			id: 'guide',
			title: 'Guide',
			content: lines.join('\n')
		});
		for (const ending of ['\r\n', '\r']) {
			expect(
				chunkMarkdown({ id: 'guide', title: 'Guide', content: lines.join(ending) })
			).toStrictEqual(expectedChunks);
		}
		expect(expectedChunks.map((chunk) => [chunk.headings, chunk.text])).toStrictEqual([
			[['A'], 'a1'],
			[['A', 'B'], 'b1']
		]);
	});
});
