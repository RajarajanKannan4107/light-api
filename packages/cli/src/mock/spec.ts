export interface JsonSchema {
  type?: string;
  format?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  enum?: unknown[];
  $ref?: string;
  allOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
}

export interface MediaTypeObject {
  schema?: JsonSchema;
}

export interface MockResponseObject {
  description?: string;
  content?: Record<string, MediaTypeObject>;
  $ref?: string;
}

export interface MockOperation {
  requestBody?: {
    content?: Record<string, MediaTypeObject>;
  };
  responses?: Record<string, MockResponseObject>;
}

export interface MockableSpec {
  paths?: Record<string, Partial<Record<string, MockOperation>> | undefined>;
  components?: {
    schemas?: Record<string, JsonSchema>;
    responses?: Record<string, MockResponseObject>;
  };
}

export const HTTP_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const;

const HTTP_METHOD_SET = new Set<string>(HTTP_METHODS);

export interface ResponsePlan {
  status: number;
  schema: JsonSchema;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Resolves a local JSON Pointer (`#/components/schemas/User`). External refs are ignored. */
export function lookupPointer(document: object, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  let current: unknown = document;
  for (const raw of ref.slice(2).split('/')) {
    if (!isRecord(current)) return undefined;
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!(key in current)) return undefined;
    current = current[key];
  }
  return current;
}

function schemaFromContent(
  content: Record<string, MediaTypeObject> | undefined,
): JsonSchema | undefined {
  if (!content) return undefined;
  const keys = Object.keys(content);
  const exact = keys.find((key) => {
    const media = key.toLowerCase();
    return media === 'application/json' || media.startsWith('application/json;');
  });
  const jsonKey = exact ?? keys.find((key) => /\/([a-z0-9.+-]+\+)?json\b/i.test(key.toLowerCase()));
  return jsonKey ? content[jsonKey]?.schema : undefined;
}

function resolveResponse(
  response: MockResponseObject | undefined,
  spec: MockableSpec,
): MockResponseObject | undefined {
  if (!response?.$ref) return response;
  const target = lookupPointer(spec, response.$ref);
  return isRecord(target) ? (target as MockResponseObject) : undefined;
}

/**
 * Picks the JSON schema a mock response should follow.
 * Prefers a 2xx response schema (200 first), then the request body schema.
 * When neither exists, the response is an empty object — nothing is invented.
 */
export function responsePlan(operation: MockOperation, spec: MockableSpec): ResponsePlan {
  const responses = operation.responses ?? {};
  const statuses = Object.keys(responses)
    .filter((code) => /^2\d\d$/.test(code))
    .sort((a, b) => {
      if (a === '200') return -1;
      if (b === '200') return 1;
      return Number(a) - Number(b);
    });

  for (const code of statuses) {
    const response = resolveResponse(responses[code], spec);
    const schema = schemaFromContent(response?.content);
    if (schema) return { status: Number(code), schema };
  }

  const body = schemaFromContent(operation.requestBody?.content);
  if (body) return { status: 200, schema: body };

  return { status: 200, schema: { type: 'object', properties: {} } };
}

export interface CompiledRoute {
  method: string;
  path: string;
  regex: RegExp;
  operation: MockOperation;
}

export function compileRoutes(spec: MockableSpec): CompiledRoute[] {
  const routes: CompiledRoute[] = [];
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    if (!isRecord(item)) continue;
    for (const [method, operation] of Object.entries(item)) {
      if (!HTTP_METHOD_SET.has(method) || !isRecord(operation)) continue;
      routes.push({
        method,
        path,
        regex: compilePath(path),
        operation: operation as MockOperation,
      });
    }
  }
  routes.sort((a, b) => specificity(b.path) - specificity(a.path));
  return routes;
}

export function countOperations(spec: MockableSpec): number {
  return compileRoutes(spec).length;
}

function compilePath(openApiPath: string): RegExp {
  const segments = openApiPath.split('/').filter((segment) => segment.length > 0);
  const pattern = segments
    .map((segment) => {
      if (/^\{[^}]+\}$/.test(segment)) return '([^/]+)';
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return new RegExp(`^/${pattern}$`);
}

function specificity(path: string): number {
  return path
    .split('/')
    .filter(Boolean)
    .reduce((score, segment) => {
      return score + (/^\{[^}]+\}$/.test(segment) ? 1 : 10);
    }, 0);
}

export type RouteMatch =
  { kind: 'hit'; route: CompiledRoute } | { kind: 'method'; allow: string[] } | { kind: 'miss' };

export function matchRoute(routes: CompiledRoute[], method: string, pathname: string): RouteMatch {
  const hits = routes.filter((route) => route.regex.test(pathname));
  if (hits.length === 0) return { kind: 'miss' };
  const route = hits.find((candidate) => candidate.method === method);
  if (!route) {
    const allow = [...new Set(hits.map((candidate) => candidate.method.toUpperCase()))];
    return { kind: 'method', allow };
  }
  return { kind: 'hit', route };
}

export function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.slice(0, -1);
  return pathname;
}
