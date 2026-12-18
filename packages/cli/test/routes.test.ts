import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pc from 'picocolors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scanRoutes } from '@lightapi/core';
import type { RouteInfo } from '@lightapi/core';
import { buildProgram } from '../src/index.js';
import { renderRoutesHtml, renderRoutesTable } from '../src/render/routes.js';

const fixtures = fileURLToPath(new URL('../../../fixtures/', import.meta.url));
const basic = path.join(fixtures, 'express-basic');
const nested = path.join(fixtures, 'express-nested');
const fastifyBasic = path.join(fixtures, 'fastify-basic');

async function run(...args: string[]): Promise<string> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await buildProgram().parseAsync(['node', 'lightapi', ...args]);
    return log.mock.calls.map((c) => c.join(' ')).join('\n');
  } finally {
    vi.restoreAllMocks();
  }
}

afterEach(() => vi.restoreAllMocks());

describe('lightapi routes', () => {
  it('--json prints the scanner output unchanged', async () => {
    const out = await run('routes', basic, '--json');
    const parsed = JSON.parse(out) as RouteInfo[];
    expect(parsed).toEqual(scanRoutes(basic));
    expect(parsed[0]).toMatchObject({ method: 'GET', path: '/health', file: 'app.ts' });
  });

  it('prints a table that marks unprotected routes and hoists global middleware', async () => {
    const out = await run('routes', basic);
    expect(out).toContain('Global middleware: express.json()');
    expect(out).toContain('METHOD');
    expect(out).toContain('/users/:id');
    const health = out.split('\n').find((l) => l.includes('/health'))!;
    expect(health).toContain('UNPROTECTED');
    expect(health).not.toContain('express.json()');
    const postUsers = out.split('\n').find((l) => l.includes('POST') && l.includes('/users'))!;
    expect(postUsers).toContain('validateBody');
    expect(postUsers).not.toContain('express.json()');
    const byId = out.split('\n').find((l) => l.includes('GET') && l.includes('/users/:id'))!;
    expect(byId).toContain('protected');
    expect(byId).toContain('authenticate');
    expect(byId).not.toContain('UNPROTECTED');
    expect(byId).not.toContain('express.json()');
  });

  it('--verbose shows all middleware including global on every row', async () => {
    const out = await run('routes', basic, '--verbose');
    expect(out).not.toContain('Global middleware:');
    const health = out.split('\n').find((l) => l.includes('/health'))!;
    expect(health).toContain('express.json()');
    const postUsers = out.split('\n').find((l) => l.includes('POST') && l.includes('/users'))!;
    expect(postUsers).toContain('express.json(), validateBody');
  });

  it('--html writes a report to --out', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lightapi-'));
    const file = path.join(dir, 'routes.html');
    await run('routes', nested, '--html', '--out', file);
    const html = fs.readFileSync(file, 'utf8');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('/api/users/:id');
    expect(html).toContain('UNPROTECTED');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('scans Fastify fixtures and hoists global hooks', async () => {
    const out = await run('routes', fastifyBasic);
    expect(out).toContain('Global middleware: requestLogger');
    expect(out).toContain('/users/:id');
    expect(out).toContain('/admin/stats');
    const stats = out.split('\n').find((l) => l.includes('/admin/stats'))!;
    expect(stats).toContain('protected');
    expect(stats).toContain('verifyToken');
    expect(stats).not.toContain('requestLogger');
  });
});

describe('table rendering', () => {
  const colors = pc.createColors(true);

  it('paints UNPROTECTED red', () => {
    const out = renderRoutesTable(scanRoutes(basic), colors);
    const ESC = String.fromCharCode(27);
    expect(out).toContain(`${ESC}[1m${ESC}[31mUNPROTECTED`);
  });

  it('summarises counts and lists unresolved routes with reasons', () => {
    const out = renderRoutesTable(scanRoutes(nested), pc.createColors(false));
    expect(out).toContain('13 routes, 7 unprotected, 3 unresolved');
    expect(out).toContain('Unresolved:');
    expect(out).toContain('./routes/legacy');
  });

  it('does not flag unfollowed mounts (USE) as unprotected endpoints', () => {
    const out = renderRoutesTable(scanRoutes(nested), pc.createColors(false));
    const legacy = out.split('\n').find((l) => l.startsWith('USE'))!;
    expect(legacy).not.toContain('UNPROTECTED');
  });

  it('handles an empty result', () => {
    expect(renderRoutesTable([], pc.createColors(false))).toContain('No Express routes found');
  });

  it('still detects protection when global middleware contains auth', () => {
    const routes: RouteInfo[] = [
      {
        method: 'GET',
        path: '/a',
        file: 'a.ts',
        line: 1,
        middleware: ['authenticate', 'cache'],
        resolved: true,
      },
      {
        method: 'GET',
        path: '/b',
        file: 'a.ts',
        line: 2,
        middleware: ['authenticate'],
        resolved: true,
      },
    ];
    const compact = renderRoutesTable(routes, {
      colors: pc.createColors(false),
      globalMiddleware: ['authenticate'],
    });
    expect(compact).toContain('Global middleware: authenticate');
    const rowA = compact.split('\n').find((l) => l.includes('/a'))!;
    expect(rowA).toContain('protected');
    expect(rowA).toContain('cache');
    expect(rowA).not.toContain('authenticate');

    const verbose = renderRoutesTable(routes, {
      colors: pc.createColors(false),
      verbose: true,
      globalMiddleware: ['authenticate'],
    });
    expect(verbose).not.toContain('Global middleware:');
    expect(verbose.split('\n').find((l) => l.includes('/a'))!).toContain('authenticate, cache');
  });
});

describe('html rendering', () => {
  it('escapes untrusted text', () => {
    const route: RouteInfo = {
      method: 'GET',
      path: '/<script>alert(1)</script>',
      file: 'a.ts',
      line: 1,
      middleware: ['<b>x</b>'],
      resolved: true,
    };
    const html = renderRoutesHtml([route]);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});
