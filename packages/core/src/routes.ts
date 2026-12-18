import fs from 'node:fs';
import path from 'node:path';
import type { CallExpression } from 'ts-morph';
import { scanExpress } from './adapters/express.js';
import type { ScannedRouteEntry } from './adapters/express.js';
import { scanFastify } from './adapters/fastify.js';
import { commonPrefix, createProject } from './scan-utils.js';
import type { RouteInfo, RouteScanResult } from './types.js';

/**
 * Statically scans Express and Fastify code and returns every route with its fully combined path.
 * Anything that cannot be determined is returned with `resolved: false` and a `reason`.
 */
export function scanRoutes(dir = '.'): RouteInfo[] {
  return scanRoutesDetailed(dir).routes;
}

/**
 * Same as `scanRoutes`, plus the list of global middleware/hooks registered at the app level
 * that apply as a leading prefix to all resolved routes.
 */
export function scanRoutesDetailed(dir = '.'): RouteScanResult {
  const { entries, globalMiddleware } = scanRouteEntries(dir);
  return {
    routes: entries.map((e) => e.info),
    globalMiddleware,
  };
}

export function scanRouteEntries(dir = '.'): {
  root: string;
  entries: ScannedRouteEntry[];
  globalMiddleware: string[];
} {
  const root = path.resolve(dir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Not a directory: ${dir}`);
  }
  const project = createProject(root);
  const claimedCalls = new Set<CallExpression>();
  const fastify = scanFastify(project, root, claimedCalls);
  const express = scanExpress(project, root, claimedCalls);

  const entries = [...express.entries, ...fastify.entries];
  let globalMiddleware: string[] = [];
  if (express.entries.length > 0 && fastify.entries.length > 0) {
    globalMiddleware = commonPrefix([express.globalMiddleware, fastify.globalMiddleware]);
  } else if (express.entries.length > 0) {
    globalMiddleware = express.globalMiddleware;
  } else if (fastify.entries.length > 0) {
    globalMiddleware = fastify.globalMiddleware;
  }

  return { root, entries, globalMiddleware };
}
