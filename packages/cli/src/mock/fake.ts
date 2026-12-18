import { faker } from '@faker-js/faker';
import { isRecord, lookupPointer } from './spec.js';
import type { JsonSchema, MockableSpec } from './spec.js';

const MAX_DEPTH = 4;

type NameKind = 'email' | 'name' | 'price' | 'createdAt' | 'id';

function classifyName(name: string): NameKind | undefined {
  switch (name.toLowerCase().replace(/[_-]/g, '')) {
    case 'email':
      return 'email';
    case 'name':
      return 'name';
    case 'price':
      return 'price';
    case 'createdat':
      return 'createdAt';
    case 'id':
      return 'id';
    default:
      return undefined;
  }
}

function isoDateTime(): string {
  return faker.date.recent().toISOString();
}

function isoDate(): string {
  return isoDateTime().slice(0, 10);
}

function valueFromName(
  kind: NameKind,
  type: string | undefined,
  format: string | undefined,
): unknown | undefined {
  if (type === 'boolean' || type === 'array' || type === 'object') return undefined;

  if (kind === 'email' && type !== 'number' && type !== 'integer') return faker.internet.email();
  if (kind === 'name' && type !== 'number' && type !== 'integer') return faker.person.fullName();
  if (kind === 'createdAt' && type !== 'number' && type !== 'integer') {
    return format === 'date' ? isoDate() : isoDateTime();
  }
  if (kind === 'id') {
    if (type === 'integer' || type === 'number')
      return faker.number.int({ min: 1, max: 1_000_000 });
    return faker.string.uuid();
  }
  if (kind === 'price') {
    if (type === 'integer') return faker.number.int({ min: 1, max: 10_000 });
    if (type === 'string') return faker.commerce.price({ min: 1, max: 999, dec: 2 });
    return faker.number.float({ min: 1, max: 999, fractionDigits: 2 });
  }
  return undefined;
}

function valueFromFormat(
  format: string | undefined,
  type: string | undefined,
): unknown | undefined {
  if (type !== undefined && type !== 'string') return undefined;
  switch (format) {
    case 'email':
    case 'idn-email':
      return faker.internet.email();
    case 'uuid':
    case 'guid':
      return faker.string.uuid();
    case 'date-time':
      return isoDateTime();
    case 'date':
      return isoDate();
    case 'uri':
    case 'url':
    case 'uri-reference':
      return faker.internet.url();
    default:
      return undefined;
  }
}

function valueFromType(type: string | undefined): unknown {
  switch (type) {
    case 'integer':
      return faker.number.int({ min: 0, max: 10_000 });
    case 'number':
      return faker.number.float({ min: 0, max: 10_000, fractionDigits: 2 });
    case 'boolean':
      return faker.datatype.boolean();
    case 'null':
      return null;
    default:
      return faker.lorem.word();
  }
}

function unwrap(schema: JsonSchema, spec: MockableSpec, seen: Set<string>): JsonSchema {
  if (schema.$ref) {
    if (seen.has(schema.$ref)) return {};
    const target = lookupPointer(spec, schema.$ref);
    if (!isRecord(target)) return {};
    const next = new Set(seen);
    next.add(schema.$ref);
    return unwrap(target as JsonSchema, spec, next);
  }
  if (schema.allOf?.length) {
    return mergeAllOf(schema.allOf.map((part) => unwrap(part, spec, seen)));
  }
  const branch = schema.oneOf?.[0] ?? schema.anyOf?.[0];
  if (branch) return unwrap(branch, spec, seen);
  return schema;
}

function mergeAllOf(parts: JsonSchema[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  let type: string | undefined;
  let items: JsonSchema | undefined;
  let format: string | undefined;
  let enumValues: unknown[] | undefined;
  for (const part of parts) {
    if (part.properties) Object.assign(properties, part.properties);
    if (part.type) type = part.type;
    if (part.items) items = part.items;
    if (part.format) format = part.format;
    if (part.enum) enumValues = part.enum;
  }
  return {
    type: type ?? (Object.keys(properties).length > 0 ? 'object' : undefined),
    properties: Object.keys(properties).length > 0 ? properties : undefined,
    items,
    format,
    enum: enumValues,
  };
}

/**
 * Builds one fake JSON value for an OpenAPI schema.
 * Field names `email`, `name`, `price`, `createdAt`, and `id` pick a matching
 * faker generator when the schema type allows it; otherwise the schema type
 * (and format) decides.
 */
export function fakeFromSchema(
  schema: JsonSchema | undefined,
  spec: MockableSpec,
  propertyName?: string,
  depth = 0,
  seen: Set<string> = new Set(),
): unknown {
  if (!schema || depth > MAX_DEPTH) {
    return propertyName ? valueFromType(undefined) : null;
  }

  if (schema.$ref) {
    if (seen.has(schema.$ref)) return {};
    const target = lookupPointer(spec, schema.$ref);
    if (!isRecord(target)) return {};
    const next = new Set(seen);
    next.add(schema.$ref);
    return fakeFromSchema(target as JsonSchema, spec, propertyName, depth, next);
  }

  const resolved = unwrap(schema, spec, seen);
  if (resolved.enum && resolved.enum.length > 0) {
    return faker.helpers.arrayElement(resolved.enum);
  }

  const type = resolved.type;
  if (type === 'array' || (type === undefined && resolved.items)) {
    const item = resolved.items ?? { type: 'string' };
    return [0, 1].map(() => fakeFromSchema(item, spec, undefined, depth + 1, seen));
  }

  if (type === 'object' || (type === undefined && resolved.properties)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(resolved.properties ?? {})) {
      out[key] = fakeFromSchema(child, spec, key, depth + 1, seen);
    }
    return out;
  }

  const kind = propertyName ? classifyName(propertyName) : undefined;
  if (kind) {
    const named = valueFromName(kind, type, resolved.format);
    if (named !== undefined) return named;
  }

  const formatted = valueFromFormat(resolved.format, type);
  if (formatted !== undefined) return formatted;

  return valueFromType(type);
}
