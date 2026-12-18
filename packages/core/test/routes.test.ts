import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isProtected, scanRoutes, scanRoutesDetailed } from '../src/index.js';
import type { RouteInfo } from '../src/index.js';

const fixtures = fileURLToPath(new URL('../../../fixtures/', import.meta.url));
const fixture = (name: string) => path.join(fixtures, name);

/** 1-based line of the first line containing `snippet`. */
function lineOf(dir: string, file: string, snippet: string): number {
  const lines = fs.readFileSync(path.join(fixture(dir), file), 'utf8').split('\n');
  const idx = lines.findIndex((l) => l.includes(snippet));
  if (idx < 0) throw new Error(`"${snippet}" not found in ${file}`);
  return idx + 1;
}

const summary = (routes: RouteInfo[]) =>
  routes.map((r) => `${r.method} ${r.path} [${r.middleware.join(', ')}] ${r.resolved}`);

describe('scanRoutes: express-basic', () => {
  const routes = scanRoutes(fixture('express-basic'));

  it('finds every route in source order, including .route() chains', () => {
    expect(summary(routes)).toEqual([
      'GET /health [express.json()] true',
      'GET /users [express.json()] true',
      'POST /users [express.json(), validateBody] true',
      'GET /users/:id [express.json(), authenticate] true',
      'DELETE /users/:id [express.json(), authenticate, requireAdmin] true',
      'GET /orders [express.json()] true',
      'POST /orders [express.json(), authenticate] true',
      'GET unresolved [express.json()] false',
    ]);
  });

  it('does not treat app.get("setting") as a route', () => {
    expect(routes.some((r) => r.path.includes('env'))).toBe(false);
  });

  it('records file and line of each definition', () => {
    const health = routes.find((r) => r.path === '/health')!;
    expect(health.file).toBe('app.ts');
    expect(health.line).toBe(lineOf('express-basic', 'app.ts', "app.get('/health'"));
    const post = routes.find((r) => r.method === 'POST' && r.path === '/orders')!;
    expect(post.line).toBe(lineOf('express-basic', 'app.ts', '.post(authenticate'));
  });

  it('reports a non-static path as unresolved with a reason', () => {
    const r = routes.find((x) => !x.resolved)!;
    expect(r.path).toBe('unresolved');
    expect(r.reason).toContain('METRICS_PATH');
  });

  it('only flags routes without auth-like middleware', () => {
    const unprotected = routes.filter((r) => !isProtected(r)).map((r) => `${r.method} ${r.path}`);
    expect(unprotected).toEqual([
      'GET /health',
      'GET /users',
      'POST /users',
      'GET /orders',
      'GET unresolved',
    ]);
  });
});

describe('scanRoutes: express-nested', () => {
  const routes = scanRoutes(fixture('express-nested'));

  it('follows imported routers and combines mount paths', () => {
    expect(summary(routes)).toEqual([
      'GET /api/status [express.json()] true',
      'GET /api/users [express.json()] true',
      'GET /api/users/:id [express.json()] true',
      'POST /api/users [express.json(), authenticate] true',
      'DELETE /api/users/:id [express.json(), protect] true',
      'GET /api/posts [express.json()] true',
      'GET /api/posts/:slug [express.json()] true',
      'PUT /api/posts/:slug [express.json(), jwtGuard] true',
      'GET /admin/stats [express.json(), verifyToken] true',
      'POST /admin/purge [express.json(), verifyToken] true',
      'USE /legacy [express.json()] false',
      'GET /ghost [] false',
      'GET /extra [] false',
    ]);
  });

  it('reports locations relative to the scanned directory', () => {
    const del = routes.find((r) => r.method === 'DELETE')!;
    expect(del.file).toBe('routes/users.ts');
    expect(del.line).toBe(lineOf('express-nested', 'routes/users.ts', 'router.delete'));
  });

  it('applies router.use() middleware only to routes registered after it', () => {
    const users = routes.filter((r) => r.path.startsWith('/api/users'));
    const withProtect = users.filter((r) => r.middleware.includes('protect'));
    expect(withProtect.map((r) => `${r.method} ${r.path}`)).toEqual(['DELETE /api/users/:id']);
  });

  it('applies middleware on a mount to every route below it', () => {
    const admin = routes.filter((r) => r.path.startsWith('/admin'));
    expect(admin).toHaveLength(2);
    expect(admin.every((r) => isProtected(r))).toBe(true);
  });

  it('does not guess when an imported router cannot be resolved', () => {
    const legacy = routes.find((r) => r.path === '/legacy')!;
    expect(legacy.method).toBe('USE');
    expect(legacy.resolved).toBe(false);
    expect(legacy.reason).toContain('./routes/legacy');
  });

  it('reports routers that are never mounted as unresolved', () => {
    const ghost = routes.find((r) => r.path === '/ghost')!;
    expect(ghost.resolved).toBe(false);
    expect(ghost.reason).toContain('never mounted');
  });

  it('reports routes on untracked receivers as unresolved', () => {
    const extra = routes.find((r) => r.path === '/extra')!;
    expect(extra.resolved).toBe(false);
    expect(extra.file).toBe('setup.ts');
    expect(extra.reason).toContain('"app"');
  });
});

describe('scanRoutes: errors', () => {
  it('throws for a directory that does not exist', () => {
    expect(() => scanRoutes(fixture('does-not-exist'))).toThrow(/Not a directory/);
  });

  it('returns an empty list for a directory with no Express code', () => {
    expect(scanRoutes(path.join(fixtures, 'express-basic', 'middleware'))).toEqual([]);
  });
});

describe('scanRoutesDetailed', () => {
  it('reports global app.use() middleware separately from route-specific middleware', () => {
    const basicResult = scanRoutesDetailed(fixture('express-basic'));
    expect(basicResult.globalMiddleware).toEqual(['express.json()']);
    expect(basicResult.routes).toEqual(scanRoutes(fixture('express-basic')));

    const nestedResult = scanRoutesDetailed(fixture('express-nested'));
    expect(nestedResult.globalMiddleware).toEqual(['express.json()']);
    expect(nestedResult.routes).toEqual(scanRoutes(fixture('express-nested')));

    const fastifyResult = scanRoutesDetailed(fixture('fastify-basic'));
    expect(fastifyResult.globalMiddleware).toEqual(['requestLogger']);
    expect(fastifyResult.routes).toEqual(scanRoutes(fixture('fastify-basic')));
  });
});

describe('scanRoutes: fastify-basic', () => {
  const routes = scanRoutes(fixture('fastify-basic'));

  it('scans shorthand routes, full route() objects, registered plugins, and hooks', () => {
    expect(summary(routes)).toEqual([
      'GET /health [requestLogger] true',
      'GET /users [requestLogger] true',
      'POST /users [requestLogger, validateBody] true',
      'GET /users/:id [requestLogger, authenticate] true',
      'DELETE /users/:id [requestLogger, authenticate, requireAdmin] true',
      'GET /orders [requestLogger] true',
      'POST /orders [requestLogger, authenticate] true',
      'GET /admin/stats [requestLogger, verifyToken] true',
      'GET unresolved [requestLogger] false',
    ]);
  });

  it('records file and line of each definition, including imported plugins', () => {
    const health = routes.find((r) => r.path === '/health')!;
    expect(health.file).toBe('app.ts');
    expect(health.line).toBe(lineOf('fastify-basic', 'app.ts', "app.get('/health'"));

    const del = routes.find((r) => r.method === 'DELETE' && r.path === '/users/:id')!;
    expect(del.file).toBe('routes/users.ts');
    expect(del.line).toBe(lineOf('fastify-basic', 'routes/users.ts', "fastify.delete('/:id'"));
  });

  it('reports non-static Fastify paths as unresolved with a reason', () => {
    const r = routes.find((x) => !x.resolved)!;
    expect(r.path).toBe('unresolved');
    expect(r.reason).toContain('METRICS_PATH');
  });

  it('flags Fastify routes without auth-like hooks or preHandlers as unprotected', () => {
    const unprotected = routes.filter((r) => !isProtected(r)).map((r) => `${r.method} ${r.path}`);
    expect(unprotected).toEqual([
      'GET /health',
      'GET /users',
      'POST /users',
      'GET /orders',
      'GET unresolved',
    ]);
  });
});

describe('scanRoutes: fastify edge cases', () => {
  it('handles array methods, fp() wrappers, unresolved plugins, and orphan plugins', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lightapi-fastify-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'app.ts'),
        `
import Fastify from 'fastify';
import fp from 'fastify-plugin';
import missingPlugin from './routes/missing';

const app = Fastify();
const wrapped = fp(async (instance) => {
  instance.get('/wrapped', async () => 'ok');
});

app.register(wrapped, { prefix: '/v1' });
app.register(missingPlugin, { prefix: '/legacy' });
app.route({
  method: ['GET', 'HEAD'],
  url: '/ping',
  handler: async () => 'pong',
});
`,
      );
      fs.writeFileSync(
        path.join(dir, 'orphan.ts'),
        `
import type { FastifyInstance } from 'fastify';
export async function orphanPlugin(fastify: FastifyInstance) {
  fastify.get('/ghost', async () => 'boo');
}
`,
      );
      const routes = scanRoutes(dir);
      expect(summary(routes)).toEqual([
        'GET /v1/wrapped [] true',
        'USE /legacy [] false',
        'GET /ping [] true',
        'HEAD /ping [] true',
        'GET /ghost [] false',
      ]);
      expect(routes.find((r) => r.path === '/legacy')!.reason).toContain('./routes/missing');
      expect(routes.find((r) => r.path === '/ghost')!.reason).toContain('never registered');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
