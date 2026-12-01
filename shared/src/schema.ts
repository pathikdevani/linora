// Single source of truth for API payloads (docs/decisions/0022-api-first.md): each builder returns a
// plain JSON Schema object (OpenAPI 3.1 is generated from these by tools/gen-openapi.mjs) that also
// carries its TypeScript type, read with `Static<typeof schema>`. `validate` checks a value at
// runtime (API service, MCP adapter). No dependencies; supports the subset we use.

declare const TYPE: unique symbol;
declare const OPT: unique symbol;

export type JsonObject = { readonly [k: string]: unknown };
/** A JSON Schema that statically describes values of type T. */
export type TSchema<T = unknown> = JsonObject & { readonly [TYPE]?: T };
/** Marks an object property as optional. */
export type TOptional<T> = TSchema<T> & { readonly [OPT]: true };

export type Static<S> = S extends { readonly [TYPE]?: infer T } ? Exclude<T, undefined> : never;

type OptKeys<P> = { [K in keyof P]: P[K] extends { readonly [OPT]: true } ? K : never }[keyof P];
type ReqKeys<P> = Exclude<keyof P, OptKeys<P>>;
type Flat<T> = { [K in keyof T]: T[K] } & {};
export type ObjectStatic<P> = Flat<{ [K in ReqKeys<P>]: Static<P[K]> } & { [K in OptKeys<P>]?: Static<P[K]> }>;

const OPTIONAL = Symbol('optional');

interface Common {
  description?: string;
}

function mk<T>(s: object): TSchema<T> {
  return s as TSchema<T>;
}

export const S = {
  string: (o: Common & { minLength?: number; maxLength?: number; pattern?: string; format?: string } = {}) => mk<string>({ type: 'string', ...o }),
  number: (o: Common & { minimum?: number; maximum?: number } = {}) => mk<number>({ type: 'number', ...o }),
  integer: (o: Common & { minimum?: number; maximum?: number } = {}) => mk<number>({ type: 'integer', ...o }),
  boolean: (o: Common = {}) => mk<boolean>({ type: 'boolean', ...o }),
  literal: <const V extends string | number | boolean>(value: V, o: Common = {}) => mk<V>({ const: value, ...o }),
  enum: <const V extends string>(values: readonly V[], o: Common = {}) => mk<V>({ type: 'string', enum: values, ...o }),
  array: <I>(items: TSchema<I>, o: Common & { minItems?: number; maxItems?: number } = {}) => mk<I[]>({ type: 'array', items, ...o }),
  /** Free-form object (e.g. op props); validated further by the op validator. */
  record: <V>(values: TSchema<V>, o: Common & { maxProperties?: number } = {}) => mk<Record<string, V>>({ type: 'object', additionalProperties: values, ...o }),
  object: <P extends Record<string, TSchema>>(properties: P, o: Common = {}) => {
    const required = Object.keys(properties).filter((k) => !(properties[k] as Record<symbol, unknown>)[OPTIONAL]);
    return mk<ObjectStatic<P>>({ type: 'object', properties, required, additionalProperties: false, ...o });
  },
  optional: <T>(s: TSchema<T>): TOptional<T> => {
    const c = { ...s };
    Object.defineProperty(c, OPTIONAL, { value: true, enumerable: false });
    return c as TOptional<T>;
  },
  nullable: <T>(s: TSchema<T>) => mk<T | null>({ anyOf: [s, { type: 'null' }] }),
  union: <A, B>(a: TSchema<A>, b: TSchema<B>, o: Common = {}) => mk<A | B>({ anyOf: [a, b], ...o }),
  /** Opaque value documented elsewhere (binary bodies, arbitrary JSON). */
  unknown: (o: Common = {}) => mk<unknown>({ ...o }),
};

/** Returns null when valid, otherwise "path: message" for the first problem. */
export function validate(schema: TSchema, value: unknown, path = '$'): string | null {
  const s = schema as Record<string, unknown>;
  if ('const' in s && value !== s.const) return `${path}: must be ${JSON.stringify(s.const)}`;
  if (Array.isArray(s.anyOf)) {
    for (const sub of s.anyOf as TSchema[]) if (validate(sub, value, path) === null) return null;
    return `${path}: does not match any allowed shape`;
  }
  switch (s.type) {
    case 'null':
      return value === null ? null : `${path}: must be null`;
    case 'string': {
      if (typeof value !== 'string') return `${path}: must be a string`;
      if (typeof s.minLength === 'number' && value.length < s.minLength) return `${path}: shorter than ${s.minLength}`;
      if (typeof s.maxLength === 'number' && value.length > s.maxLength) return `${path}: longer than ${s.maxLength}`;
      if (Array.isArray(s.enum) && !s.enum.includes(value)) return `${path}: must be one of ${s.enum.join(', ')}`;
      if (typeof s.pattern === 'string' && !new RegExp(s.pattern).test(value)) return `${path}: bad format`;
      return null;
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${path}: must be a finite number`;
      if (s.type === 'integer' && !Number.isInteger(value)) return `${path}: must be an integer`;
      if (typeof s.minimum === 'number' && value < s.minimum) return `${path}: below ${s.minimum}`;
      if (typeof s.maximum === 'number' && value > s.maximum) return `${path}: above ${s.maximum}`;
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : `${path}: must be a boolean`;
    case 'array': {
      if (!Array.isArray(value)) return `${path}: must be an array`;
      if (typeof s.minItems === 'number' && value.length < s.minItems) return `${path}: needs at least ${s.minItems} items`;
      if (typeof s.maxItems === 'number' && value.length > s.maxItems) return `${path}: at most ${s.maxItems} items`;
      for (let i = 0; i < value.length; i++) {
        const e = validate(s.items as TSchema, value[i], `${path}[${i}]`);
        if (e) return e;
      }
      return null;
    }
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return `${path}: must be an object`;
      const v = value as Record<string, unknown>;
      const props = (s.properties ?? {}) as Record<string, TSchema>;
      for (const k of (s.required ?? []) as string[]) if (v[k] === undefined) return `${path}.${k}: required`;
      const keys = Object.keys(v);
      if (typeof s.maxProperties === 'number' && keys.length > s.maxProperties) return `${path}: too many properties`;
      for (const k of keys) {
        if (v[k] === undefined) continue;
        // Own keys only: a key named after an Object.prototype member (__proto__, constructor, toString) is an
        // unknown field, never a lookup that finds the prototype's value and passes as an empty schema.
        const ps = (Object.hasOwn(props, k) ? props[k] : undefined) ?? (typeof s.additionalProperties === 'object' ? (s.additionalProperties as TSchema) : undefined);
        if (!ps) {
          if (s.additionalProperties === false) return `${path}.${k}: unknown field`;
          continue;
        }
        const e = validate(ps, v[k], `${path}.${k}`);
        if (e) return e;
      }
      return null;
    }
    default:
      return null;
  }
}
