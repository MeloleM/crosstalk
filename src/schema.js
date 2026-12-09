// Zero-dependency JSON Schema 2020-12 subset validator for protocol/v1 records.
// Supports: type (including union arrays), required, properties, enum, const,
// pattern, minimum, maxLength, items. Unknown fields are ignored per crosstalk/1.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCHEMA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'protocol', 'v1');
const schemaCache = new Map();
const regexCache = new Map();

function loadSchema(schemaName) {
  const key = String(schemaName).replace(/\.schema\.json$/, '');
  if (schemaCache.has(key)) return schemaCache.get(key);
  if (!/^[a-z0-9_-]+$/i.test(key)) throw new Error(`unknown schema "${schemaName}"`);
  const file = path.join(SCHEMA_DIR, `${key}.schema.json`);
  if (!fs.existsSync(file)) throw new Error(`unknown schema "${schemaName}"`);
  const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
  schemaCache.set(key, schema);
  return schema;
}

function getRegex(pattern) {
  let re = regexCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern);
    regexCache.set(pattern, re);
  }
  return re;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function matchesType(v, t) {
  switch (t) {
    case 'null': return v === null;
    case 'boolean': return typeof v === 'boolean';
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return typeof v === 'number' && Number.isInteger(v);
    case 'array': return Array.isArray(v);
    case 'object': return isPlainObject(v);
    default: return false;
  }
}

function check(schema, val, at, errors) {
  if (!schema || typeof schema !== 'object') return;

  if (schema.const !== undefined && val !== schema.const) {
    errors.push(`${at}: expected ${JSON.stringify(schema.const)}, got ${JSON.stringify(val)}`);
    return;
  }

  if (schema.enum !== undefined && !schema.enum.includes(val)) {
    errors.push(`${at}: must be one of ${schema.enum.map((x) => JSON.stringify(x)).join(', ')}`);
    return;
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesType(val, t))) {
      errors.push(`${at}: expected type ${allowed.join('|')}, got ${val === null ? 'null' : Array.isArray(val) ? 'array' : typeof val}`);
      return;
    }
  }

  if (typeof val === 'string') {
    if (schema.maxLength !== undefined && val.length > schema.maxLength) {
      errors.push(`${at}: length ${val.length} exceeds maxLength ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined && !getRegex(schema.pattern).test(val)) {
      errors.push(`${at}: does not match pattern ${schema.pattern}`);
    }
  }

  if (typeof val === 'number') {
    if (schema.minimum !== undefined && val < schema.minimum) {
      errors.push(`${at}: ${val} is less than minimum ${schema.minimum}`);
    }
  }

  if (Array.isArray(val) && schema.items) {
    for (let i = 0; i < val.length; i++) {
      check(schema.items, val[i], `${at}[${i}]`, errors);
    }
  }

  if (isPlainObject(val)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(val, req) || val[req] === undefined) {
          errors.push(`${at}.${req}: required property missing`);
        }
      }
    }
    if (schema.properties) {
      for (const [k, propSchema] of Object.entries(schema.properties)) {
        if (Object.prototype.hasOwnProperty.call(val, k) && val[k] !== undefined) {
          check(propSchema, val[k], `${at}.${k}`, errors);
        }
      }
    }
  }
}

/** Validate `obj` against `protocol/v1/<schemaName>.schema.json`. */
export function validate(schemaName, obj) {
  const schema = loadSchema(schemaName);
  const errors = [];
  check(schema, obj, '$', errors);
  return { ok: errors.length === 0, errors };
}
