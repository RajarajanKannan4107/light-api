import { Node, SyntaxKind } from 'ts-morph';
import type { CallExpression, Project, PropertyAccessExpression, SourceFile } from 'ts-morph';
import {
  HTTP_METHODS,
  callsInSourceOrder,
  commonPrefix,
  declarationsOf,
  flatten,
  isPathLike,
  joinPaths,
  locate,
  middlewareName,
  pathValues,
  prefixMatches,
  resolveFile,
  segments,
  unresolvedImportSpecifier,
  unwrap,
} from '../scan-utils.js';
import type { Location, PathValue } from '../scan-utils.js';
import { UNRESOLVED } from '../types.js';
import type { RouteInfo } from '../types.js';

export interface ScannedRouteEntry {
  info: RouteInfo;
  handlerNodes: Node[];
}

export interface AdapterScanResult {
  entries: ScannedRouteEntry[];
  globalMiddleware: string[];
}

const LOOSE_RECEIVER = /^(app|server|api|routes?|router|\w+Router|\w+Routes)$/;

interface RouterNode {
  name: string;
  isApp: boolean;
  mounted: boolean;
  items: Item[];
  location: Location;
}
interface RouteItem extends Location {
  kind: 'route';
  method: string;
  path: PathValue;
  pathReason?: string;
  mw: string[];
  handlerNodes: Node[];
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

export function scanExpress(
  project: Project,
  root: string,
  claimedCalls: ReadonlySet<CallExpression> = new Set(),
): AdapterScanResult {
  return new ExpressScanner(project, root, claimedCalls).run();
}

class ExpressScanner {
  private readonly registry = new Map<Node, RouterNode>();
  private readonly loose: ScannedRouteEntry[] = [];

  constructor(
    private readonly project: Project,
    private readonly root: string,
    private readonly claimedCalls: ReadonlySet<CallExpression>,
  ) {}

  run(): AdapterScanResult {
    const files = this.project
      .getSourceFiles()
      .sort((a, b) => a.getFilePath().localeCompare(b.getFilePath()));
    for (const sf of files) this.registerRouters(sf);
    for (const sf of files) this.collectItems(sf);

    const out: ScannedRouteEntry[] = [];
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
    for (const node of nodes) {
      if (!visited.has(node)) {
        this.walk(node, '', [], orphanReason(node), visited, new Set(), out);
      }
    }
    const entries = [...out, ...this.loose];
    const globalMiddleware = computeGlobalMiddleware(
      apps,
      out.slice(0, appRouteCount).map((e) => e.info),
      entries.map((e) => e.info),
    );
    return { entries, globalMiddleware };
  }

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
      location: locate(this.root, node),
    });
  }

  private resolveRouter(input: Node, depth = 0): RouterResolution {
    if (depth > 8) return { kind: 'none' };
    const node = unwrap(input);

    if (Node.isIdentifier(node)) {
      const decls = declarationsOf(node);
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

  private resolveFactoryCall(callee: Node, depth: number): RouterResolution {
    for (const decl of declarationsOf(callee)) {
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
    if (!spec.startsWith('.')) return { kind: 'none' };
    const target = resolveFile(this.project, call.getSourceFile(), spec);
    if (!target) return { kind: 'unresolved', reason: `module "${spec}" could not be found` };

    const defined = [...this.registry.entries()].some(([n]) => n.getSourceFile() === target);
    if (!defined) return { kind: 'none' };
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

  private collectItems(sf: SourceFile): void {
    for (const call of callsInSourceOrder(sf)) {
      if (this.claimedCalls.has(call)) continue;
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
    const callee = call.getExpression() as PropertyAccessExpression;
    const flat = flatten(handlers);
    const mw = flat.slice(0, -1).map(middlewareName);
    const { values, reason } = pathValues(pathNode);
    const loc = locate(this.root, callee.getNameNode());
    for (const value of values) {
      router.items.push({
        kind: 'route',
        method: verb.toUpperCase(),
        path: value,
        pathReason: reason,
        mw,
        handlerNodes: flat,
        ...loc,
      });
    }
  }

  private collectUse(call: CallExpression, owner: RouterNode): void {
    const callee = call.getExpression() as PropertyAccessExpression;
    const loc = locate(this.root, callee.getNameNode());
    const args = call.getArguments();
    let paths: { values: PathValue[]; reason?: string } = { values: [''] };
    let start = 0;
    if (args[0] && isPathLike(args[0])) {
      paths = pathValues(args[0]);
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

  private collectLoose(call: CallExpression, verb: string, target: Node): void {
    if (!Node.isIdentifier(target) || !LOOSE_RECEIVER.test(target.getText())) return;
    const args = call.getArguments();
    const first = args[0] ? unwrap(args[0]) : undefined;
    if (args.length < 2 || !first) return;
    if (!(Node.isStringLiteral(first) || Node.isNoSubstitutionTemplateLiteral(first))) return;
    const local = first.getLiteralValue();
    if (!local.startsWith('/')) return;
    const callee = call.getExpression() as PropertyAccessExpression;
    const loc = locate(this.root, callee.getNameNode());
    const flat = flatten(args.slice(1));
    this.loose.push({
      info: {
        method: verb.toUpperCase(),
        path: local,
        file: loc.file,
        line: loc.line,
        middleware: flat.slice(0, -1).map(middlewareName),
        resolved: false,
        reason: `receiver "${target.getText()}" is not a known Express app or router (path shown is local)`,
      },
      handlerNodes: flat,
    });
  }

  private walk(
    node: RouterNode,
    prefix: PathValue,
    inherited: string[],
    unresolvedReason: string | undefined,
    visited: Set<RouterNode>,
    stack: Set<RouterNode>,
    out: ScannedRouteEntry[],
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
          mw.push(...u.mw);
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
          info: {
            method: item.method,
            path: fullPath ?? UNRESOLVED,
            file: item.file,
            line: item.line,
            middleware: [...mw, ...item.mw],
            resolved: reasons.length === 0 && fullPath !== undefined,
            ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
          },
          handlerNodes: item.handlerNodes,
        });
      } else if (item.kind === 'unresolved-mount') {
        out.push({
          info: {
            method: 'USE',
            path: fullPath ?? UNRESOLVED,
            file: item.file,
            line: item.line,
            middleware: [...mw, ...item.mw],
            resolved: false,
            reason: [...reasons, item.reason].join('; '),
          },
          handlerNodes: [],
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
}

function factoryKind(init: Node): 'app' | 'router' | undefined {
  const node = unwrap(init);
  if (!Node.isCallExpression(node)) return undefined;
  const callee = node.getExpression().getText();
  if (callee === 'express') return 'app';
  if (/^([A-Za-z_$][\w$]*\.)?Router$/.test(callee)) return 'router';
  return undefined;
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
