import http from 'node:http';
import { fakeFromSchema } from './fake.js';
import { compileRoutes, matchRoute, normalizePathname, responsePlan } from './spec.js';
import type { MockableSpec } from './spec.js';

export interface MockServerOptions {
  spec: MockableSpec;
  port?: number;
  delay?: number;
  errorRate?: number;
  /** Source of randomness for `--error-rate`. Defaults to Math.random. */
  random?: () => number;
}

export interface MockServerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

const CORS_METHODS = 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS';

function corsHeaders(req: http.IncomingMessage): http.OutgoingHttpHeaders {
  const requested = req.headers['access-control-request-headers'];
  const allowHeaders =
    typeof requested === 'string' && requested.trim().length > 0
      ? requested
      : 'Content-Type, Authorization, Accept';
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': CORS_METHODS,
    'access-control-allow-headers': allowHeaders,
    'access-control-max-age': '600',
  };
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extra: http.OutgoingHttpHeaders,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...extra,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function startMockServer(options: MockServerOptions): Promise<MockServerHandle> {
  const port = options.port ?? 4000;
  const wait = options.delay ?? 0;
  const errorRate = options.errorRate ?? 0;
  const random = options.random ?? Math.random;

  if (!Number.isFinite(wait) || wait < 0) {
    return Promise.reject(new Error('--delay must be a non-negative number of milliseconds'));
  }
  if (!Number.isFinite(errorRate) || errorRate < 0 || errorRate > 1) {
    return Promise.reject(new Error('--error-rate must be a number between 0 and 1'));
  }

  const routes = compileRoutes(options.spec);

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : 'Mock error';
      if (!res.headersSent) {
        sendJson(res, 500, { error: message }, corsHeaders(req));
      } else {
        res.end();
      }
    });
  });

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    await delay(wait);
    const headers = corsHeaders(req);
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.writeHead(204, headers);
      res.end();
      return;
    }

    let pathname: string;
    try {
      pathname = normalizePathname(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
    } catch {
      sendJson(res, 400, { error: 'Bad request' }, headers);
      return;
    }

    const matched = matchRoute(routes, method.toLowerCase(), pathname);
    if (matched.kind === 'miss') {
      sendJson(res, 404, { error: 'Not found' }, headers);
      return;
    }
    if (matched.kind === 'method') {
      sendJson(
        res,
        405,
        { error: 'Method not allowed' },
        { ...headers, allow: matched.allow.join(', ') },
      );
      return;
    }

    if (random() < errorRate) {
      sendJson(res, 500, { error: 'Mock error' }, headers);
      return;
    }

    const plan = responsePlan(matched.route.operation, options.spec);
    const body = fakeFromSchema(plan.schema, options.spec);
    if (method === 'HEAD') {
      const payload = JSON.stringify(body);
      res.writeHead(plan.status, {
        ...headers,
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
      });
      res.end();
      return;
    }
    sendJson(res, plan.status, body, headers);
  }

  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to bind mock server'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        port: address.port,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}
