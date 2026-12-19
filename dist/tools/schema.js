import { codePointLength } from '../grounding/util.js';
import { DEFAULT_ARRAY_MAX_ITEMS, DEFAULT_STRING_MAX_CHARS } from './constants.js';
const PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SCHEMA_DEPTH = 6;
const MAX_SCHEMA_NODES = 256;
const MAX_PROPERTIES = 32;
const MAX_ENUM_VALUES = 64;
const MAX_ENUM_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 500;
const STRING_CEILING = 10000;
const ARRAY_CEILING = 100;
const MAX_ISSUES = 5;
const ALLOWED_KEYS = {
    string: new Set(['type', 'description', 'enum', 'minLength', 'maxLength']),
    integer: new Set(['type', 'description', 'minimum', 'maximum']),
    number: new Set(['type', 'description', 'minimum', 'maximum']),
    boolean: new Set(['type', 'description']),
    array: new Set(['type', 'description', 'items', 'minItems', 'maxItems']),
    object: new Set(['type', 'description', 'properties', 'required', 'additionalProperties'])
};
function fail(message) {
    throw new TypeError(`tool schema ${message}`);
}
function plainRecord(value, what) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        fail(`${what} must be an object`);
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
        fail(`${what} must be a plain object`);
    for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== 'string')
            fail(`${what} keys must be strings`);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor))
            fail(`${what} must not use accessor properties`);
    }
    return value;
}
function count(value, what, min, max) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        fail(`${what} must be an integer from ${min} to ${max}`);
    }
    return value;
}
function finite(value, what) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        fail(`${what} must be a finite number`);
    return value;
}
function describe(value) {
    if (value === undefined)
        return undefined;
    if (typeof value !== 'string' ||
        value.trim() === '' ||
        codePointLength(value) > MAX_DESCRIPTION_CHARS) {
        fail(`description must be a string of 1 to ${MAX_DESCRIPTION_CHARS} characters`);
    }
    return value;
}
function compileNode(raw, depth, budget) {
    if (depth > MAX_SCHEMA_DEPTH)
        fail('is nested too deeply');
    budget.nodes += 1;
    if (budget.nodes > MAX_SCHEMA_NODES)
        fail('has too many nodes');
    const node = plainRecord(raw, 'node');
    const type = node.type;
    const allowed = typeof type === 'string' && Object.hasOwn(ALLOWED_KEYS, type) ? ALLOWED_KEYS[type] : null;
    if (!allowed)
        fail('node type must be string, integer, number, boolean, array or object');
    for (const key of Object.keys(node)) {
        if (!allowed.has(key))
            fail(`keyword ${key.slice(0, 40)} is not supported for ${String(type)}`);
    }
    const description = describe(node.description);
    const base = description === undefined ? {} : { description };
    if (type === 'boolean')
        return { type, ...base };
    if (type === 'string') {
        let values;
        if (node.enum !== undefined) {
            if (!Array.isArray(node.enum) ||
                node.enum.length === 0 ||
                node.enum.length > MAX_ENUM_VALUES ||
                !node.enum.every((entry) => typeof entry === 'string' && entry !== '' && codePointLength(entry) <= MAX_ENUM_CHARS) ||
                new Set(node.enum).size !== node.enum.length) {
                fail('enum must hold 1 to 64 distinct non-empty strings');
            }
            values = [...node.enum];
        }
        const minLength = node.minLength === undefined
            ? undefined
            : count(node.minLength, 'minLength', 0, STRING_CEILING);
        const maxLength = node.maxLength === undefined
            ? values
                ? undefined
                : DEFAULT_STRING_MAX_CHARS
            : count(node.maxLength, 'maxLength', 1, STRING_CEILING);
        if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
            fail('minLength must not exceed maxLength');
        }
        return {
            type,
            ...base,
            ...(values ? { enum: values } : {}),
            ...(minLength !== undefined ? { minLength } : {}),
            ...(maxLength !== undefined ? { maxLength } : {})
        };
    }
    if (type === 'integer' || type === 'number') {
        const minimum = node.minimum === undefined ? undefined : finite(node.minimum, 'minimum');
        const maximum = node.maximum === undefined ? undefined : finite(node.maximum, 'maximum');
        if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
            fail('minimum must not exceed maximum');
        }
        return {
            type,
            ...base,
            ...(minimum !== undefined ? { minimum } : {}),
            ...(maximum !== undefined ? { maximum } : {})
        };
    }
    if (type === 'array') {
        const items = compileNode(node.items, depth + 1, budget);
        const minItems = node.minItems === undefined ? undefined : count(node.minItems, 'minItems', 0, ARRAY_CEILING);
        const maxItems = node.maxItems === undefined
            ? DEFAULT_ARRAY_MAX_ITEMS
            : count(node.maxItems, 'maxItems', 1, ARRAY_CEILING);
        if (minItems !== undefined && minItems > maxItems)
            fail('minItems must not exceed maxItems');
        return { type, ...base, items, ...(minItems !== undefined ? { minItems } : {}), maxItems };
    }
    if (node.additionalProperties !== undefined && node.additionalProperties !== false) {
        fail('additionalProperties may only be false');
    }
    const source = plainRecord(node.properties, 'properties');
    const names = Object.keys(source);
    if (names.length > MAX_PROPERTIES)
        fail('has too many properties');
    const properties = {};
    for (const name of names) {
        if (!PROPERTY_NAME.test(name) || FORBIDDEN_KEYS.has(name))
            fail('property names must be safe identifiers');
        Object.defineProperty(properties, name, {
            value: compileNode(source[name], depth + 1, budget),
            enumerable: true,
            writable: true,
            configurable: true
        });
    }
    const required = node.required === undefined ? [] : node.required;
    if (!Array.isArray(required) ||
        !required.every((name) => typeof name === 'string' && names.includes(name)) ||
        new Set(required).size !== required.length) {
        fail('required must list distinct declared properties');
    }
    return {
        type: 'object',
        ...base,
        properties,
        required: [...required],
        additionalProperties: false
    };
}
export function validateToolSchema(schema) {
    const compiled = compileNode(schema, 1, { nodes: 0 });
    if (compiled.type !== 'object')
        fail('root must be an object schema');
    return compiled;
}
class Collector {
    issues = [];
    add(path, reason) {
        if (this.issues.length < MAX_ISSUES)
            this.issues.push({ path, reason });
    }
}
function child(path, name) {
    return path === '' ? name : `${path}.${name}`;
}
function check(schema, value, path, found) {
    switch (schema.type) {
        case 'string': {
            if (typeof value !== 'string')
                return found.add(path, 'type');
            const max = schema.maxLength ?? (schema.enum ? STRING_CEILING : DEFAULT_STRING_MAX_CHARS);
            if (value.length > max * 2)
                return found.add(path, 'length');
            const length = codePointLength(value);
            if (length > max || length < (schema.minLength ?? 0))
                return found.add(path, 'length');
            if (schema.enum && !schema.enum.includes(value))
                return found.add(path, 'enum');
            return value;
        }
        case 'integer':
        case 'number': {
            if (typeof value !== 'number' || !Number.isFinite(value))
                return found.add(path, 'type');
            if (schema.type === 'integer' && !Number.isSafeInteger(value))
                return found.add(path, 'type');
            if ((schema.minimum !== undefined && value < schema.minimum) ||
                (schema.maximum !== undefined && value > schema.maximum)) {
                return found.add(path, 'range');
            }
            return value;
        }
        case 'boolean':
            return typeof value === 'boolean' ? value : found.add(path, 'type');
        case 'array': {
            if (!Array.isArray(value))
                return found.add(path, 'type');
            if (value.length > (schema.maxItems ?? DEFAULT_ARRAY_MAX_ITEMS) ||
                value.length < (schema.minItems ?? 0)) {
                return found.add(path, 'items');
            }
            const out = [];
            for (let index = 0; index < value.length; index += 1) {
                out.push(check(schema.items, value[index], `${path}[${index}]`, found));
            }
            return out;
        }
        default: {
            if (typeof value !== 'object' || value === null || Array.isArray(value)) {
                return found.add(path, 'type');
            }
            const keys = Object.keys(value);
            if (keys.some((key) => FORBIDDEN_KEYS.has(key)))
                return found.add(path, 'forbidden');
            const out = {};
            for (const key of keys) {
                if (!Object.hasOwn(schema.properties, key))
                    found.add(path, 'unexpected');
            }
            const required = new Set(schema.required ?? []);
            for (const name of Object.keys(schema.properties)) {
                if (FORBIDDEN_KEYS.has(name))
                    continue;
                const present = Object.hasOwn(value, name);
                if (!present) {
                    if (required.has(name))
                        found.add(child(path, name), 'required');
                    continue;
                }
                Object.defineProperty(out, name, {
                    value: check(schema.properties[name], value[name], child(path, name), found),
                    enumerable: true,
                    writable: true,
                    configurable: true
                });
            }
            return out;
        }
    }
}
export function validateToolArguments(schema, value) {
    const found = new Collector();
    const out = check(schema, value, '', found);
    if (found.issues.length > 0)
        return { ok: false, issues: found.issues };
    return { ok: true, value: out };
}
