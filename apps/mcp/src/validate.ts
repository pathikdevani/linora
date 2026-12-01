// Argument validation against the tool's JSON Schema (the subset shared/src/mcp.ts uses: type, properties,
// required, additionalProperties: false, enum, minimum/maximum, minItems/maxItems, items). Errors name the
// JSON path and say how to fix it ("nodes[0].colour: unknown property (did you mean fill?)"), because the
// agent reads them and retries. No SDK/ajv validation: messages are written for agents, not developers.

import type { JsonSchema } from '@linorahq/shared';
import { suggest } from './errors.ts';

type S = Record<string, unknown>;

export interface ValidateOptions {
  /** Stop after this many problems. */
  max?: number;
  /** Recursion hook: schema for a nested value (create_nodes children use the node spec schema). */
  resolve?: (schema: S, path: string) => S;
}

function typeName(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function fmtEnum(values: readonly unknown[]): string {
  return values.map((v) => String(v)).join(', ');
}

/** Returns problems (empty = valid). */
export function validateArgs(schema: JsonSchema, value: unknown, opts: ValidateOptions = {}): string[] {
  const out: string[] = [];
  const max = opts.max ?? 20;
  walk(schema as S, value, '', out, max, opts);
  return out;
}

function walk(schema: S, v: unknown, path: string, out: string[], max: number, opts: ValidateOptions): void {
  if (out.length >= max) return;
  const where = path || 'arguments';
  const t = schema.type as string | undefined;
  switch (t) {
    case 'object': {
      if (typeName(v) !== 'object') {
        out.push(`${where}: expected an object, got ${typeName(v)}`);
        return;
      }
      const obj = v as Record<string, unknown>;
      const props = (schema.properties ?? {}) as Record<string, S>;
      const names = Object.keys(props);
      for (const r of (schema.required ?? []) as string[]) {
        if (obj[r] === undefined) out.push(`${path ? path + '.' : ''}${r}: required`);
      }
      for (const [k, val] of Object.entries(obj)) {
        const p = path ? `${path}.${k}` : k;
        // own keys only: "constructor" or "__proto__" must not find Object.prototype's members (an unknown property)
        const sub = Object.hasOwn(props, k) ? props[k] : undefined;
        if (!sub) {
          if (schema.additionalProperties === false) out.push(`${p}: unknown property${suggest(k, names)}${names.length && names.length <= 12 ? `; valid: ${names.join(', ')}` : ''}`);
          continue;
        }
        if (val === undefined) continue;
        walk(opts.resolve ? opts.resolve(sub, p) : sub, val, p, out, max, opts);
        if (out.length >= max) return;
      }
      return;
    }
    case 'array': {
      if (!Array.isArray(v)) {
        out.push(`${where}: expected an array, got ${typeName(v)}`);
        return;
      }
      if (typeof schema.minItems === 'number' && v.length < schema.minItems) out.push(`${where}: needs at least ${schema.minItems} item(s)`);
      if (typeof schema.maxItems === 'number' && v.length > schema.maxItems) out.push(`${where}: at most ${schema.maxItems} items (got ${v.length}); split into several calls`);
      const items = schema.items as S | undefined;
      if (items) {
        for (let i = 0; i < v.length && out.length < max; i++) {
          const p = `${path}[${i}]`;
          walk(opts.resolve ? opts.resolve(items, p) : items, v[i], p, out, max, opts);
        }
      }
      return;
    }
    case 'string': {
      if (typeof v !== 'string') {
        const idLike = /(^|\.)(id|ids\[\d+\]|rootId|parentId|afterId|within)$/.test(path);
        out.push(`${where}: expected a string, got ${typeName(v)}${typeof v === 'number' && idLike ? ' (node ids are strings like "3:1042")' : ''}`);
        return;
      }
      if (Array.isArray(schema.enum) && !schema.enum.includes(v)) out.push(`${where}: "${v}" is not one of ${fmtEnum(schema.enum)}${suggest(v, schema.enum as string[])}`);
      return;
    }
    case 'number':
    case 'integer': {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        out.push(`${where}: expected a ${t}, got ${typeName(v)}${typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? ` (send ${v} without quotes)` : ''}`);
        return;
      }
      if (t === 'integer' && !Number.isInteger(v)) out.push(`${where}: expected an integer, got ${v}`);
      if (typeof schema.minimum === 'number' && v < schema.minimum) out.push(`${where}: must be >= ${schema.minimum} (got ${v})`);
      if (typeof schema.maximum === 'number' && v > schema.maximum) out.push(`${where}: must be <= ${schema.maximum} (got ${v})`);
      return;
    }
    case 'boolean':
      if (typeof v !== 'boolean') out.push(`${where}: expected true or false, got ${typeName(v)}`);
      return;
    default:
      return;
  }
}
