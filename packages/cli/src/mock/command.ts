import { InvalidArgumentError } from 'commander';
import { countOperations } from './spec.js';
import { loadMockTarget } from './load.js';
import { startMockServer } from './server.js';
import type { MockServerHandle } from './server.js';

export interface MockCliOptions {
  port: number;
  delay: number;
  errorRate: number;
}

export function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new InvalidArgumentError('must be an integer between 0 and 65535');
  }
  const port = Number(value);
  if (port > 65535) {
    throw new InvalidArgumentError('must be an integer between 0 and 65535');
  }
  return port;
}

export function parseDelay(value: string): number {
  const delay = Number(value);
  if (!Number.isFinite(delay) || delay < 0) {
    throw new InvalidArgumentError('must be a non-negative number of milliseconds');
  }
  return delay;
}

export function parseErrorRate(value: string): number {
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new InvalidArgumentError('must be a number between 0 and 1');
  }
  return rate;
}

export async function runMock(
  input: string | undefined,
  options: MockCliOptions & { cwd?: string },
): Promise<MockServerHandle> {
  const loaded = loadMockTarget(input, options.cwd);
  if (loaded.unresolved.length > 0) {
    console.error(`Unresolved routes omitted from OpenAPI spec (${loaded.unresolved.length}):`);
    for (const route of loaded.unresolved) {
      console.error(
        `  ${route.file}:${route.line}  ${route.method} ${route.path}  ${route.reason}`,
      );
    }
  }
  const handle = await startMockServer({
    spec: loaded.spec,
    port: options.port,
    delay: options.delay,
    errorRate: options.errorRate,
  });
  const count = countOperations(loaded.spec);
  console.log(`Mock server listening on ${handle.url} (${count} operations)`);
  return handle;
}
