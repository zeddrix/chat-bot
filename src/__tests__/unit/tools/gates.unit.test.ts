import { describe, expect, it } from 'vitest';
import { createGates, type Gates } from './gates.js';

async function flush(): Promise<void> {
	for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
}

function watch(promise: Promise<void>): { done: boolean } {
	const state = { done: false };
	void promise.then(() => {
		state.done = true;
	});
	return state;
}

describe('promise gates for interleaving tests', () => {
	it('given a key whose tool body was not reached, when entered is awaited, then it stays pending until enter is called and the gate then holds the body until release', async () => {
		const gates: Gates = createGates();
		const entered = watch(gates.entered('a'));
		await flush();
		expect(entered.done).toBe(false);

		const held = watch(gates.enter('a'));
		await flush();
		expect(entered.done).toBe(true);
		expect(held.done).toBe(false);

		gates.release('a');
		await flush();
		expect(held.done).toBe(true);
	});

	it('given two entered keys, when they are released in a chosen order, then the continuations run in exactly that order', async () => {
		for (const order of [
			['a', 'b'],
			['b', 'a']
		] as const) {
			const gates = createGates();
			const done: string[] = [];
			const run = async (key: string) => {
				await gates.enter(key);
				done.push(key);
			};
			const runs = { a: run('a'), b: run('b') };
			await Promise.all([gates.entered('a'), gates.entered('b')]);
			expect(done).toStrictEqual([]);

			gates.release(order[0]);
			await runs[order[0]];
			expect(done).toStrictEqual([order[0]]);
			gates.release(order[1]);
			await runs[order[1]];
			expect(done).toStrictEqual([...order]);
		}
	});

	it('given a released key, when it is released again, then nothing changes and nothing throws', async () => {
		const gates = createGates();
		const held = gates.enter('a');
		gates.release('a');
		await held;

		expect(() => {
			gates.release('a');
			gates.release('a');
			gates.releaseAll();
		}).not.toThrow();
		await expect(gates.enter('a')).resolves.toBeUndefined();
		expect(gates.log()).toStrictEqual(['a', 'a']);
	});

	it('given a release for one key, when another key is entered, then the other key stays held', async () => {
		const gates = createGates();
		const a = watch(gates.enter('a'));
		const b = watch(gates.enter('b'));
		gates.release('b');
		await flush();

		expect(a.done).toBe(false);
		expect(b.done).toBe(true);
	});

	it('given a key released before it is entered, when it is entered, then it passes straight through', async () => {
		const gates = createGates();
		gates.release('a');

		const passed = watch(gates.enter('a'));
		await flush();

		expect(passed.done).toBe(true);
		expect(gates.log()).toStrictEqual(['a']);
	});

	it('given unreleased gates, when releaseAll runs in a finally, then every held gate and every later entry is released', async () => {
		const gates = createGates();
		let held: Promise<void> | undefined;
		try {
			held = gates.enter('a');
		} finally {
			gates.releaseAll();
		}
		const late = watch(gates.enter('b'));
		await flush();

		await expect(held).resolves.toBeUndefined();
		expect(late.done).toBe(true);
	});

	it('given a key that is never entered, when other keys are entered and released, then its entered promise stays pending', async () => {
		const gates = createGates();
		const never = watch(gates.entered('never'));
		const held = gates.enter('a');
		gates.release('a');
		await held;
		await flush();

		expect(never.done).toBe(false);
		expect(gates.log()).toStrictEqual(['a']);
	});

	it('given entries over time, when the log is read, then it lists every entry in order and is a copy', () => {
		const gates = createGates();
		void gates.enter('b');
		void gates.enter('a');
		void gates.enter('b');

		const log = gates.log() as string[];
		log.push('tampered');

		expect(gates.log()).toStrictEqual(['b', 'a', 'b']);
	});
});
