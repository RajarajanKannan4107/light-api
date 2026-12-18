import path from 'node:path';
import { fileURLToPath } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';
import { describe, expect, it } from 'vitest';
import { generateOpenApi } from '../src/index.js';

const fixtures = fileURLToPath(new URL('../../../fixtures/', import.meta.url));
const fixture = (name: string) => path.join(fixtures, name);

describe('generateOpenApi: docs-api', () => {
  const { spec, unresolved } = generateOpenApi(fixture('docs-api'));

  it('produces a valid OpenAPI 3.0 specification according to swagger-parser', async () => {
    const validated = await SwaggerParser.validate(structuredClone(spec) as never);
    expect(validated.info.title).toBe('docs-sample-api');
    expect(validated.info.version).toBe('1.2.3');
  });

  it('converts :param segments to {param} path parameters', () => {
    expect(Object.keys(spec.paths)).toEqual([
      '/health',
      '/users',
      '/users/{id}',
      '/posts/{postId}/comments/{commentId}',
      '/catalog',
    ]);

    expect(spec.paths['/users/{id}']!.get!.parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
    ]);

    expect(spec.paths['/posts/{postId}/comments/{commentId}']!.get!.parameters).toEqual([
      { name: 'postId', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'commentId', in: 'path', required: true, schema: { type: 'string' } },
    ]);
  });

  it('extracts request body fields from req.body.x and destructuring without inventing unknown types', () => {
    const postUsersBody =
      spec.paths['/users']!.post!.requestBody!.content['application/json'].schema;
    expect(postUsersBody.type).toBe('object');
    expect(postUsersBody.properties).toEqual({
      email: {},
      name: {},
      role: {},
      age: {},
    });

    const putUserBody =
      spec.paths['/users/{id}']!.put!.requestBody!.content['application/json'].schema;
    expect(putUserBody.properties).toEqual({
      displayName: {},
    });
  });

  it('infers JSON response schemas from res.json, res.send, and res.status(n).json literals', async () => {
    await SwaggerParser.validate(structuredClone(spec) as never);

    expect(spec.paths['/health']!.get!.responses).toEqual({
      '200': {
        description: 'OK',
        content: {
          'application/json': {
            schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          },
        },
      },
    });

    expect(spec.paths['/users']!.post!.responses).toEqual({
      '201': {
        description: 'OK',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: { email: {}, name: {}, role: {}, age: {} },
            },
          },
        },
      },
    });

    expect(
      spec.paths['/users/{id}']!.get!.responses['200']!.content!['application/json'].schema,
    ).toEqual({
      type: 'object',
      properties: { id: {} },
    });
    expect(
      spec.paths['/users/{id}']!.put!.responses['200']!.content!['application/json'].schema,
    ).toEqual({
      type: 'object',
      properties: { id: {}, displayName: {} },
    });
    expect(spec.paths['/users/{id}']!.delete!.responses).toEqual({
      '200': { description: 'OK' },
    });
    expect(spec.paths['/posts/{postId}/comments/{commentId}']!.get!.responses).toEqual({
      '200': { description: 'OK' },
    });

    expect(
      spec.paths['/catalog']!.get!.responses['200']!.content!['application/json'].schema,
    ).toEqual({
      type: 'object',
      properties: {
        title: { type: 'string' },
        price: { type: 'number' },
        discount: { type: 'number' },
        inStock: { type: 'boolean' },
        tags: { type: 'array', items: { type: 'string' } },
        seller: {
          type: 'object',
          properties: { name: { type: 'string' }, rating: { type: 'number' } },
        },
        variants: {
          type: 'array',
          items: {
            type: 'object',
            properties: { sku: { type: 'string' }, qty: { type: 'number' } },
          },
        },
        label: { type: 'string' },
        extra: {},
        mixed: { type: 'array' },
        related: { type: 'array' },
      },
    });
  });

  it('adds bearerAuth security on protected routes only', () => {
    expect(spec.components?.securitySchemes.bearerAuth).toEqual({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });

    expect(spec.paths['/health']!.get!.security).toBeUndefined();
    expect(spec.paths['/users']!.post!.security).toBeUndefined();
    expect(spec.paths['/users/{id}']!.get!.security).toEqual([{ bearerAuth: [] }]);
    expect(spec.paths['/users/{id}']!.put!.security).toEqual([{ bearerAuth: [] }]);
    expect(spec.paths['/users/{id}']!.delete!.security).toEqual([{ bearerAuth: [] }]);
  });

  it('reports unresolved and non-OpenAPI routes instead of guessing', () => {
    expect(unresolved).toHaveLength(2);
    expect(unresolved.map((u) => `${u.method} ${u.path}`)).toEqual([
      'ALL /webhook',
      'GET unresolved',
    ]);
    expect(unresolved[0]!.reason).toContain('ALL');
    expect(unresolved[1]!.reason).toContain('DYNAMIC_PATH');
  });
});

describe('generateOpenApi: existing fixtures', () => {
  it.each(['express-basic', 'express-nested', 'fastify-basic'])(
    'generates valid OpenAPI 3.0 for %s',
    async (name) => {
      const { spec, unresolved } = generateOpenApi(fixture(name));
      const validated = await SwaggerParser.validate(structuredClone(spec) as never);
      expect(validated.paths).toBeDefined();
      expect(unresolved.length).toBeGreaterThan(0);
    },
  );

  it('extracts typed req.body.x schemas when TypeScript types are explicitly known', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lightapi-docs-typed-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'app.ts'),
        `
import Fastify from 'fastify';
const app = Fastify();

interface CreateItem {
  title: string;
  price: number;
  inStock: boolean;
}

app.post('/items', async (req, reply) => {
  const body = req.body as CreateItem;
  return reply.code(201).send({ title: body.title, price: body.price, inStock: body.inStock });
});
`,
      );
      const { spec } = generateOpenApi(dir);
      await SwaggerParser.validate(structuredClone(spec) as never);
      expect(spec.paths['/items']!.post!.requestBody!.content['application/json'].schema).toEqual({
        type: 'object',
        properties: {
          title: { type: 'string' },
          price: { type: 'number' },
          inStock: { type: 'boolean' },
        },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
