import fs from 'node:fs';
import path from 'node:path';
import { Node, Project, SyntaxKind, ts } from 'ts-morph';
import type { CallExpression, SourceFile } from 'ts-morph';

export const HTTP_METHODS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
  'all',
]);

const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
const ALIAS_SPECIFIER = /^(@\/|~\/|~|#|src\/)/;

export interface Location {
  file: string;
  line: number;
}

/** `undefined` path means "could not be evaluated statically". */
export type PathValue = string | undefined;

export function createProject(root: string): Project {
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

export function locate(root: string, node: Node): Location {
  const sf = node.getSourceFile();
  return {
    file: path.relative(root, sf.getFilePath()).split(path.sep).join('/'),
    line: node.getStartLineNumber(),
  };
}

export function unwrap(node: Node): Node {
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

/** Follows identifiers (including imports) to the declarations they refer to. */
export function declarationsOf(id: Node): Node[] {
  if (!Node.isIdentifier(id)) return [];
  let sym = id.getSymbol();
  if (!sym) return [];
  if (sym.isAlias()) sym = sym.getAliasedSymbol() ?? sym;
  return sym.getDeclarations();
}

/** Checks whether `id` was imported from `pkg` (exact match). */
export function importsFrom(id: Node, pkg: string): boolean {
  if (!Node.isIdentifier(id)) return false;
  const decls = id.getSymbol()?.getDeclarations() ?? [];
  return decls.some((d) => {
    const imp =
      Node.isImportSpecifier(d) || Node.isImportClause(d) || Node.isNamespaceImport(d)
        ? d.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)
        : undefined;
    return imp?.getModuleSpecifierValue() === pkg;
  });
}

/** If `id` is an import whose target could not be resolved and looks like project code. */
export function unresolvedImportSpecifier(id: Node, resolved: Node[]): string | undefined {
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

export function resolveFile(
  project: Project,
  from: SourceFile,
  spec: string,
): SourceFile | undefined {
  const base = path.resolve(from.getDirectoryPath(), spec);
  const stripped = base.replace(/\.(m|c)?js$/, '');
  const candidates = [
    base,
    ...EXTENSIONS.map((e) => base + e),
    ...EXTENSIONS.map((e) => stripped + e),
    ...EXTENSIONS.map((e) => path.join(base, 'index' + e)),
  ];
  for (const c of candidates) {
    const sf = project.getSourceFile(c);
    if (sf) return sf;
  }
  return undefined;
}

export function staticString(input: Node): string | undefined {
  const node = unwrap(input);
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
    return node.getLiteralValue();
  }
  if (Node.isTemplateExpression(node)) {
    let out = node.getHead().getLiteralText();
    for (const span of node.getTemplateSpans()) {
      const v = staticString(span.getExpression());
      if (v === undefined) return undefined;
      out += v + span.getLiteral().getLiteralText();
    }
    return out;
  }
  if (Node.isBinaryExpression(node) && node.getOperatorToken().getKind() === SyntaxKind.PlusToken) {
    const l = staticString(node.getLeft());
    const r = staticString(node.getRight());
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

/** Evaluates a path expression to one or more strings. `undefined` entries are unresolved. */
export function pathValues(node: Node): { values: PathValue[]; reason?: string } {
  const n = unwrap(node);
  if (Node.isArrayLiteralExpression(n)) {
    const values: PathValue[] = [];
    let reason: string | undefined;
    for (const el of n.getElements()) {
      const r = pathValues(el);
      values.push(...r.values);
      reason ??= r.reason;
    }
    return { values, reason };
  }
  if (Node.isRegularExpressionLiteral(n)) {
    return { values: [undefined], reason: 'regular-expression path cannot be expanded' };
  }
  const value = staticString(n);
  if (value !== undefined) return { values: [value] };
  return {
    values: [undefined],
    reason: `path expression \`${compact(n.getText())}\` could not be evaluated statically`,
  };
}

export function isPathLike(input: Node): boolean {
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
    return els.length > 0 && els.every((e) => isPathLike(e));
  }
  if (Node.isIdentifier(node) || Node.isPropertyAccessExpression(node)) {
    const type = node.getType().getNonNullableType();
    return type.isString() || type.isStringLiteral();
  }
  return false;
}

export function flatten(nodes: Node[]): Node[] {
  const out: Node[] = [];
  for (const raw of nodes) {
    const n = unwrap(raw);
    if (Node.isArrayLiteralExpression(n)) out.push(...flatten(n.getElements()));
    else if (Node.isSpreadElement(n)) out.push(n.getExpression());
    else out.push(n);
  }
  return out;
}

export function middlewareName(node: Node): string {
  const n = unwrap(node);
  if (Node.isArrowFunction(n) || Node.isFunctionExpression(n)) return '<anonymous>';
  return compact(n.getText());
}

export function compact(text: string, max = 60): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

export function segments(p: string): string[] {
  return p.split('/').filter((s) => s.length > 0);
}

export function joinPaths(a: string, b: string): string {
  return '/' + [...segments(a), ...segments(b)].join('/');
}

export function commonPrefix(lists: string[][]): string[] {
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

/** Does middleware mounted at `use` apply to `target` (both relative to the same router)? */
export function prefixMatches(use: string, target: string): boolean {
  const u = segments(use);
  const t = segments(target);
  if (u.length > t.length) return false;
  return u.every((seg, i) => seg === t[i] || seg.startsWith(':') || seg === '*');
}

export function callsInSourceOrder(sf: SourceFile): CallExpression[] {
  const startOf = (c: CallExpression): number => {
    const e = c.getExpression();
    return Node.isPropertyAccessExpression(e) ? e.getNameNode().getStart() : c.getStart();
  };
  return sf.getDescendantsOfKind(SyntaxKind.CallExpression).sort((a, b) => startOf(a) - startOf(b));
}
