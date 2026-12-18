import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { generateOpenApi } from '@lightapi/core';
import type { UnresolvedRouteDoc } from '@lightapi/core';
import { isRecord } from './spec.js';
import type { MockableSpec } from './spec.js';

export interface LoadedMock {
  spec: MockableSpec;
  /** File path that was parsed, or the directory that was scanned. */
  source: string;
  unresolved: UnresolvedRouteDoc[];
}

/**
 * Loads an OpenAPI document for the mock server.
 * A missing path scans `cwd`. A directory is scanned. A file is parsed as JSON
 * or YAML (`.yaml` / `.yml`).
 */
export function loadMockTarget(input?: string, cwd = process.cwd()): LoadedMock {
  if (input === undefined) return scanDirectory(cwd);

  const file = path.resolve(cwd, input);
  if (!fs.existsSync(file)) {
    throw new Error(`OpenAPI file not found: ${file}`);
  }
  const stat = fs.statSync(file);
  if (stat.isDirectory()) return scanDirectory(file);
  return { spec: parseSpecFile(file), source: file, unresolved: [] };
}

function scanDirectory(dir: string): LoadedMock {
  const { spec, unresolved } = generateOpenApi(dir);
  return { spec, source: dir, unresolved };
}

function parseSpecFile(file: string): MockableSpec {
  const raw = fs.readFileSync(file, 'utf8');
  const ext = path.extname(file).toLowerCase();
  let parsed: unknown;
  try {
    parsed = ext === '.yaml' || ext === '.yml' ? YAML.parse(raw) : JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not parse OpenAPI file ${file}: ${detail}`, { cause: err });
  }
  if (!isRecord(parsed) || !isRecord(parsed.paths)) {
    throw new Error(`OpenAPI file ${file} has no paths object`);
  }
  return parsed as MockableSpec;
}
