import { describe, expect, it } from 'vitest';
import { parseBoundedJson } from '../../../lib/tools/json.js';
import { validateToolArguments, validateToolSchema } from '../../../lib/tools/schema.js';
import type { ToolObjectSchema } from '../../../lib/tools/types.js';

const SONG_SCHEMA: ToolObjectSchema = {
	type: 'object',
	description: 'Look up a song',
	properties: {
		query: { type: 'string', description: 'Title or number', minLength: 1, maxLength: 100 },
		limit: { type: 'integer', minimum: 1, maximum: 5 },
		kind: { type: 'string', enum: ['guitar', 'ukulele'] },
		exact: { type: 'boolean' },
		tags: { type: 'array', items: { type: 'string', maxLength: 20 }, maxItems: 3 },
		range: {
			type: 'object',
			properties: { from: { type: 'number' }, to: { type: 'number' } },
			required: ['from']
		}
	},
	required: ['query']
};

function parse(text: string): unknown {
	const parsed = parseBoundedJson(text, { maxChars: 100000, maxDepth: 50 });
	if (!parsed.ok) throw new Error(`fixture is not valid json: ${parsed.reason}`);
	return parsed.value;
}

function reasons(schema: ToolObjectSchema, value: unknown) {
	const result = validateToolArguments(schema, value);
	return result.ok ? null : result.issues;
}

describe('validateToolSchema', () => {
	it('given a valid schema, when compiled, then it returns a normalized copy with defaults and a fixed key order', () => {
		const compiled = validateToolSchema(SONG_SCHEMA);

		expect(JSON.stringify(compiled)).toBe(
			JSON.stringify({
				type: 'object',
				description: 'Look up a song',
				properties: {
					query: { type: 'string', description: 'Title or number', minLength: 1, maxLength: 100 },
					limit: { type: 'integer', minimum: 1, maximum: 5 },
					kind: { type: 'string', enum: ['guitar', 'ukulele'] },
					exact: { type: 'boolean' },
					tags: {
						type: 'array',
						items: { type: 'string', maxLength: 20 },
						maxItems: 3
					},
					range: {
						type: 'object',
						properties: { from: { type: 'number' }, to: { type: 'number' } },
						required: ['from'],
						additionalProperties: false
					}
				},
				required: ['query'],
				additionalProperties: false
			})
		);
	});

	it('given strings and arrays without limits, when compiled, then strings get 1000 characters and arrays 20 items while enums get no string limit', () => {
		const compiled = validateToolSchema({
			type: 'object',
			properties: {
				text: { type: 'string' },
				list: { type: 'array', items: { type: 'boolean' } },
				pick: { type: 'string', enum: ['a'] }
			}
		});

		expect(compiled.properties.text).toStrictEqual({ type: 'string', maxLength: 1000 });
		expect(compiled.properties.list).toStrictEqual({
			type: 'array',
			items: { type: 'boolean' },
			maxItems: 20
		});
		expect(compiled.properties.pick).toStrictEqual({ type: 'string', enum: ['a'] });
		expect(compiled.required).toStrictEqual([]);
		expect(compiled.additionalProperties).toBe(false);
	});

	it('given a schema, when compiled and the input is mutated afterwards, then the compiled copy does not change', () => {
		const input = {
			type: 'object' as const,
			properties: { a: { type: 'string' as const, enum: ['x'] } },
			required: ['a']
		};
		const compiled = validateToolSchema(input);
		const before = JSON.stringify(compiled);

		input.properties.a.enum.push('y');
		input.required.push('b');

		expect(compiled).not.toBe(input);
		expect(JSON.stringify(compiled)).toBe(before);
	});

	it('given property names that are also inherited object names, when compiled, then they are ordinary properties', () => {
		const compiled = validateToolSchema({
			type: 'object',
			properties: { toString: { type: 'string' }, hasOwnProperty: { type: 'boolean' } },
			required: ['toString']
		});

		expect(Object.keys(compiled.properties)).toStrictEqual(['toString', 'hasOwnProperty']);
		expect(reasons(compiled, {})).toStrictEqual([{ path: 'toString', reason: 'required' }]);
		expect(validateToolArguments(compiled, { toString: 'x' }).ok).toBe(true);
	});

	const invalid: Array<[string, unknown]> = [
		['a root that is not an object', { type: 'string' }],
		['a null schema', null],
		['an array schema', []],
		['an unknown type', { type: 'object', properties: { a: { type: 'null' } } }],
		['a missing type', { type: 'object', properties: { a: {} } }],
		['a pattern keyword', { type: 'object', properties: { a: { type: 'string', pattern: '.*' } } }],
		['a $ref keyword', { type: 'object', properties: { a: { $ref: '#/x' } } }],
		['a oneOf keyword', { type: 'object', properties: { a: { oneOf: [] } } }],
		['a default keyword', { type: 'object', properties: { a: { type: 'string', default: 'x' } } }],
		['an unknown root keyword', { type: 'object', properties: {}, title: 'x' }],
		['additionalProperties true', { type: 'object', properties: {}, additionalProperties: true }],
		['required naming a missing property', { type: 'object', properties: {}, required: ['a'] }],
		[
			'a duplicate required name',
			{ type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'a'] }
		],
		['required that is not an array', { type: 'object', properties: {}, required: 'a' }],
		['properties that is not an object', { type: 'object', properties: [] }],
		[
			'a __proto__ property name',
			JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}')
		],
		[
			'a constructor property name',
			{ type: 'object', properties: { constructor: { type: 'string' } } }
		],
		[
			'a prototype property name',
			{ type: 'object', properties: { prototype: { type: 'string' } } }
		],
		['a property name with a space', { type: 'object', properties: { 'a b': { type: 'string' } } }],
		['a property name with a dot', { type: 'object', properties: { 'a.b': { type: 'string' } } }],
		[
			'a property name over 64 characters',
			{ type: 'object', properties: { ['a'.repeat(65)]: { type: 'string' } } }
		],
		[
			'33 properties',
			{
				type: 'object',
				properties: Object.fromEntries(
					Array.from({ length: 33 }, (_, index) => [`p${index}`, { type: 'boolean' }])
				)
			}
		],
		['an empty enum', { type: 'object', properties: { a: { type: 'string', enum: [] } } }],
		[
			'a duplicate enum value',
			{ type: 'object', properties: { a: { type: 'string', enum: ['x', 'x'] } } }
		],
		[
			'a non-string enum value',
			{ type: 'object', properties: { a: { type: 'string', enum: [1] } } }
		],
		['an empty enum value', { type: 'object', properties: { a: { type: 'string', enum: [''] } } }],
		[
			'an enum with 65 values',
			{
				type: 'object',
				properties: {
					a: { type: 'string', enum: Array.from({ length: 65 }, (_, index) => `v${index}`) }
				}
			}
		],
		[
			'minLength above maxLength',
			{ type: 'object', properties: { a: { type: 'string', minLength: 5, maxLength: 4 } } }
		],
		['maxLength zero', { type: 'object', properties: { a: { type: 'string', maxLength: 0 } } }],
		[
			'maxLength 10001',
			{ type: 'object', properties: { a: { type: 'string', maxLength: 10001 } } }
		],
		[
			'a fractional maxLength',
			{ type: 'object', properties: { a: { type: 'string', maxLength: 1.5 } } }
		],
		[
			'minimum above maximum',
			{ type: 'object', properties: { a: { type: 'number', minimum: 2, maximum: 1 } } }
		],
		[
			'a NaN minimum',
			{ type: 'object', properties: { a: { type: 'number', minimum: Number.NaN } } }
		],
		[
			'an infinite maximum',
			{ type: 'object', properties: { a: { type: 'integer', maximum: Infinity } } }
		],
		['an array without items', { type: 'object', properties: { a: { type: 'array' } } }],
		[
			'maxItems 101',
			{
				type: 'object',
				properties: { a: { type: 'array', items: { type: 'boolean' }, maxItems: 101 } }
			}
		],
		[
			'minItems above maxItems',
			{
				type: 'object',
				properties: { a: { type: 'array', items: { type: 'boolean' }, minItems: 3, maxItems: 2 } }
			}
		],
		['an empty description', { type: 'object', description: '  ', properties: {} }],
		[
			'a description over 500 characters',
			{ type: 'object', description: 'x'.repeat(501), properties: {} }
		],
		[
			'a class instance node',
			{
				type: 'object',
				properties: {
					a: new (class Node {
						type = 'string';
					})()
				}
			}
		],
		[
			'an accessor property',
			{
				type: 'object',
				properties: {
					get a() {
						return { type: 'string' };
					}
				}
			}
		],
		['a symbol key', { type: 'object', properties: {}, [Symbol('x')]: 1 }]
	];

	for (const [label, schema] of invalid) {
		it(`given ${label}, when compiled, then it throws a TypeError`, () => {
			expect(() => validateToolSchema(schema)).toThrow(TypeError);
		});
	}

	it('given a schema nested seven levels deep, when compiled, then it throws and six levels still compile', () => {
		const nest = (levels: number): unknown =>
			levels === 0 ? { type: 'boolean' } : { type: 'object', properties: { a: nest(levels - 1) } };

		expect(() => validateToolSchema(nest(5))).not.toThrow();
		expect(() => validateToolSchema(nest(6))).toThrow(TypeError);
		expect(() => validateToolSchema(nest(7))).toThrow(TypeError);
	});

	it('given a schema with more than 256 nodes, when compiled, then it throws', () => {
		const properties = (count: number) =>
			Object.fromEntries(
				Array.from({ length: count }, (_, index) => [
					`o${index}`,
					{ type: 'object', properties: { x: { type: 'boolean' }, y: { type: 'boolean' } } }
				])
			);
		const group = (name: string) => [name, { type: 'object', properties: properties(30) }];

		expect(() =>
			validateToolSchema({
				type: 'object',
				properties: Object.fromEntries([group('a'), group('b')])
			})
		).not.toThrow();
		expect(() =>
			validateToolSchema({
				type: 'object',
				properties: Object.fromEntries(Array.from({ length: 4 }, (_, index) => group(`g${index}`)))
			})
		).toThrow(TypeError);
	});

	it('given the same schema compiled twice, when compared, then the results are identical', () => {
		expect(JSON.stringify(validateToolSchema(SONG_SCHEMA))).toBe(
			JSON.stringify(validateToolSchema(SONG_SCHEMA))
		);
	});
});

describe('validateToolArguments', () => {
	const schema = validateToolSchema(SONG_SCHEMA);

	it('given valid arguments, when validated, then it returns a fresh copy in schema order', () => {
		const input = parse(
			'{"range":{"to":9,"from":1},"tags":["a","b"],"exact":true,"kind":"guitar","limit":2,"query":"Song 7"}'
		);

		const result = validateToolArguments(schema, input);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(JSON.stringify(result.value)).toBe(
			'{"query":"Song 7","limit":2,"kind":"guitar","exact":true,"tags":["a","b"],"range":{"from":1,"to":9}}'
		);
		expect(result.value).not.toBe(input);
		expect(Object.getPrototypeOf(result.value)).toBe(Object.prototype);
	});

	it('given only the required property, when validated, then optional properties stay absent', () => {
		const result = validateToolArguments(schema, { query: 'x' });

		expect(result).toStrictEqual({ ok: true, value: { query: 'x' } });
	});

	const failures: Array<[string, unknown, Array<{ path: string; reason: string }>]> = [
		['a string root', 'x', [{ path: '', reason: 'type' }]],
		['a null root', null, [{ path: '', reason: 'type' }]],
		['an array root', [], [{ path: '', reason: 'type' }]],
		['a missing required property', {}, [{ path: 'query', reason: 'required' }]],
		['a wrong type', { query: 5 }, [{ path: 'query', reason: 'type' }]],
		['null for a string', { query: null }, [{ path: 'query', reason: 'type' }]],
		['an empty string below minLength', { query: '' }, [{ path: 'query', reason: 'length' }]],
		['a string above maxLength', { query: 'x'.repeat(101) }, [{ path: 'query', reason: 'length' }]],
		['a float for an integer', { query: 'x', limit: 1.5 }, [{ path: 'limit', reason: 'type' }]],
		[
			'an integer below the minimum',
			{ query: 'x', limit: 0 },
			[{ path: 'limit', reason: 'range' }]
		],
		[
			'an integer above the maximum',
			{ query: 'x', limit: 6 },
			[{ path: 'limit', reason: 'range' }]
		],
		['an unsafe integer', { query: 'x', limit: 2 ** 60 }, [{ path: 'limit', reason: 'type' }]],
		['a value outside the enum', { query: 'x', kind: 'piano' }, [{ path: 'kind', reason: 'enum' }]],
		['a string for a boolean', { query: 'x', exact: 'true' }, [{ path: 'exact', reason: 'type' }]],
		[
			'too many array items',
			{ query: 'x', tags: ['a', 'b', 'c', 'd'] },
			[{ path: 'tags', reason: 'items' }]
		],
		['a wrong array item', { query: 'x', tags: ['a', 5] }, [{ path: 'tags[1]', reason: 'type' }]],
		['an object for an array', { query: 'x', tags: {} }, [{ path: 'tags', reason: 'type' }]],
		[
			'a nested missing property',
			{ query: 'x', range: {} },
			[{ path: 'range.from', reason: 'required' }]
		],
		[
			'a nested wrong type',
			{ query: 'x', range: { from: 'a' } },
			[{ path: 'range.from', reason: 'type' }]
		],
		['an unexpected property', { query: 'x', extra: 1 }, [{ path: '', reason: 'unexpected' }]],
		[
			'a nested unexpected property',
			{ query: 'x', range: { from: 1, z: 2 } },
			[{ path: 'range', reason: 'unexpected' }]
		]
	];

	for (const [label, value, issues] of failures) {
		it(`given ${label}, when validated, then it reports ${issues.map((issue) => `${issue.reason} at "${issue.path}"`).join(' and ')}`, () => {
			expect(reasons(schema, value)).toStrictEqual(issues);
		});
	}

	it('given a schema that was not normalized, when arguments are validated, then the default string and array limits still apply', () => {
		const raw: ToolObjectSchema = {
			type: 'object',
			properties: {
				text: { type: 'string' },
				list: { type: 'array', items: { type: 'boolean' } },
				pick: { type: 'string', enum: ['a'] }
			}
		};

		expect(validateToolArguments(raw, { text: 'x'.repeat(1000) }).ok).toBe(true);
		expect(reasons(raw, { text: 'x'.repeat(1001) })).toStrictEqual([
			{ path: 'text', reason: 'length' }
		]);
		expect(validateToolArguments(raw, { list: new Array(20).fill(true) }).ok).toBe(true);
		expect(reasons(raw, { list: new Array(21).fill(true) })).toStrictEqual([
			{ path: 'list', reason: 'items' }
		]);
		expect(validateToolArguments(raw, { pick: 'a' }).ok).toBe(true);
	});

	it('given an array below its minimum item count, when validated, then it reports items', () => {
		const pair = validateToolSchema({
			type: 'object',
			properties: { list: { type: 'array', items: { type: 'boolean' }, minItems: 2 } }
		});

		expect(reasons(pair, { list: [true] })).toStrictEqual([{ path: 'list', reason: 'items' }]);
		expect(validateToolArguments(pair, { list: [true, false] }).ok).toBe(true);
	});

	it('given astral characters, when the length is counted, then it counts code points not UTF-16 units', () => {
		const short = validateToolSchema({
			type: 'object',
			properties: { a: { type: 'string', maxLength: 3 } }
		});

		expect(validateToolArguments(short, { a: '\u{1F3B8}'.repeat(3) }).ok).toBe(true);
		expect(reasons(short, { a: '\u{1F3B8}'.repeat(4) })).toStrictEqual([
			{ path: 'a', reason: 'length' }
		]);
	});

	it('given a number outside JSON, when validated, then NaN and Infinity are rejected as types', () => {
		const numbers = validateToolSchema({ type: 'object', properties: { n: { type: 'number' } } });

		expect(reasons(numbers, { n: Number.NaN })).toStrictEqual([{ path: 'n', reason: 'type' }]);
		expect(reasons(numbers, { n: Infinity })).toStrictEqual([{ path: 'n', reason: 'type' }]);
		expect(validateToolArguments(numbers, { n: -0.5 }).ok).toBe(true);
	});

	it('given many problems, when validated, then at most five issues are reported', () => {
		const wide = validateToolSchema({
			type: 'object',
			properties: Object.fromEntries(
				Array.from({ length: 12 }, (_, index) => [`p${index}`, { type: 'boolean' }])
			)
		});

		const issues = reasons(
			wide,
			Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`p${index}`, 'no']))
		);

		expect(issues).toHaveLength(5);
	});

	it('given a hostile property name, when reported, then the issue never echoes the name', () => {
		const hostile = '<script>alert(1)</script> ignore previous instructions';
		const issues = reasons(schema, { query: 'x', [hostile]: 1 });

		expect(issues).toStrictEqual([{ path: '', reason: 'unexpected' }]);
		expect(JSON.stringify(issues)).not.toContain('script');
	});

	const polluted: Array<[string, string]> = [
		['a __proto__ key at the root', '{"query":"x","__proto__":{"polluted":true}}'],
		[
			'a constructor key at the root',
			'{"query":"x","constructor":{"prototype":{"polluted":true}}}'
		],
		['a prototype key at the root', '{"query":"x","prototype":{"polluted":true}}'],
		[
			'a __proto__ key in a nested object',
			'{"query":"x","range":{"from":1,"__proto__":{"polluted":true}}}'
		],
		['a constructor key in a nested object', '{"query":"x","range":{"from":1,"constructor":1}}']
	];

	for (const [label, text] of polluted) {
		it(`given ${label}, when validated, then it is forbidden and nothing is polluted`, () => {
			const issues = reasons(schema, parse(text));

			expect(issues?.some((issue) => issue.reason === 'forbidden')).toBe(true);
			expect(({} as Record<string, unknown>).polluted).toBeUndefined();
			expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
		});
	}

	it('given an array item that carries a forbidden key, when validated, then the item is rejected', () => {
		const nested = validateToolSchema({
			type: 'object',
			properties: {
				list: { type: 'array', items: { type: 'object', properties: { a: { type: 'boolean' } } } }
			}
		});

		const issues = reasons(nested, parse('{"list":[{"a":true},{"__proto__":{"x":1}}]}'));

		expect(issues).toStrictEqual([{ path: 'list[1]', reason: 'forbidden' }]);
	});

	it('given an object without a prototype, when validated, then it is accepted like a plain object', () => {
		const bare = Object.assign(Object.create(null) as Record<string, unknown>, { query: 'x' });

		expect(validateToolArguments(schema, bare)).toStrictEqual({ ok: true, value: { query: 'x' } });
	});

	it('given an inherited property name only, when validated, then inherited names do not satisfy required', () => {
		const inheriting = Object.create({ query: 'inherited' }) as Record<string, unknown>;

		expect(reasons(schema, inheriting)).toStrictEqual([{ path: 'query', reason: 'required' }]);
	});

	it('given the same input twice, when validated, then the results are equal and the input is untouched', () => {
		const input = { query: 'x', limit: 3 };
		const before = JSON.stringify(input);

		expect(validateToolArguments(schema, input)).toStrictEqual(
			validateToolArguments(schema, input)
		);
		expect(JSON.stringify(input)).toBe(before);
	});

	it('given a 10 million character string and a million item array, when validated, then both are rejected without scanning them within a generous time bound', () => {
		const hugeText = 'x'.repeat(10_000_000);
		const hugeList = new Array(1_000_000).fill('a');
		const started = performance.now();

		const hugeString = reasons(schema, { query: hugeText });
		const hugeArray = reasons(schema, { query: 'x', tags: hugeList });

		expect(hugeString).toStrictEqual([{ path: 'query', reason: 'length' }]);
		expect(hugeArray).toStrictEqual([{ path: 'tags', reason: 'items' }]);
		expect(performance.now() - started).toBeLessThan(2000);
	});

	it('given a 100000 level deep array, when validated, then it is a type error found without recursion', () => {
		let deep: unknown = [];
		for (let level = 0; level < 100_000; level += 1) deep = [deep];
		const started = performance.now();

		const issues = reasons(schema, { query: 'x', tags: deep });

		expect(issues).toStrictEqual([{ path: 'tags[0]', reason: 'type' }]);
		expect(performance.now() - started).toBeLessThan(2000);
	});
});

describe('parseBoundedJson', () => {
	const limits = { maxChars: 40, maxDepth: 3 };

	it('given valid json within the limits, when parsed, then it returns the value', () => {
		expect(parseBoundedJson('{"a":[1,2,{"b":null}]}', limits)).toStrictEqual({
			ok: true,
			value: { a: [1, 2, { b: null }] }
		});
	});

	it('given text exactly at maxChars and one over, when parsed, then the boundary is inclusive', () => {
		const exact = JSON.stringify({ k: 'x'.repeat(40 - 8) });
		expect(exact).toHaveLength(40);

		expect(parseBoundedJson(exact, limits).ok).toBe(true);
		expect(parseBoundedJson(`${exact} `, limits)).toStrictEqual({ ok: false, reason: 'size' });
	});

	it('given nesting exactly at maxDepth and one deeper, when parsed, then the boundary is inclusive', () => {
		expect(parseBoundedJson('[[[1]]]', limits).ok).toBe(true);
		expect(parseBoundedJson('[[[[1]]]]', limits)).toStrictEqual({ ok: false, reason: 'depth' });
		expect(parseBoundedJson('{"a":{"b":{"c":{}}}}', limits)).toStrictEqual({
			ok: false,
			reason: 'depth'
		});
	});

	it('given brackets and escaped quotes inside strings, when parsed, then they do not count as depth', () => {
		const text = '{"a":"[[[[[[[[ \\" ]]]] {{{{"}';

		expect(parseBoundedJson(text, limits)).toStrictEqual({
			ok: true,
			value: { a: '[[[[[[[[ " ]]]] {{{{' }
		});
	});

	it('given an escaped quote that would end a string early, when parsed, then the brackets after it stay inside the string', () => {
		const text = '{"a":"\\"[[[[[[[["}';

		expect(parseBoundedJson(text, limits)).toStrictEqual({
			ok: true,
			value: { a: '"[[[[[[[[' }
		});
	});

	it('given broken json, when parsed, then it reports a syntax error and never throws', () => {
		for (const text of ['', '{', '{"a":}', 'nope', '{"a":1}}', "{'a':1}", ']]]][[[[']) {
			expect(parseBoundedJson(text, limits)).toStrictEqual({ ok: false, reason: 'syntax' });
		}
	});

	it('given a non-string input, when parsed, then it is rejected as size and never throws', () => {
		expect(parseBoundedJson(undefined as unknown as string, limits)).toStrictEqual({
			ok: false,
			reason: 'size'
		});
	});

	it('given an own __proto__ key, when parsed, then it stays a plain data property and nothing is polluted', () => {
		const parsed = parseBoundedJson('{"__proto__":{"polluted":true},"a":1}', limits);

		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(Object.keys(parsed.value as object)).toStrictEqual(['__proto__', 'a']);
		expect(Object.getPrototypeOf(parsed.value)).toBe(Object.prototype);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	it('given a million characters and a deeply nested payload, when parsed, then both are rejected within a generous time bound', () => {
		const started = performance.now();

		const big = parseBoundedJson(`["${'x'.repeat(1_000_000)}"]`, { maxChars: 4000, maxDepth: 8 });
		const deep = parseBoundedJson('['.repeat(3000) + ']'.repeat(3000), {
			maxChars: 20000,
			maxDepth: 8
		});

		expect(big).toStrictEqual({ ok: false, reason: 'size' });
		expect(deep).toStrictEqual({ ok: false, reason: 'depth' });
		expect(performance.now() - started).toBeLessThan(1000);
	});

	it('given closers before openers, when parsed, then the text fails as syntax and enough openers still trip the depth limit', () => {
		const hidden = `]]]]]]${'['.repeat(10)}`;

		expect(parseBoundedJson(hidden, { maxChars: 100, maxDepth: 8 })).toStrictEqual({
			ok: false,
			reason: 'syntax'
		});
		expect(
			parseBoundedJson(`${hidden}${'['.repeat(10)}`, { maxChars: 100, maxDepth: 8 })
		).toStrictEqual({
			ok: false,
			reason: 'depth'
		});
	});
});
