import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildProgram } from '../src/index.js';
import { parseDelay, parseErrorRate, parsePort, runMock } from '../src/mock/command.js';
import { fakeFromSchema } from '../src/mock/fake.js';
import { loadMockTarget } from '../src/mock/load.js';
import { startMockServer } from '../src/mock/server.js';
import type { MockServerHandle } from '../src/mock/server.js';
import type { MockableSpec } from '../src/mock/spec.js';

const fixtures = fileURLToPath(new URL('../../../fixtures/', import.meta.url));
const mockApi = path.join(fixtures, 'mock-api', 'spec.json');
const docsApi = path.join(fixtures, 'docs-api');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const handles: MockServerHandle[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (handles.length > 0) {
    await handles.pop()!.close();
  }
});

function track(handle: MockServerHandle): MockServerHandle {
  handles.push(handle);
  return handle;
}

describe('fake response shapes', () => {
  const spec: MockableSpec = { paths: {} };

  it('picks values from field names and schema types', () => {
    expect(fakeFromSchema({ type: 'string' }, spec, 'email')).toMatch(EMAIL);
    expect(fakeFromSchema({ type: 'string' }, spec, 'name')).toMatch(/\s/);
    expect(fakeFromSchema({ type: 'number' }, spec, 'price')).toEqual(expect.any(Number));
    expect(fakeFromSchema({ type: 'number' }, spec, 'price') as number).toBeGreaterThan(0);
    expect(fakeFromSchema({ type: 'string' }, spec, 'price')).toMatch(/^\d+\.\d{2}$/);
    expect(fakeFromSchema({ type: 'integer' }, spec, 'price')).toEqual(expect.any(Number));
    expect(Number.isInteger(fakeFromSchema({ type: 'integer' }, spec, 'price'))).toBe(true);

    const createdAt = fakeFromSchema(
      { type: 'string', format: 'date-time' },
      spec,
      'createdAt',
    ) as string;
    expect(createdAt).toBe(new Date(createdAt).toISOString());
    expect(fakeFromSchema({ type: 'string', format: 'date' }, spec, 'created_at')).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );

    expect(fakeFromSchema({ type: 'string' }, spec, 'id')).toMatch(UUID);
    expect(Number.isInteger(fakeFromSchema({ type: 'integer' }, spec, 'id'))).toBe(true);
    expect(fakeFromSchema({ type: 'boolean' }, spec, 'id')).toEqual(expect.any(Boolean));

    expect(fakeFromSchema({ type: 'boolean' }, spec, 'inStock')).toEqual(expect.any(Boolean));
    expect(Number.isInteger(fakeFromSchema({ type: 'integer' }, spec, 'quantity'))).toBe(true);
    expect(fakeFromSchema({ type: 'string' }, spec, 'sku')).toMatch(/^[a-z]+$/);

    const tags = fakeFromSchema({ type: 'array', items: { type: 'string' } }, spec, 'tags');
    expect(tags).toHaveLength(2);
    expect(tags).toEqual([expect.any(String), expect.any(String)]);

    expect(fakeFromSchema({ type: 'string', enum: ['draft', 'live'] }, spec, 'status')).toMatch(
      /^(draft|live)$/,
    );
    expect(fakeFromSchema({ format: 'email' }, spec, 'contact')).toMatch(EMAIL);
    expect(fakeFromSchema({}, spec, 'role')).toMatch(/^[a-z]+$/);
  });

  it('follows local $ref and allOf without inventing extra fields', () => {
    const doc: MockableSpec = {
      paths: {},
      components: {
        schemas: {
          User: {
            allOf: [
              { type: 'object', properties: { id: { type: 'string' } } },
              { $ref: '#/components/schemas/Email' },
            ],
          },
          Email: {
            type: 'object',
            properties: { email: { type: 'string' } },
          },
        },
      },
    };
    const body = fakeFromSchema({ $ref: '#/components/schemas/User' }, doc) as {
      id: string;
      email: string;
    };
    expect(Object.keys(body).sort()).toEqual(['email', 'id']);
    expect(body.id).toMatch(UUID);
    expect(body.email).toMatch(EMAIL);
  });
});

describe('mock server', () => {
  it('serves fixture response shapes, CORS, and request-body fallback', async () => {
    const raw = JSON.parse(fs.readFileSync(mockApi, 'utf8')) as MockableSpec;
    await SwaggerParser.validate(structuredClone(raw) as never);

    const server = track(await startMockServer({ spec: raw, port: 0 }));

    const productRes = await fetch(`${server.url}/products/anything`);
    expect(productRes.status).toBe(200);
    expect(productRes.headers.get('access-control-allow-origin')).toBe('*');
    expect(productRes.headers.get('content-type')).toContain('application/json');
    const product = (await productRes.json()) as Record<string, unknown>;
    expect(Object.keys(product).sort()).toEqual([
      'createdAt',
      'email',
      'id',
      'inStock',
      'name',
      'price',
      'published',
      'quantity',
      'seller',
      'sku',
      'status',
      'tags',
    ]);
    expect(product.id).toMatch(UUID);
    expect(product.email).toMatch(EMAIL);
    expect(product.name).toMatch(/\s/);
    expect(product.price).toEqual(expect.any(Number));
    expect(product.price as number).toBeGreaterThan(0);
    expect(product.createdAt).toBe(new Date(String(product.createdAt)).toISOString());
    expect(product.published).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(product.inStock).toEqual(expect.any(Boolean));
    expect(Number.isInteger(product.quantity)).toBe(true);
    expect(product.sku).toMatch(/^[a-z]+$/);
    expect(product.status).toMatch(/^(draft|live)$/);
    expect(product.tags).toHaveLength(2);
    const seller = product.seller as { name: string; email: string };
    expect(Object.keys(seller).sort()).toEqual(['email', 'name']);
    expect(seller.email).toMatch(EMAIL);
    expect(seller.name).toMatch(/\s/);

    const notesRes = await fetch(`${server.url}/notes`);
    const notes = (await notesRes.json()) as Array<{ id: string; title: string }>;
    expect(notes).toHaveLength(2);
    expect(notes[0]!.id).toMatch(UUID);
    expect(notes[0]!.title).toEqual(expect.any(String));

    const userRes = await fetch(`${server.url}/users/42`);
    const user = (await userRes.json()) as { id: number; email: string; name: string };
    expect(Object.keys(user).sort()).toEqual(['email', 'id', 'name']);
    expect(Number.isInteger(user.id)).toBe(true);
    expect(user.id).toBeGreaterThan(0);
    expect(user.email).toMatch(EMAIL);
    expect(user.name).toMatch(/\s/);

    const orderRes = await fetch(`${server.url}/orders`, { method: 'POST' });
    expect(orderRes.status).toBe(200);
    expect(await orderRes.json()).toEqual({});

    const missing = await fetch(`${server.url}/nope`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Not found' });
    expect(missing.headers.get('access-control-allow-origin')).toBe('*');

    const wrongMethod = await fetch(`${server.url}/products/1`, { method: 'POST' });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toContain('GET');

    const preflight = await fetch(`${server.url}/products/1`, {
      method: 'OPTIONS',
      headers: { 'access-control-request-headers': 'content-type, authorization' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('authorization');
  });

  it('returns HTTP 500 at the given error rate and otherwise the fake body', async () => {
    const spec: MockableSpec = {
      paths: {
        '/health': {
          get: {
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { email: { type: 'string' } } },
                  },
                },
              },
            },
          },
        },
      },
    };

    const failing = track(await startMockServer({ spec, port: 0, errorRate: 1, random: () => 0 }));
    const errorRes = await fetch(`${failing.url}/health`);
    expect(errorRes.status).toBe(500);
    expect(await errorRes.json()).toEqual({ error: 'Mock error' });
    expect(errorRes.headers.get('access-control-allow-origin')).toBe('*');

    const healthy = track(
      await startMockServer({ spec, port: 0, errorRate: 0, random: () => 0.99 }),
    );
    const ok = await fetch(`${healthy.url}/health`);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { email: string }).email).toMatch(EMAIL);
  });

  it('waits for --delay before responding', async () => {
    const spec: MockableSpec = {
      paths: {
        '/health': { get: { responses: { '200': { description: 'OK' } } } },
      },
    };
    const server = track(await startMockServer({ spec, port: 0, delay: 80 }));
    const started = Date.now();
    const res = await fetch(`${server.url}/health`);
    expect(Date.now() - started).toBeGreaterThanOrEqual(70);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it('scans a directory when no OpenAPI file is given', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = track(
      await runMock(undefined, { port: 0, delay: 0, errorRate: 0, cwd: docsApi }),
    );

    expect(err.mock.calls.map((call) => call.join(' ')).join('\n')).toContain('DYNAMIC_PATH');

    const created = await fetch(`${server.url}/users`, { method: 'POST' });
    const body = (await created.json()) as Record<string, unknown>;
    expect(created.status).toBe(201);
    expect(Object.keys(body).sort()).toEqual(['age', 'email', 'name', 'role']);
    expect(body.email).toMatch(EMAIL);
    expect(body.name).toMatch(/\s/);
    expect(body.role).toEqual(expect.any(String));
    expect(String(body.role)).not.toMatch(/\s|@/);
    expect(body.age).toEqual(expect.any(String));
    expect(String(body.age)).not.toMatch(/\s|@/);

    const health = await fetch(`${server.url}/health`);
    const healthBody = (await health.json()) as { ok: boolean };
    expect(health.status).toBe(200);
    expect(Object.keys(healthBody)).toEqual(['ok']);
    expect(healthBody.ok).toEqual(expect.any(Boolean));

    const updated = await fetch(`${server.url}/users/abc`, { method: 'PUT' });
    const putBody = (await updated.json()) as Record<string, unknown>;
    expect(Object.keys(putBody).sort()).toEqual(['displayName', 'id']);
    expect(putBody.id).toMatch(UUID);
    expect(putBody.displayName).toEqual(expect.any(String));

    const catalogRes = await fetch(`${server.url}/catalog`);
    expect(catalogRes.status).toBe(200);
    const catalog = (await catalogRes.json()) as {
      title: string;
      price: number;
      discount: number;
      inStock: boolean;
      tags: string[];
      seller: { name: string; rating: number };
      variants: Array<{ sku: string; qty: number }>;
      label: string;
      extra: string;
      mixed: unknown[];
      related: unknown[];
    };
    expect(Object.keys(catalog).sort()).toEqual([
      'discount',
      'extra',
      'inStock',
      'label',
      'mixed',
      'price',
      'related',
      'seller',
      'tags',
      'title',
      'variants',
    ]);
    expect(catalog.title).toEqual(expect.any(String));
    expect(catalog.price).toEqual(expect.any(Number));
    expect(catalog.price).toBeGreaterThan(0);
    expect(catalog.discount).toEqual(expect.any(Number));
    expect(catalog.inStock).toEqual(expect.any(Boolean));
    expect(catalog.tags).toHaveLength(2);
    expect(catalog.tags.every((tag) => typeof tag === 'string')).toBe(true);
    expect(catalog.seller.name).toMatch(/\s/);
    expect(catalog.seller.rating).toEqual(expect.any(Number));
    expect(catalog.variants).toHaveLength(2);
    expect(Object.keys(catalog.variants[0]!).sort()).toEqual(['qty', 'sku']);
    expect(catalog.variants[0]!.sku).toEqual(expect.any(String));
    expect(catalog.variants[0]!.qty).toEqual(expect.any(Number));
    expect(catalog.label).toEqual(expect.any(String));
    expect(catalog.extra).toEqual(expect.any(String));
    expect(catalog.mixed).toHaveLength(2);
    expect(catalog.related).toHaveLength(2);

    expect(await (await fetch(`${server.url}/posts/p/comments/c`)).json()).toEqual({});
    expect((await fetch(`${server.url}/webhook`)).status).toBe(404);
  });

  it('reads an OpenAPI file and a YAML file', async () => {
    const loaded = loadMockTarget(mockApi);
    expect(loaded.unresolved).toEqual([]);
    expect(loaded.spec.paths?.['/products/{id}']?.get).toBeTruthy();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lightapi-mock-'));
    const yamlFile = path.join(dir, 'openapi.yaml');
    fs.writeFileSync(
      yamlFile,
      [
        'openapi: 3.0.3',
        'info:',
        '  title: yaml-mock',
        '  version: 0.0.1',
        'paths:',
        '  /ping:',
        '    get:',
        '      responses:',
        "        '200':",
        '          description: OK',
        '          content:',
        '            application/json:',
        '              schema:',
        '                type: object',
        '                properties:',
        '                  email:',
        '                    type: string',
      ].join('\n'),
      'utf8',
    );
    try {
      const fromYaml = loadMockTarget(yamlFile);
      const server = track(await startMockServer({ spec: fromYaml.spec, port: 0 }));
      const body = (await (await fetch(`${server.url}/ping`)).json()) as { email: string };
      expect(body.email).toMatch(EMAIL);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a missing spec file', () => {
    expect(() => loadMockTarget(path.join(os.tmpdir(), 'missing-openapi.json'))).toThrow(
      /not found/,
    );
  });
});

describe('lightapi mock flags', () => {
  it('registers port, delay, and error-rate', () => {
    const command = buildProgram().commands.find((entry) => entry.name() === 'mock');
    expect(command?.description()).toMatch(/fake JSON/);
    expect(command?.options.map((option) => option.long)).toEqual(
      expect.arrayContaining(['--port', '--delay', '--error-rate']),
    );
    expect(command?.opts()).toMatchObject({ port: 4000, delay: 0, errorRate: 0 });
  });

  it('rejects an error rate outside 0..1, a negative delay, and a bad port', () => {
    expect(() => parseErrorRate('2')).toThrow(/between 0 and 1/);
    expect(parseErrorRate('0')).toBe(0);
    expect(parseErrorRate('1')).toBe(1);
    expect(() => parseDelay('-5')).toThrow(/non-negative/);
    expect(parseDelay('250')).toBe(250);
    expect(() => parsePort('nope')).toThrow(/65535/);
    expect(() => parsePort('70000')).toThrow(/65535/);
    expect(parsePort('4000')).toBe(4000);
  });
});
