import fs from 'node:fs';
import path from 'node:path';
import { Node, Project, SyntaxKind, ts } from 'ts-morph';
import type { CallExpression, SourceFile } from 'ts-morph';
import { UNRESOLVED } from './types.js';
import type { RouteInfo, RouteScanResult } from './types.js';

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all']);
const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
const LOOSE_RECEIVER = /^(app|server|api|routes?|router|\w+Router|\w+Routes)$/;
const ALIAS_SPECIFIER = /^(@\/|~\/|~|#|src\/)/;

interface Location {
  file: string;
  line: number;
}
interface RouterNode {
  name: string;
  isApp: boolean;
  mounted: boolean;
  items: Item[];
  location: Location;
}
/** `undefined` path means "could not be evaluated statically". */
type PathValue = string | undefined;
interface RouteItem extends Location {
  kind: 'route';
  method: string;
  path: PathValue;
  pathReason?: string;
  mw: string[];
}
interface MountItem extends Location {
  kind: 'mount';
  path: PathValue;
  pathReason?: string;
  child: RouterNode;
  mw: string[];
}
interface UnresolvedMountItem extends Location {
  kind: 'unresolved-mount';
  path: PathValue;
  pathReason?: string;
  reason: string;
  mw: string[];
}
interface UseItem extends Location {
  kind: 'use';
  path: PathValue;
  pathReason?: string;
  mw: string[];
}
type Item = RouteItem | MountItem | UnresolvedMountItem | UseItem;

type RouterResolution =
  | { kind: 'router'; router: RouterNode }
  | { kind: 'unresolved'; reason: string }
  | { kind: 'none' };

/**
 * Statically scans Express code and returns every route with its fully combined path.
 * Anything that cannot be determined is returned with `resolved: false` and a `reason`.
 */
export function scanRoutes(dir = '.'): RouteInfo[] {
  return scanRoutesDetailed(dir).routes;
}

/**
 * Same as `scanRoutes`, plus the list of global middleware registered at the app level
 * that applies as a leading prefix to all resolved routes.
 */
export function scanRoutesDetailed(dir = '.'): RouteScanResult {
  const root = path.resolve(dir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Not a directory: ${dir}`);
  }
  return new Scanner(root).run();
}

class Scanner {
  private readonly project: Project;
  private readonly registry = new Map<Node, RouterNode>();
  private readonly loose: RouteInfo[] = [];

  constructor(private readonly root: string) {
    this.project = createProject(root);
  }

  run(): RouteScanResult {
    const files = this.project
      .getSourceFiles()
      .sort((a, b) => a.getFilePath().localeCompare(b.getFilePath()));
    for (const sf of files) this.registerRouters(sf);
    for (const sf of files) this.collectItems(sf);

    const out: RouteInfo[] = [];
    const visited = new Set<RouterNode>();
    const nodes = [...this.registry.values()];
    const apps = nodes.filter((n) => n.isApp);
    for (const app of apps) {
      this.walk(app, '', [], undefined, visited, new Set(), out);
    }
    const appRouteCount = out.length;
    const orphanReason = (n: RouterNode) =>
      `router "${n.name}" is never mounted in the scanned code, so its full path is unknown`;
    for (const node of nodes.filter((n) => !n.isApp && !n.mounted)) {
      this.walk(node, '', [], orphanReason(node), visited, new Set(), out);
    }
    // Anything still unvisited is only reachable through a mount cycle.
    for (const node of nodes) {
      if (!visited.has(node)) {
        this.walk(node, '', [], orphanReason(node), visited, new Set(), out);
      }
    }
    const routes = [...out, ...this.loose];
    const globalMiddleware = computeGlobalMiddleware(apps, out.slice(0, appRouteCount), routes);
    return { routes, globalMiddleware };
  }

  // ---------------------------------------------------------------- registry

  private registerRouters(sf: SourceFile): void {
    for (const decl of sf.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
      const init = decl.getInitializer();
      const kind = init ? factoryKind(init) : undefined;
      if (kind) this.register(decl, decl.getName(), kind === 'app');
    }
    for (const exp of sf.getDescendantsOfKind(SyntaxKind.ExportAssignment)) {
      const kind = factoryKind(exp.getExpression());
      if (kind) this.register(exp, 'default', kind === 'app');
    }
  }

  private register(node: Node, name: string, isApp: boolean): void {
    this.registry.set(node, {
      name,
      isApp,
      mounted: false,
      items: [],
      location: this.locate(node),
    });
  }

  // ---------------------------------------------------------------- resolution

  /** Follows identifiers (including imports) to the declarations they refer to. */
  private declarationsOf(id: Node): Node[] {
    if (!Node.isIdentifier(id)) return [];
    let sym = id.getSymbol();
    if (!sym) return [];
    if (sym.isAlias()) sym = sym.getAliasedSymbol() ?? sym;
    return sym.getDeclarations();
  }

  private resolveRouter(input: Node, depth = 0): RouterResolution {
    if (depth > 8) return { kind: 'none' };
    const node = unwrap(input);

    if (Node.isIdentifier(node)) {
      const decls = this.declarationsOf(node);
      for (const decl of decls) {
        const hit = this.registry.get(decl);
        if (hit) return { kind: 'router', router: hit };
        if (Node.isVariableDeclaration(decl)) {
          const init = decl.getInitializer();
          if (init) {
            const res = this.resolveRouter(init, depth + 1);
            if (res.kind !== 'none') return res;
          }
        }
        if (Node.isExportAssignment(decl)) {
          const res = this.resolveRouter(decl.getExpression(), depth + 1);
          if (res.kind !== 'none') return res;
        }
      }
      const spec = unresolvedImportSpecifier(node, decls);
      if (spec) return { kind: 'unresolved', reason: `import of "${spec}" could not be resolved` };
      return { kind: 'none' };
    }

    if (Node.isCallExpression(node)) {
      const callee = node.getExpression();
      if (Node.isIdentifier(callee) && callee.getText() === 'require') {
        return this.resolveRequire(node, depth);
      }
      if (callee.getKind() === SyntaxKind.ImportKeyword) {
        return { kind: 'unresolved', reason: 'dynamic import() cannot be followed statically' };
      }
      if (Node.isIdentifier(callee)) return this.resolveFactoryCall(callee, depth);
    }
    return { kind: 'none' };
  }

  /** `function createRouter() { const r = Router(); ...; return r; }` + `app.use('/x', createRouter())` */
  private resolveFactoryCall(callee: Node, depth: number): RouterResolution {
    for (const decl of this.declarationsOf(callee)) {
      let fn: Node | undefined;
      if (Node.isFunctionDeclaration(decl)) fn = decl;
      else if (Node.isVariableDeclaration(decl)) {
        const init = decl.getInitializer();
        if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) fn = init;
      }
      if (!fn) continue;
      const body = (fn as unknown as { getBody(): Node | undefined }).getBody();
      if (!body) continue;
      const returned: Node[] = Node.isBlock(body)
        ? body
            .getDescendantsOfKind(SyntaxKind.ReturnStatement)
            .filter((r) => r.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a)) === fn)
            .map((r) => r.getExpression())
            .filter((e): e is NonNullable<typeof e> => e !== undefined)
        : [body];
      for (const expr of returned) {
        const res = this.resolveRouter(expr, depth + 1);
        if (res.kind === 'router') return res;
      }
    }
    return { kind: 'none' };
  }

  private resolveRequire(call: CallExpression, depth: number): RouterResolution {
    const arg = call.getArguments()[0];
    if (!arg || !(Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg))) {
      return { kind: 'unresolved', reason: 'require() with a non-literal path' };
    }
    const spec = arg.getLiteralValue();
    if (!spec.startsWith('.')) return { kind: 'none' }; // a package, not project code
    const target = this.resolveFile(call.getSourceFile(), spec);
    if (!target) return { kind: 'unresolved', reason: `module "${spec}" could not be found` };

    const defined = [...this.registry.entries()].some(([n]) => n.getSourceFile() === target);
    if (!defined) return { kind: 'none' }; // not a router module (e.g. middleware)
    for (const bin of target.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
      if (
        bin.getOperatorToken().getKind() === SyntaxKind.EqualsToken &&
        bin.getLeft().getText() === 'module.exports'
      ) {
        const res = this.resolveRouter(bin.getRight(), depth + 1);
        if (res.kind === 'router') return res;
      }
    }
    return {
      kind: 'unresolved',
      reason: `could not determine which router "${spec}" exports`,
    };
  }

  private resolveFile(from: SourceFile, spec: string): SourceFile | undefined {
    const base = path.resolve(from.getDirectoryPath(), spec);
    const stripped = base.replace(/\.(m|c)?js$/, '');
    const candidates = [
      base,
      ...EXTENSIONS.map((e) => base + e),
      ...EXTENSIONS.map((e) => stripped + e),
      ...EXTENSIONS.map((e) => path.join(base, 'index' + e)),
    ];
    for (const c of candidates) {
      const sf = this.project.getSourceFile(c);
      if (sf) return sf;
    }
    return undefined;
  }

  // ---------------------------------------------------------------- paths

  /** Evaluates a path expression to one or more strings. `undefined` entries are unresolved. */
  private pathValues(node: Node): { values: PathValue[]; reason?: string } {
    const n = unwrap(node);
    if (Node.isArrayLiteralExpression(n)) {
      const values: PathValue[] = [];
      let reason: string | undefined;
      for (const el of n.getElements()) {
        const r = this.pathValues(el);
        values.push(...r.values);
        reason ??= r.reason;
      }
      return { values, reason };
    }
    if (Node.isRegularExpressionLiteral(n)) {
      return { values: [undefined], reason: 'regular-expression path cannot be expanded' };
    }
    const value = this.staticString(n);
    if (value !== undefined) return { values: [value] };
    return {
      values: [undefined],
      reason: `path expression \`${compact(n.getText())}\` could not be evaluated statically`,
    };
  }

  private staticString(input: Node): string | undefined {
    const node = unwrap(input);
    if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
      return node.getLiteralValue();
    }
    if (Node.isTemplateExpression(node)) {
      let out = node.getHead().getLiteralText();
      for (const span of node.getTemplateSpans()) {
        const v = this.staticString(span.getExpression());
        if (v === undefined) return undefined;
        out += v + span.getLiteral().getLiteralText();
      }
      return out;
    }
    if (
      Node.isBinaryExpression(node) &&
      node.getOperatorToken().getKind() === SyntaxKind.PlusToken
    ) {
      const l = this.staticString(node.getLeft());
      const r = this.staticString(node.getRight());
      return l !== undefined && r !== undefined ? l + r : undefined;
    }
    if (
      Node.isIdentifier(node) ||
      Node.isPropertyAccessExpression(node) ||
      Node.isElementAccessExpression(node)
    ) {
      const type = node.getType();
      if (type.isStringLiteral()) return String(type.getLiteralValue());
    }
    return undefined;
  }

  private isPathLike(input: Node): boolean {
    const node = unwrap(input);
    if (
      Node.isStringLiteral(node) ||
      Node.isNoSubstitutionTemplateLiteral(node) ||
      Node.isTemplateExpression(node) ||
      Node.isRegularExpressionLiteral(node)
    ) {
      return true;
    }
    if (Node.isArrayLiteralExpression(node)) {
      const els = node.getElements();
      return els.length > 0 && els.every((e) => this.isPathLike(e));
    }
    if (Node.isIdentifier(node) || Node.isPropertyAccessExpression(node)) {
      const type = node.getType().getNonNullableType();
      return type.isString() || type.isStringLiteral();
    }
    return false;
  }

  // ---------------------------------------------------------------- collection

  private collectItems(sf: SourceFile): void {
    // Outer calls of a chain (`.route(p).get().post()`) come first in tree order; sort by the
    // position of the method name so routes are collected in source order.
    const startOf = (c: CallExpression): number => {
      const e = c.getExpression();
      return Node.isPropertyAccessExpression(e) ? e.getNameNode().getStart() : c.getStart();
    };
    const calls = sf
      .getDescendantsOfKind(SyntaxKind.CallExpression)
      .sort((a, b) => startOf(a) - startOf(b));
    for (const call of calls) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) continue;
      const name = callee.getName();
      const target = callee.getExpression();

      if (name === 'use') {
        const res = this.resolveRouter(target);
        if (res.kind === 'router') this.collectUse(call, res.router);
        continue;
      }
      if (!HTTP_METHODS.has(name)) continue;

      const direct = this.resolveRouter(target);
      if (direct.kind === 'router') {
        const args = call.getArguments();
        // app.get('setting') is Express's settings getter, not a route.
        if (args.length < 2) continue;
        this.collectRoute(call, name, direct.router, args[0]!, args.slice(1));
        continue;
      }
      const chain = this.routeChain(target);
      if (chain) {
        const args = call.getArguments();
        if (args.length < 1) continue;
        this.collectRoute(call, name, chain.router, chain.pathNode, args);
        continue;
      }
      this.collectLoose(call, name, target);
    }
  }

  private routeChain(target: Node): { router: RouterNode; pathNode: Node } | undefined {
    let cur: Node = unwrap(target);
    while (Node.isCallExpression(cur)) {
      const e = cur.getExpression();
      if (!Node.isPropertyAccessExpression(e)) return undefined;
      if (e.getName() === 'route') {
        const res = this.resolveRouter(e.getExpression());
        const pathNode = cur.getArguments()[0];
        return res.kind === 'router' && pathNode ? { router: res.router, pathNode } : undefined;
      }
      if (!HTTP_METHODS.has(e.getName())) return undefined;
      cur = unwrap(e.getExpression());
    }
    return undefined;
  }

  private collectRoute(
    call: CallExpression,
    verb: string,
    router: RouterNode,
    pathNode: Node,
    handlers: Node[],
  ): void {
    const callee = call.getExpression() as import('ts-morph').PropertyAccessExpression;
    const flat = flatten(handlers);
    const mw = flat.slice(0, -1).map(middlewareName);
    const { values, reason } = this.pathValues(pathNode);
    const loc = this.locate(callee.getNameNode());
    for (const value of values) {
      router.items.push({
        kind: 'route',
        method: verb.toUpperCase(),
        path: value,
        pathReason: reason,
        mw,
        ...loc,
      });
    }
  }

  private collectUse(call: CallExpression, owner: RouterNode): void {
    const callee = call.getExpression() as import('ts-morph').PropertyAccessExpression;
    const loc = this.locate(callee.getNameNode());
    const args = call.getArguments();
    let paths: { values: PathValue[]; reason?: string } = { values: [''] };
    let start = 0;
    if (args[0] && this.isPathLike(args[0])) {
      paths = this.pathValues(args[0]);
      start = 1;
    }

    for (const value of paths.values) {
      const localMw: string[] = [];
      let handledAsMount = false;
      for (const arg of flatten(args.slice(start))) {
        const res = this.resolveRouter(arg);
        if (res.kind === 'router') {
          res.router.mounted = true;
          owner.items.push({
            kind: 'mount',
            path: value,
            pathReason: paths.reason,
            child: res.router,
            mw: [...localMw],
            ...loc,
          });
          handledAsMount = true;
        } else if (res.kind === 'unresolved') {
          owner.items.push({
            kind: 'unresolved-mount',
            path: value,
            pathReason: paths.reason,
            reason: res.reason,
            mw: [...localMw],
            ...loc,
          });
          handledAsMount = true;
        } else {
          localMw.push(middlewareName(arg));
        }
      }
      if (!handledAsMount && localMw.length > 0) {
        owner.items.push({
          kind: 'use',
          path: value,
          pathReason: paths.reason,
          mw: localMw,
          ...loc,
        });
      }
    }
  }

  /** `app.get('/x', fn)` where `app` is a parameter or otherwise untracked. */
  private collectLoose(call: CallExpression, verb: string, target: Node): void {
    if (!Node.isIdentifier(target) || !LOOSE_RECEIVER.test(target.getText())) return;
    const args = call.getArguments();
    const first = args[0] ? unwrap(args[0]) : undefined;
    if (args.length < 2 || !first) return;
    if (!(Node.isStringLiteral(first) || Node.isNoSubstitutionTemplateLiteral(first))) return;
    const local = first.getLiteralValue();
    if (!local.startsWith('/')) return;
    const callee = call.getExpression() as import('ts-morph').PropertyAccessExpression;
    const loc = this.locate(callee.getNameNode());
    this.loose.push({
      method: verb.toUpperCase(),
      path: local,
      file: loc.file,
      line: loc.line,
      middleware: flatten(args.slice(1)).slice(0, -1).map(middlewareName),
      resolved: false,
      reason: `receiver "${target.getText()}" is not a known Express app or router (path shown is local)`,
    });
  }

  // ---------------------------------------------------------------- traversal

  private walk(
    node: RouterNode,
    prefix: PathValue,
    inherited: string[],
    unresolvedReason: string | undefined,
    visited: Set<RouterNode>,
    stack: Set<RouterNode>,
    out: RouteInfo[],
  ): void {
    if (stack.has(node)) return;
    stack.add(node);
    visited.add(node);
    const uses: UseItem[] = [];

    const applicable = (localPath: PathValue): { mw: string[]; uncertain?: string } => {
      const mw = [...inherited];
      let uncertain: string | undefined;
      for (const u of uses) {
        if (u.path === undefined) {
          uncertain ??= `middleware registered at ${u.file}:${u.line} has an unresolved path`;
        } else if (segments(u.path).length === 0) {
          mw.push(...u.mw); // global middleware applies to everything below it
        } else if (localPath === undefined) {
          uncertain ??= 'path is unresolved, so path-scoped middleware cannot be matched';
        } else if (prefixMatches(u.path, localPath)) {
          mw.push(...u.mw);
        }
      }
      return { mw, uncertain };
    };

    for (const item of node.items) {
      if (item.kind === 'use') {
        uses.push(item);
        continue;
      }
      const { mw, uncertain } = applicable(item.path);
      const reasons = [unresolvedReason, item.pathReason, uncertain].filter(
        (r): r is string => r !== undefined,
      );
      const fullPath =
        prefix === undefined || item.path === undefined ? undefined : joinPaths(prefix, item.path);

      if (item.kind === 'route') {
        out.push({
          method: item.method,
          path: fullPath ?? UNRESOLVED,
          file: item.file,
          line: item.line,
          middleware: [...mw, ...item.mw],
          resolved: reasons.length === 0 && fullPath !== undefined,
          ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
        });
      } else if (item.kind === 'unresolved-mount') {
        out.push({
          method: 'USE',
          path: fullPath ?? UNRESOLVED,
          file: item.file,
          line: item.line,
          middleware: [...mw, ...item.mw],
          resolved: false,
          reason: [...reasons, item.reason].join('; '),
        });
      } else {
        this.walk(
          item.child,
          fullPath,
          [...mw, ...item.mw],
          reasons.length > 0 ? reasons.join('; ') : undefined,
          visited,
          stack,
          out,
        );
      }
    }
    stack.delete(node);
  }

  private locate(node: Node): Location {
    const sf = node.getSourceFile();
    return {
      file: path.relative(this.root, sf.getFilePath()).split(path.sep).join('/'),
      line: node.getStartLineNumber(),
    };
  }
}

// -------------------------------------------------------------------- helpers

function createProject(root: string): Project {
  const tsconfig = path.join(root, 'tsconfig.json');
  const overrides = {
    allowJs: true,
    checkJs: false,
    noEmit: true,
    skipLibCheck: true,
  };
  let project: Project | undefined;
  if (fs.existsSync(tsconfig)) {
    try {
      project = new Project({
        tsConfigFilePath: tsconfig,
        skipAddingFilesFromTsConfig: true,
        skipFileDependencyResolution: true,
        compilerOptions: overrides,
      });
    } catch {
      project = undefined; // unreadable tsconfig: fall back to defaults
    }
  }
  project ??= new Project({
    skipAddingFilesFromTsConfig: true,
    skipFileDependencyResolution: true,
    compilerOptions: {
      ...overrides,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    },
  });
  const base = root.split(path.sep).join('/');
  project.addSourceFilesAtPaths([
    `${base}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}`,
    `!${base}/**/node_modules/**`,
    `!${base}/**/dist/**`,
    `!${base}/**/build/**`,
    `!${base}/**/coverage/**`,
    `!${base}/**/*.d.ts`,
    `!${base}/**/*.test.*`,
    `!${base}/**/*.spec.*`,
    `!${base}/**/__tests__/**`,
  ]);
  return project;
}

function unwrap(node: Node): Node {
  let cur = node;
  for (;;) {
    if (
      Node.isParenthesizedExpression(cur) ||
      Node.isAsExpression(cur) ||
      Node.isNonNullExpression(cur) ||
      Node.isSatisfiesExpression(cur)
    ) {
      cur = cur.getExpression();
    } else return cur;
  }
}

/** `express()` -> app, `Router()` / `express.Router()` -> router. */
function factoryKind(init: Node): 'app' | 'router' | undefined {
  const node = unwrap(init);
  if (!Node.isCallExpression(node)) return undefined;
  const callee = node.getExpression().getText();
  if (callee === 'express') return 'app';
  if (/^([A-Za-z_$][\w$]*\.)?Router$/.test(callee)) return 'router';
  return undefined;
}

/** If `id` is an import whose target could not be resolved and looks like project code. */
function unresolvedImportSpecifier(id: Node, resolved: Node[]): string | undefined {
  if (!Node.isIdentifier(id)) return undefined;
  const own = id.getSymbol()?.getDeclarations() ?? [];
  const importDecl = own
    .map((d) =>
      Node.isImportSpecifier(d) || Node.isImportClause(d) || Node.isNamespaceImport(d)
        ? d.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)
        : undefined,
    )
    .find((d) => d !== undefined);
  if (!importDecl) return undefined;
  const aliasOnly = resolved.length === 0 || resolved.every((d) => d === own[0]);
  if (!aliasOnly) return undefined;
  const spec = importDecl.getModuleSpecifierValue();
  return spec.startsWith('.') || ALIAS_SPECIFIER.test(spec) ? spec : undefined;
}

function flatten(nodes: Node[]): Node[] {
  const out: Node[] = [];
  for (const raw of nodes) {
    const n = unwrap(raw);
    if (Node.isArrayLiteralExpression(n)) out.push(...flatten(n.getElements()));
    else if (Node.isSpreadElement(n)) out.push(n.getExpression());
    else out.push(n);
  }
  return out;
}

function middlewareName(node: Node): string {
  const n = unwrap(node);
  if (Node.isArrowFunction(n) || Node.isFunctionExpression(n)) return '<anonymous>';
  return compact(n.getText());
}

function compact(text: string, max = 60): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

function segments(p: string): string[] {
  return p.split('/').filter((s) => s.length > 0);
}

function joinPaths(a: string, b: string): string {
  const joined = '/' + [...segments(a), ...segments(b)].join('/');
  return joined;
}

function commonPrefix(lists: string[][]): string[] {
  if (lists.length === 0) return [];
  const first = lists[0]!;
  let len = first.length;
  for (let i = 1; i < lists.length; i++) {
    const cur = lists[i]!;
    len = Math.min(len, cur.length);
    for (let j = 0; j < len; j++) {
      if (cur[j] !== first[j]) {
        len = j;
        break;
      }
    }
    if (len === 0) return [];
  }
  return first.slice(0, len);
}

function computeGlobalMiddleware(
  apps: RouterNode[],
  appRoutes: RouteInfo[],
  allRoutes: RouteInfo[],
): string[] {
  if (apps.length === 0) return [];
  const appGlobals = apps.map((app) =>
    app.items
      .filter(
        (item): item is UseItem =>
          item.kind === 'use' && item.path !== undefined && segments(item.path).length === 0,
      )
      .flatMap((item) => item.mw),
  );
  const candidate = commonPrefix(appGlobals);
  if (candidate.length === 0) return [];
  const resolved = allRoutes.filter((r) => r.resolved);
  const sample = resolved.length > 0 ? resolved : appRoutes;
  if (sample.length === 0) return [];
  return commonPrefix([candidate, ...sample.map((r) => r.middleware)]);
}

/** Does middleware mounted at `use` apply to `target` (both relative to the same router)? */
function prefixMatches(use: string, target: string): boolean {
  const u = segments(use);
  const t = segments(target);
  if (u.length > t.length) return false;
  return u.every((seg, i) => seg === t[i] || seg.startsWith(':') || seg === '*');
}
