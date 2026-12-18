export interface RouteInfo {
  /** Upper-case HTTP verb, or `USE` for a mount that could not be followed. */
  method: string;
  /** Fully combined path (e.g. /api/users/:id), or `unresolved`. */
  path: string;
  /** File of the route definition, relative to the scanned directory (posix separators). */
  file: string;
  /** 1-based line of the route definition. */
  line: number;
  /** Middleware that runs before the handler, in execution order. */
  middleware: string[];
  /** False when anything about the route could not be determined statically. */
  resolved: boolean;
  /** Why the route is unresolved. Only present when `resolved` is false. */
  reason?: string;
}

export interface RouteScanResult {
  routes: RouteInfo[];
  /** Middleware registered globally at the app level that applies to all resolved routes. */
  globalMiddleware: string[];
}

export const UNRESOLVED = 'unresolved';

/** Middleware names matching this are treated as authentication. */
export const AUTH_PATTERN = /auth|jwt|protect|verify/i;

export function isProtected(route: Pick<RouteInfo, 'middleware'>): boolean {
  return route.middleware.some((name) => AUTH_PATTERN.test(name));
}
