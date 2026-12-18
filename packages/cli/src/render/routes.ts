import pc from 'picocolors';
import { UNRESOLVED, isProtected } from '@lightapi/core';
import type { RouteInfo } from '@lightapi/core';

type Colors = ReturnType<typeof pc.createColors>;

interface Cell {
  text: string;
  paint?: (s: string) => string;
}

function methodPaint(method: string, c: Colors): (s: string) => string {
  switch (method) {
    case 'GET':
      return c.green;
    case 'POST':
      return c.yellow;
    case 'PUT':
    case 'PATCH':
      return c.blue;
    case 'DELETE':
      return c.red;
    default:
      return c.magenta;
  }
}

export type AuthStatus = 'protected' | 'unprotected' | 'n/a';

/** `USE` rows are unfollowed mounts, not endpoints, so protection does not apply to them. */
export function authStatus(route: RouteInfo): AuthStatus {
  if (route.method === 'USE') return 'n/a';
  return isProtected(route) ? 'protected' : 'unprotected';
}

export function summarize(routes: RouteInfo[]) {
  return {
    total: routes.length,
    unprotected: routes.filter((r) => authStatus(r) === 'unprotected').length,
    unresolved: routes.filter((r) => !r.resolved).length,
  };
}

export interface RenderTableOptions {
  colors?: Colors;
  verbose?: boolean;
  globalMiddleware?: string[];
}

export interface RenderHtmlOptions {
  title?: string;
  verbose?: boolean;
  globalMiddleware?: string[];
}

function isColors(value: unknown): value is Colors {
  return (
    typeof value === 'object' && value !== null && typeof (value as Colors).bold === 'function'
  );
}

function inferGlobalMiddleware(routes: RouteInfo[]): string[] {
  const resolved = routes.filter((r) => r.resolved);
  const sample =
    resolved.length >= 2 ? resolved : resolved.length === 0 && routes.length >= 2 ? routes : [];
  if (sample.length < 2) return [];
  const first = sample[0]!.middleware;
  let len = first.length;
  for (let i = 1; i < sample.length; i++) {
    const mw = sample[i]!.middleware;
    len = Math.min(len, mw.length);
    for (let j = 0; j < len; j++) {
      if (mw[j] !== first[j]) {
        len = j;
        break;
      }
    }
    if (len === 0) return [];
  }
  return first.slice(0, len);
}

function stripPrefix(mw: string[], prefix: string[]): string[] {
  if (prefix.length === 0 || mw.length < prefix.length) return mw;
  for (let i = 0; i < prefix.length; i++) {
    if (mw[i] !== prefix[i]) return mw;
  }
  return mw.slice(prefix.length);
}

export function renderRoutesTable(
  routes: RouteInfo[],
  colorsOrOpts: Colors | RenderTableOptions = pc,
  extraOpts: Omit<RenderTableOptions, 'colors'> = {},
): string {
  const opts: RenderTableOptions = isColors(colorsOrOpts)
    ? { colors: colorsOrOpts, ...extraOpts }
    : { ...colorsOrOpts, ...extraOpts };
  const c = opts.colors ?? pc;
  const verbose = opts.verbose ?? false;

  if (routes.length === 0) return c.yellow('No Express routes found.');

  const globalMw = verbose ? [] : (opts.globalMiddleware ?? inferGlobalMiddleware(routes));

  const header: Cell[] = ['METHOD', 'PATH', 'AUTH', 'MIDDLEWARE', 'LOCATION'].map((text) => ({
    text,
    paint: c.bold,
  }));
  const rows: Cell[][] = routes.map((r) => {
    const status = authStatus(r);
    const auth: Cell =
      status === 'unprotected'
        ? { text: 'UNPROTECTED', paint: (s) => c.bold(c.red(s)) }
        : status === 'protected'
          ? { text: 'protected', paint: c.green }
          : { text: '-', paint: c.dim };
    const mw = verbose ? r.middleware : stripPrefix(r.middleware, globalMw);
    return [
      { text: r.method, paint: methodPaint(r.method, c) },
      r.path === UNRESOLVED ? { text: UNRESOLVED, paint: c.yellow } : { text: r.path },
      auth,
      { text: mw.join(', ') || '-', paint: mw.length ? undefined : c.dim },
      { text: `${r.file}:${r.line}${r.resolved ? '' : ' (unresolved)'}`, paint: c.dim },
    ];
  });

  const widths = header.map((_, i) =>
    Math.max(header[i]!.text.length, ...rows.map((row) => row[i]!.text.length)),
  );
  const line = (cells: Cell[]) =>
    cells
      .map((cell, i) => {
        const padded = cell.text.padEnd(widths[i]!);
        return cell.paint ? cell.paint(padded) : padded;
      })
      .join('  ')
      .trimEnd();

  const out: string[] = [];
  if (globalMw.length > 0) {
    out.push(`${c.bold('Global middleware:')} ${globalMw.join(', ')}`, '');
  }
  out.push(line(header), c.dim(widths.map((w) => '-'.repeat(w)).join('  ')), ...rows.map(line));

  const s = summarize(routes);
  out.push('', `${s.total} routes, ${s.unprotected} unprotected, ${s.unresolved} unresolved`);

  const unresolved = routes.filter((r) => !r.resolved);
  if (unresolved.length > 0) {
    out.push('', c.yellow('Unresolved:'));
    for (const r of unresolved) {
      out.push(`  ${r.file}:${r.line}  ${r.method} ${r.path}  ${c.dim(r.reason ?? '')}`);
    }
  }
  return out.join('\n');
}

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderRoutesHtml(
  routes: RouteInfo[],
  titleOrOpts: string | RenderHtmlOptions = 'lightapi routes',
  extraOpts: Omit<RenderHtmlOptions, 'title'> = {},
): string {
  const opts: RenderHtmlOptions =
    typeof titleOrOpts === 'string'
      ? { title: titleOrOpts, ...extraOpts }
      : { ...titleOrOpts, ...extraOpts };
  const title = opts.title ?? 'lightapi routes';
  const verbose = opts.verbose ?? false;
  const globalMw = verbose ? [] : (opts.globalMiddleware ?? inferGlobalMiddleware(routes));
  const s = summarize(routes);
  const rows = routes
    .map((r) => {
      const status = authStatus(r);
      const authCell =
        status === 'unprotected'
          ? '<span class="badge bad">UNPROTECTED</span>'
          : status === 'protected'
            ? '<span class="badge ok">protected</span>'
            : '<span class="muted">-</span>';
      const rowMw = verbose ? r.middleware : stripPrefix(r.middleware, globalMw);
      const mw = rowMw.length
        ? rowMw.map((m) => `<code>${esc(m)}</code>`).join(' ')
        : '<span class="muted">-</span>';
      const reason = r.reason ? `<div class="reason">${esc(r.reason)}</div>` : '';
      return `<tr class="${r.resolved ? '' : 'unresolved'}">
  <td><span class="method m-${esc(r.method.toLowerCase())}">${esc(r.method)}</span></td>
  <td><code>${esc(r.path)}</code>${reason}</td>
  <td>${authCell}</td>
  <td>${mw}</td>
  <td class="muted">${esc(r.file)}:${r.line}</td>
</tr>`;
    })
    .join('\n');
  const globalBanner =
    globalMw.length > 0
      ? `<div class="global">Global middleware: ${globalMw.map((m) => `<code>${esc(m)}</code>`).join(' ')}</div>\n`
      : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root { --bg:#fff; --fg:#1a1a1a; --muted:#6b7280; --line:#e5e7eb; --ok:#15803d; --bad:#b91c1c; --warn:#a16207; color-scheme: light dark; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1115; --fg:#e5e7eb; --muted:#9ca3af; --line:#272b33; --ok:#4ade80; --bad:#f87171; --warn:#facc15; } }
  body { margin:0; padding:2rem; background:var(--bg); color:var(--fg); font:14px/1.5 system-ui, sans-serif; }
  h1 { margin:0 0 .25rem; font-size:1.4rem; }
  .summary { color:var(--muted); margin-bottom:1.25rem; }
  .global { margin-bottom:1rem; }
  .wrap { overflow-x:auto; }
  table { border-collapse:collapse; width:100%; }
  th, td { text-align:left; padding:.5rem .75rem; border-bottom:1px solid var(--line); vertical-align:top; }
  th { font-size:.75rem; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); }
  code { font-family:ui-monospace, monospace; }
  .muted { color:var(--muted); }
  .method { font-weight:700; font-family:ui-monospace, monospace; }
  .m-get { color:var(--ok); } .m-post { color:var(--warn); } .m-delete { color:var(--bad); }
  .badge { font-size:.72rem; font-weight:700; padding:.1rem .45rem; border-radius:999px; border:1px solid currentColor; }
  .badge.ok { color:var(--ok); } .badge.bad { color:var(--bad); }
  tr.unresolved td { background:color-mix(in srgb, var(--warn) 8%, transparent); }
  .reason { color:var(--warn); font-size:.8rem; }
</style>
</head>
<body>
<h1>${esc(title)}</h1>
<div class="summary">${s.total} routes &middot; ${s.unprotected} unprotected &middot; ${s.unresolved} unresolved</div>
${globalBanner}<div class="wrap">
<table>
<thead><tr><th>Method</th><th>Path</th><th>Auth</th><th>Middleware</th><th>Location</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
</div>
</body>
</html>
`;
}
