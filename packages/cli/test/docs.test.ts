import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import type { OpenApiDocument } from '@lightapi/core';
import { buildProgram } from '../src/index.js';

const fixtures = fileURLToPath(new URL('../../../fixtures/', import.meta.url));
const docsApi = path.join(fixtures, 'docs-api');
const fastifyBasic = path.join(fixtures, 'fastify-basic');

async function run(...args: string[]): Promise<{ stdout: string; stderr: string }> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await buildProgram().parseAsync(['node', 'lightapi', ...args]);
    return {
      stdout: log.mock.calls.map((c) => c.join(' ')).join('\n'),
      stderr: err.mock.calls.map((c) => c.join(' ')).join('\n'),
    };
  } finally {
    vi.restoreAllMocks();
  }
}

afterEach(() => vi.restoreAllMocks());

describe('lightapi docs', () => {
  it('outputs valid OpenAPI 3.0 JSON and reports unresolved routes to stderr', async () => {
    const { stdout, stderr } = await run('docs', docsApi);
    const parsed = JSON.parse(stdout) as OpenApiDocument;
    const validated = await SwaggerParser.validate(structuredClone(parsed) as never);

    expect(parsed.openapi).toBe('3.0.3');
    expect(validated.info.title).toBe('docs-sample-api');
    expect(parsed.paths['/users/{id}']?.get?.parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
    ]);
    expect(parsed.paths['/users']?.post?.requestBody?.content['application/json'].schema).toEqual({
      type: 'object',
      properties: { email: {}, name: {}, role: {}, age: {} },
    });
    expect(parsed.paths['/users/{id}']?.delete?.security).toEqual([{ bearerAuth: [] }]);
    expect(parsed.components?.securitySchemes.bearerAuth).toEqual({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });

    expect(stderr).toContain('Unresolved routes omitted from OpenAPI spec');
    expect(stderr).toContain('DYNAMIC_PATH');
  });

  it('--yaml outputs valid OpenAPI 3.0 YAML validated by swagger-parser', async () => {
    const { stdout } = await run('docs', docsApi, '--yaml');
    expect(stdout).toContain('openapi: 3.0.3');
    expect(stdout).toContain('/users/{id}:');
    expect(stdout).toContain('bearerAuth:');

    const parsed = YAML.parse(stdout) as OpenApiDocument;
    const validated = await SwaggerParser.validate(structuredClone(parsed) as never);
    expect(validated.info.title).toBe('docs-sample-api');
  });

  it('--out writes YAML spec to disk and supports Fastify apps', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lightapi-docs-'));
    const outFile = path.join(dir, 'openapi.yaml');
    try {
      await run('docs', fastifyBasic, '--yaml', '--out', outFile);
      const raw = fs.readFileSync(outFile, 'utf8');
      const parsed = YAML.parse(raw) as OpenApiDocument;
      await SwaggerParser.validate(structuredClone(parsed) as never);
      expect(parsed.paths['/users/{id}']?.get?.security).toEqual([{ bearerAuth: [] }]);
      expect(parsed.paths['/admin/stats']?.get?.security).toEqual([{ bearerAuth: [] }]);
      expect(parsed.paths['/health']?.get?.security).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
