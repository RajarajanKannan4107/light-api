import { Node, SyntaxKind } from 'ts-morph';
import type {
  CallExpression,
  ObjectLiteralExpression,
  Project,
  PropertyAccessExpression,
  SourceFile,
} from 'ts-morph';
import {
  HTTP_METHODS,
  callsInSourceOrder,
  commonPrefix,
  compact,
  declarationsOf,
  flatten,
  importsFrom,
  joinPaths,
  locate,
  middlewareName,
  pathValues,
  resolveFile,
  staticString,
  unresolvedImportSpecifier,
  unwrap,
} from '../scan-utils.js';
import type { Location, PathValue } from '../scan-utils.js';
import type { AdapterScanResult, ScannedRouteEntry } from './express.js';
import { UNRESOLVED } from '../types.js';
import type { RouteInfo } from '../types.js';

const HOOK_STAGES = ['onRequest', 'preParsing', 'preValidation', 'preHandler'] as const;
const HOOK_ORDER = new Map<string, number>(HOOK_STAGES.map((s, i) => [s, i]));

interface HookEntry extends Location {
  stage: number;
  mw: string;
}

interface ScopeNode {
  name: string;
  isApp: boolean;
  mounted: boolean;
  hooks: HookEntry[];
  items: Item[];
  location: Location;
}

interface RouteItem extends Location {
  kind: 'route';
  method: string | undefined;
  methodReason?: string;
  path: PathValue;
  pathReason?: string;
  mw: string[];
  handlerNodes: Node[];
  extraReason?: string;
}

interface MountItem extends Location {
  kind: 'mount';
  path: PathValue;
  pathReason?: string;
  child: ScopeNode;
}

interface UnresolvedMountItem extends Location {
  kind: 'unresolved-mount';
  path: PathValue;
  pathReason?: string;
  reason: string;
}

type Item = RouteItem | MountItem | UnresolvedMountItem;

type PluginResolution =
  | { kind: 'scope'; scope: ScopeNode }
  | { kind: 'fn'; fn: Node; name: string }
  | { kind: 'unresolved'; reason: string }
  | { kind: 'none' };

export function scanFastify(
  project: Project,
  root: string,
  claimedCalls: Set<CallExpression>,
): AdapterScanResult {
  return new FastifyScanner(project, root, claimedCalls).run();
}

class FastifyScanner {
  private readonly scopeByNode = new Map<Node, ScopeNode>();
  private readonly hookReasons = new Map<ScopeNode, string[]>();

  constructor(
    private readonly project: Project,
    private readonly root: string,
    private readonly claimedCalls: Set<CallExpression>,
  ) {}

  run(): AdapterScanResult {
    const files = this.project
      .getSourceFiles()
      .sort((a, b) => a.getFilePath().localeCompare(b.getFilePath()));

    for (const sf of files) this.registerInitialScopes(sf);
    this.discoverRegisteredPlugins(files);
    for (const sf of files) this.collectItems(sf);

    const out: ScannedRouteEntry[] = [];
    const visited = new Set<ScopeNode>();
    const nodes = uniqueScopes(this.scopeByNode.values());
    const apps = nodes.filter((n) => n.isApp);

    for (const app of apps) {
      this.walk(app, '', [], undefined, visited, new Set(), out);
    }
    const appRouteCount = out.length;
    const orphanReason = (n: ScopeNode) =>
      `plugin "${n.name}" is never registered in the scanned code, so its full path is unknown`;
    for (const node of nodes.filter((n) => !n.isApp && !n.mounted)) {
      this.walk(node, '', [], orphanReason(node), visited, new Set(), out);
    }
    for (const node of nodes) {
      if (!visited.has(node)) {
        this.walk(node, '', [], orphanReason(node), visited, new Set(), out);
      }
    }

    const globalMiddleware = computeGlobalMiddleware(
      apps,
      out.slice(0, appRouteCount).map((e) => e.info),
      out.map((e) => e.info),
    );
    return { entries: out, globalMiddleware };
  }

  // ---------------------------------------------------------------- registration

  private registerInitialScopes(sf: SourceFile): void {
    for (const decl of sf.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
      const init = decl.getInitializer();
      if (init && isFastifyFactory(init)) {
        this.registerScope(decl, decl.getName(), true);
        continue;
      }
      if (init && isFastifyPluginWrapper(init)) {
        const inner = unwrapPluginFn(init);
        if (inner) {
          this.registerPluginFunction(inner, decl.getName(), [decl]);
          continue;
        }
      }
      if (init && hasFastifyPluginType(decl)) {
        const inner = unwrapPluginFn(init);
        if (inner) {
          this.registerPluginFunction(inner, decl.getName(), [decl]);
        }
      }
    }

    for (const exp of sf.getDescendantsOfKind(SyntaxKind.ExportAssignment)) {
      const expr = exp.getExpression();
      if (isFastifyFactory(expr)) {
        this.registerScope(exp, 'default', true);
        continue;
      }
      if (isFastifyPluginWrapper(expr)) {
        const inner = unwrapPluginFn(expr);
        if (inner) {
          this.registerPluginFunction(inner, 'default', [exp]);
        }
      }
    }

    for (const fn of sf.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
      if (hasFastifyInstanceParam(fn)) {
        this.registerPluginFunction(fn, fn.getName() ?? '<anonymous>');
      }
    }
    for (const fn of sf.getDescendantsOfKind(SyntaxKind.ArrowFunction)) {
      if (hasFastifyInstanceParam(fn) && !this.scopeByNode.has(fn)) {
        this.registerPluginFunction(fn, pluginNameFromAncestor(fn));
      }
    }
    for (const fn of sf.getDescendantsOfKind(SyntaxKind.FunctionExpression)) {
      if (hasFastifyInstanceParam(fn) && !this.scopeByNode.has(fn)) {
        this.registerPluginFunction(fn, fn.getName() ?? pluginNameFromAncestor(fn));
      }
    }
  }

  private registerScope(node: Node, name: string, isApp: boolean): ScopeNode {
    const existing = this.scopeByNode.get(node);
    if (existing) return existing;
    const scope: ScopeNode = {
      name,
      isApp,
      mounted: false,
      hooks: [],
      items: [],
      location: locate(this.root, node),
    };
    this.scopeByNode.set(node, scope);
    return scope;
  }

  private registerPluginFunction(fn: Node, name: string, extraAliases: Node[] = []): ScopeNode {
    const existing = this.scopeByNode.get(fn);
    if (existing) {
      for (const alias of extraAliases) this.scopeByNode.set(alias, existing);
      return existing;
    }
    const scope = this.registerScope(fn, name, false);
    for (const alias of extraAliases) this.scopeByNode.set(alias, scope);
    if (Node.isFunctionLikeDeclaration(fn)) {
      const firstParam = fn.getParameters()[0];
      if (firstParam) this.scopeByNode.set(firstParam, scope);
    }
    return scope;
  }

  private discoverRegisteredPlugins(files: SourceFile[]): void {
    let changed = true;
    while (changed) {
      changed = false;
      for (const sf of files) {
        for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
          const callee = call.getExpression();
          if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== 'register') {
            continue;
          }
          if (!this.resolveScope(callee.getExpression())) continue;
          const arg = call.getArguments()[0];
          if (!arg) continue;
          const res = this.resolvePlugin(arg);
          if (res.kind === 'fn') {
            this.registerPluginFunction(res.fn, res.name);
            changed = true;
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------- resolution

  private resolveScope(input: Node, depth = 0): ScopeNode | undefined {
    if (depth > 8) return undefined;
    const node = unwrap(input);
    const direct = this.scopeByNode.get(node);
    if (direct) return direct;

    if (Node.isIdentifier(node)) {
      for (const decl of declarationsOf(node)) {
        const hit = this.scopeByNode.get(decl);
        if (hit) return hit;
        if (Node.isVariableDeclaration(decl)) {
          const init = decl.getInitializer();
          if (init) {
            const sub = this.resolveScope(init, depth + 1);
            if (sub) return sub;
          }
        }
        if (Node.isExportAssignment(decl)) {
          const sub = this.resolveScope(decl.getExpression(), depth + 1);
          if (sub) return sub;
        }
      }
    }
    return undefined;
  }

  private resolvePlugin(input: Node, depth = 0): PluginResolution {
    if (depth > 8) return { kind: 'none' };
    const node = unwrap(input);

    const existing = this.scopeByNode.get(node);
    if (existing) return { kind: 'scope', scope: existing };

    if (
      Node.isFunctionDeclaration(node) ||
      Node.isArrowFunction(node) ||
      Node.isFunctionExpression(node)
    ) {
      const name = Node.isArrowFunction(node)
        ? pluginNameFromAncestor(node)
        : (node.getName() ?? pluginNameFromAncestor(node));
      return { kind: 'fn', fn: node, name };
    }

    if (Node.isIdentifier(node)) {
      const decls = declarationsOf(node);
      for (const decl of decls) {
        const hit = this.scopeByNode.get(decl);
        if (hit) return { kind: 'scope', scope: hit };
        if (Node.isFunctionDeclaration(decl)) {
          return { kind: 'fn', fn: decl, name: decl.getName() ?? node.getText() };
        }
        if (Node.isVariableDeclaration(decl)) {
          const init = decl.getInitializer();
          if (init) {
            const res = this.resolvePlugin(init, depth + 1);
            if (res.kind !== 'none') return res;
          }
        }
        if (Node.isExportAssignment(decl)) {
          const res = this.resolvePlugin(decl.getExpression(), depth + 1);
          if (res.kind !== 'none') return res;
        }
      }
      const spec = unresolvedImportSpecifier(node, decls);
      if (spec) return { kind: 'unresolved', reason: `import of "${spec}" could not be resolved` };
      return { kind: 'none' };
    }

    if (Node.isCallExpression(node)) {
      if (isFastifyPluginWrapper(node)) {
        const inner = unwrapPluginFn(node);
        if (inner) return this.resolvePlugin(inner, depth + 1);
      }
      const callee = node.getExpression();
      if (Node.isIdentifier(callee) && callee.getText() === 'require') {
        return this.resolveRequirePlugin(node, depth);
      }
      if (callee.getKind() === SyntaxKind.ImportKeyword) {
        return { kind: 'unresolved', reason: 'dynamic import() cannot be followed statically' };
      }
    }

    return { kind: 'none' };
  }

  private resolveRequirePlugin(call: CallExpression, depth: number): PluginResolution {
    const arg = call.getArguments()[0];
    if (!arg || !(Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg))) {
      return { kind: 'unresolved', reason: 'require() with a non-literal path' };
    }
    const spec = arg.getLiteralValue();
    if (!spec.startsWith('.')) return { kind: 'none' };
    const target = resolveFile(this.project, call.getSourceFile(), spec);
    if (!target) return { kind: 'unresolved', reason: `module "${spec}" could not be found` };

    for (const bin of target.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
      if (
        bin.getOperatorToken().getKind() === SyntaxKind.EqualsToken &&
        bin.getLeft().getText() === 'module.exports'
      ) {
        const res = this.resolvePlugin(bin.getRight(), depth + 1);
        if (res.kind === 'scope' || res.kind === 'fn') return res;
      }
    }
    return {
      kind: 'unresolved',
      reason: `could not determine which plugin "${spec}" exports`,
    };
  }

  // ---------------------------------------------------------------- collection

  private collectItems(sf: SourceFile): void {
    for (const call of callsInSourceOrder(sf)) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) continue;
      const name = callee.getName();
      const scope = this.resolveScope(callee.getExpression());
      if (!scope) continue;

      this.claimedCalls.add(call);

      if (name === 'register') {
        this.collectRegister(call, scope);
      } else if (name === 'addHook') {
        this.collectAddHook(call, scope);
      } else if (name === 'route') {
        this.collectFullRoute(call, scope);
      } else if (HTTP_METHODS.has(name)) {
        this.collectShorthandRoute(call, name, scope);
      }
    }
  }

  private collectRegister(call: CallExpression, owner: ScopeNode): void {
    const callee = call.getExpression() as PropertyAccessExpression;
    const loc = locate(this.root, callee.getNameNode());
    const args = call.getArguments();
    const pluginArg = args[0];
    if (!pluginArg) return;

    const optsArg = args[1];
    let paths: { values: PathValue[]; reason?: string } = { values: [''] };
    if (optsArg) {
      const obj = resolveObjectLiteral(optsArg);
      if (!obj) {
        paths = {
          values: [undefined],
          reason: `register() options \`${compact(optsArg.getText())}\` could not be evaluated statically`,
        };
      } else {
        const prefixExpr = propertyInitializer(obj, 'prefix');
        if (prefixExpr) paths = pathValues(prefixExpr);
      }
    }

    const res = this.resolvePlugin(pluginArg);
    for (const value of paths.values) {
      if (res.kind === 'scope') {
        res.scope.mounted = true;
        owner.items.push({
          kind: 'mount',
          path: value,
          pathReason: paths.reason,
          child: res.scope,
          ...loc,
        });
      } else if (res.kind === 'unresolved') {
        owner.items.push({
          kind: 'unresolved-mount',
          path: value,
          pathReason: paths.reason,
          reason: res.reason,
          ...loc,
        });
      }
    }
  }

  private collectAddHook(call: CallExpression, scope: ScopeNode): void {
    const callee = call.getExpression() as PropertyAccessExpression;
    const loc = locate(this.root, callee.getNameNode());
    const args = call.getArguments();
    if (args.length < 2) return;
    const hookName = staticString(args[0]!);
    if (hookName === undefined) {
      const list = this.hookReasons.get(scope) ?? [];
      list.push(`addHook() at ${loc.file}:${loc.line} has a non-static hook name`);
      this.hookReasons.set(scope, list);
      return;
    }
    const stage = HOOK_ORDER.get(hookName);
    if (stage === undefined) return;
    scope.hooks.push({
      stage,
      mw: middlewareName(args[1]!),
      ...loc,
    });
  }

  private collectShorthandRoute(call: CallExpression, verb: string, scope: ScopeNode): void {
    const callee = call.getExpression() as PropertyAccessExpression;
    const loc = locate(this.root, callee.getNameNode());
    const args = call.getArguments();
    if (args.length < 2) return;

    const { values, reason } = pathValues(args[0]!);
    let mw: string[] = [];
    let extraReason: string | undefined;

    let handlerNode: Node | undefined;
    if (args.length === 2) {
      const maybeObj = resolveObjectLiteral(args[1]!);
      if (maybeObj) {
        mw = extractOptionHooks(maybeObj);
        handlerNode = propertyInitializer(maybeObj, 'handler');
      } else {
        handlerNode = args[1]!;
      }
    } else {
      handlerNode = args[args.length - 1]!;
      const opts = resolveObjectLiteral(args[1]!);
      if (opts) {
        mw = extractOptionHooks(opts);
      } else {
        extraReason = `route options \`${compact(args[1]!.getText())}\` could not be evaluated statically`;
      }
    }

    for (const value of values) {
      scope.items.push({
        kind: 'route',
        method: verb.toUpperCase(),
        path: value,
        pathReason: reason,
        mw,
        handlerNodes: handlerNode ? [handlerNode] : [],
        extraReason,
        ...loc,
      });
    }
  }

  private collectFullRoute(call: CallExpression, scope: ScopeNode): void {
    const callee = call.getExpression() as PropertyAccessExpression;
    const loc = locate(this.root, callee.getNameNode());
    const arg = call.getArguments()[0];
    if (!arg) return;

    const opts = resolveObjectLiteral(arg);
    if (!opts) {
      scope.items.push({
        kind: 'route',
        method: undefined,
        methodReason: `route() options \`${compact(arg.getText())}\` could not be evaluated statically`,
        path: undefined,
        mw: [],
        handlerNodes: [],
        ...loc,
      });
      return;
    }

    const methodNode = propertyInitializer(opts, 'method');
    const methods = evalMethods(methodNode);
    const urlNode = propertyInitializer(opts, 'url');
    const paths = urlNode
      ? pathValues(urlNode)
      : { values: [undefined] as PathValue[], reason: 'route() is missing a url' };
    const mw = extractOptionHooks(opts);
    const handlerNode = propertyInitializer(opts, 'handler');

    for (const m of methods.values) {
      for (const p of paths.values) {
        scope.items.push({
          kind: 'route',
          method: m,
          methodReason: methods.reason,
          path: p,
          pathReason: paths.reason,
          mw,
          handlerNodes: handlerNode ? [handlerNode] : [],
          ...loc,
        });
      }
    }
  }

  // ---------------------------------------------------------------- traversal

  private walk(
    node: ScopeNode,
    prefix: PathValue,
    inherited: string[],
    unresolvedReason: string | undefined,
    visited: Set<ScopeNode>,
    stack: Set<ScopeNode>,
    out: ScannedRouteEntry[],
  ): void {
    if (stack.has(node)) return;
    stack.add(node);
    visited.add(node);

    const orderedHooks = [...node.hooks].sort((a, b) => a.stage - b.stage || a.line - b.line);
    const scopeMw = [...inherited, ...orderedHooks.map((h) => h.mw)];
    const hookErrs = this.hookReasons.get(node) ?? [];

    for (const item of node.items) {
      const reasons = [unresolvedReason, ...hookErrs, item.pathReason].filter(
        (r): r is string => r !== undefined,
      );
      const fullPath =
        prefix === undefined || item.path === undefined ? undefined : joinPaths(prefix, item.path);

      if (item.kind === 'route') {
        if (item.methodReason) reasons.push(item.methodReason);
        if (item.extraReason) reasons.push(item.extraReason);
        out.push({
          info: {
            method: item.method ?? UNRESOLVED,
            path: fullPath ?? UNRESOLVED,
            file: item.file,
            line: item.line,
            middleware: [...scopeMw, ...item.mw],
            resolved: reasons.length === 0 && item.method !== undefined && fullPath !== undefined,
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
            middleware: scopeMw,
            resolved: false,
            reason: [...reasons, item.reason].join('; '),
          },
          handlerNodes: [],
        });
      } else {
        this.walk(
          item.child,
          fullPath,
          scopeMw,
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

// -------------------------------------------------------------------- helpers

function uniqueScopes(scopes: Iterable<ScopeNode>): ScopeNode[] {
  return [...new Set(scopes)];
}

function isFastifyFactory(init: Node): boolean {
  const node = unwrap(init);
  if (!Node.isCallExpression(node)) return false;
  const expr = unwrap(node.getExpression());
  if (Node.isIdentifier(expr)) {
    const name = expr.getText();
    if (name === 'fastify' || name === 'Fastify') return true;
    if (importsFrom(expr, 'fastify')) return true;
  }
  if (Node.isPropertyAccessExpression(expr)) {
    const obj = expr.getExpression();
    if (Node.isIdentifier(obj) && importsFrom(obj, 'fastify') && expr.getName() === 'default') {
      return true;
    }
  }
  if (Node.isCallExpression(expr)) {
    const callee = expr.getExpression();
    if (Node.isIdentifier(callee) && callee.getText() === 'require') {
      const arg = expr.getArguments()[0];
      if (arg && (Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg))) {
        return arg.getLiteralValue() === 'fastify';
      }
    }
  }
  return false;
}

function isFastifyPluginWrapper(init: Node): boolean {
  const node = unwrap(init);
  if (!Node.isCallExpression(node)) return false;
  const expr = unwrap(node.getExpression());
  if (!Node.isIdentifier(expr)) return false;
  const name = expr.getText();
  return name === 'fp' || name === 'fastifyPlugin' || importsFrom(expr, 'fastify-plugin');
}

function unwrapPluginFn(init: Node): Node | undefined {
  let cur = unwrap(init);
  while (isFastifyPluginWrapper(cur) && Node.isCallExpression(cur)) {
    const first = cur.getArguments()[0];
    if (!first) return undefined;
    cur = unwrap(first);
  }
  if (
    Node.isArrowFunction(cur) ||
    Node.isFunctionExpression(cur) ||
    Node.isFunctionDeclaration(cur)
  ) {
    return cur;
  }
  return undefined;
}

function hasFastifyPluginType(decl: Node): boolean {
  if (!Node.isVariableDeclaration(decl)) return false;
  const typeNode = decl.getTypeNode();
  return typeNode ? /\bFastifyPlugin(Async|Callback)\b/.test(typeNode.getText()) : false;
}

function hasFastifyInstanceParam(fn: Node): boolean {
  if (!Node.isFunctionLikeDeclaration(fn)) return false;
  const first = fn.getParameters()[0];
  if (!first) return false;
  const typeNode = first.getTypeNode();
  return typeNode ? /\bFastifyInstance\b/.test(typeNode.getText()) : false;
}

function pluginNameFromAncestor(fn: Node): string {
  const parent = fn.getParent();
  if (parent && Node.isVariableDeclaration(parent)) return parent.getName();
  if (parent && Node.isExportAssignment(parent)) return 'default';
  return '<anonymous>';
}

function resolveObjectLiteral(input: Node, depth = 0): ObjectLiteralExpression | undefined {
  if (depth > 4) return undefined;
  const node = unwrap(input);
  if (Node.isObjectLiteralExpression(node)) return node;
  if (Node.isIdentifier(node)) {
    for (const decl of declarationsOf(node)) {
      if (Node.isVariableDeclaration(decl)) {
        const init = decl.getInitializer();
        if (init) {
          const hit = resolveObjectLiteral(init, depth + 1);
          if (hit) return hit;
        }
      }
    }
  }
  return undefined;
}

function propertyInitializer(obj: ObjectLiteralExpression, name: string): Node | undefined {
  const prop = obj.getProperty(name);
  if (!prop) return undefined;
  if (Node.isPropertyAssignment(prop)) return prop.getInitializer();
  if (Node.isShorthandPropertyAssignment(prop)) return prop.getNameNode();
  return undefined;
}

function extractOptionHooks(obj: ObjectLiteralExpression): string[] {
  const mw: string[] = [];
  for (const stage of HOOK_STAGES) {
    const init = propertyInitializer(obj, stage);
    if (!init) continue;
    for (const fn of flatten([init])) {
      mw.push(middlewareName(fn));
    }
  }
  return mw;
}

function evalMethods(node: Node | undefined): { values: (string | undefined)[]; reason?: string } {
  if (!node) return { values: [undefined], reason: 'route() is missing a method' };
  const n = unwrap(node);
  if (Node.isArrayLiteralExpression(n)) {
    const values: (string | undefined)[] = [];
    let reason: string | undefined;
    for (const el of n.getElements()) {
      const r = evalMethods(el);
      values.push(...r.values);
      reason ??= r.reason;
    }
    return { values, reason };
  }
  const value = staticString(n);
  if (value !== undefined) return { values: [value.toUpperCase()] };
  return {
    values: [undefined],
    reason: `method expression \`${compact(n.getText())}\` could not be evaluated statically`,
  };
}

function computeGlobalMiddleware(
  apps: ScopeNode[],
  appRoutes: RouteInfo[],
  allRoutes: RouteInfo[],
): string[] {
  if (apps.length === 0) return [];
  const appGlobals = apps.map((app) =>
    [...app.hooks].sort((a, b) => a.stage - b.stage || a.line - b.line).map((h) => h.mw),
  );
  const candidate = commonPrefix(appGlobals);
  if (candidate.length === 0) return [];
  const resolved = allRoutes.filter((r) => r.resolved);
  const sample = resolved.length > 0 ? resolved : appRoutes;
  if (sample.length === 0) return [];
  return commonPrefix([candidate, ...sample.map((r) => r.middleware)]);
}
