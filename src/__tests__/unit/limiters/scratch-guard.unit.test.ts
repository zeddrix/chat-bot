import { describe, expect, it } from 'vitest';
import {
	assertLocalDocker,
	assertScratchTarget
} from '../../integration/limiters/scratch-postgres.js';

const CREATED = 'cbpg-0123456789abcdef';

describe('scratch database guard', () => {
	it('given the container name the test created, when it is the target, then the guard allows it', () => {
		expect(() => assertScratchTarget(CREATED, CREATED)).not.toThrow();
	});

	it('given no created scratch database, when any target is offered, then the guard refuses', () => {
		for (const target of ['', CREATED, '127.0.0.1', 'localhost']) {
			expect(() => assertScratchTarget(target, null)).toThrow(/no scratch database/);
			expect(() => assertScratchTarget(target, '')).toThrow(/no scratch database/);
		}
	});

	it('given hosts, ports, urls or other sessions containers, when they are the target, then the guard refuses every one', () => {
		const targets = [
			'127.0.0.1',
			'127.0.0.1:40302',
			'localhost',
			'::1',
			'0.0.0.0',
			'db.example.com',
			'postgresql://postgres:postgres@127.0.0.1:40302/postgres',
			'postgres://user:pw@db.example.com:5432/app',
			'supabase_db_jw-tabs',
			'supabase_db_queue',
			'cbpg-0123456789abcdee',
			`${CREATED} `,
			`${CREATED}x`,
			'CBPG-0123456789ABCDEF'
		];

		for (const target of targets) {
			expect(() => assertScratchTarget(target, CREATED), target).toThrow(/refusing to connect/);
		}
	});

	it('given a created name that does not look test generated, when it is used, then the guard refuses even when target and created match', () => {
		for (const name of [
			'supabase_db_queue',
			'cbpg-',
			'cbpg-xyz',
			'127.0.0.1',
			'postgresql://x@127.0.0.1/db'
		]) {
			expect(() => assertScratchTarget(name, name), name).toThrow(/not a test-created name/);
		}
	});

	it('given a DOCKER_HOST, when it is remote, then the guard refuses and only an unset, empty or unix socket value passes', () => {
		expect(() => assertLocalDocker(undefined)).not.toThrow();
		expect(() => assertLocalDocker('')).not.toThrow();
		expect(() => assertLocalDocker('unix:///var/run/docker.sock')).not.toThrow();
		for (const host of [
			'tcp://10.0.0.5:2375',
			'tcp://127.0.0.1:2375',
			'ssh://user@host',
			'http://x'
		]) {
			expect(() => assertLocalDocker(host), host).toThrow(/not a local unix socket/);
		}
	});
});
