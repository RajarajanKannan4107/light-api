import fs from 'node:fs';
import path from 'node:path';
import { Node, SyntaxKind } from 'ts-morph';
import type { ObjectBindingPattern, Symbol as TsSymbol, Type } from 'ts-morph';
import { scanRouteEntries } from './routes.js';
import { declarationsOf, unwrap } from './scan-utils.js';
import { isProtected } from './types.js';

export type OpenApiHttpMethod =
  'get' | 'put' | 'post' | 'delete' | 'options' | 'head' | 'patch' | 'trace';

const OPENAPI_METHODS = new Set<string>([
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
]);

const BODY_METHODS = new Set<OpenApiHttpMethod>(['post', 'put', 'patch']);

export interface OpenApiParameter {
  name: string;
  in: 'path';
  required: true;
  schema: { type: 'string' };
}

export interface OpenApiSchema {
  type?: string;
  properties?: Record<string, OpenApiSchema>;
}

export interface OpenApiRequestBody {
  content: {
    'application/json': {
      schema: OpenApiSchema;
    };
  };
}

export interface OpenApiOperation {
  parameters?: OpenApiParameter[];
  requestBody?: OpenApiRequestBody;
  security?: Array<Record<string, string[]>>;
  responses: Record<string, { description: string }>;
}

export interface OpenApiDocument {
  openapi: '3.0.3';
  info: {
    title: string;
    version: string;
  };
  paths: Record<string, Partial<Record<OpenApiHttpMethod, OpenApiOperation>>>;
  components?: {
    securitySchemes: {
      bearerAuth: {
        type: 'http';
        scheme: 'bearer';
        bearerFormat?: string;
      };
    };
  };
}

export interface UnresolvedRouteDoc {
  method: string;
  path: string;
  file: string;
  line: number;
  reason: string;
}

export interface DocsResult {
  spec: OpenApiDocument;
  unresolved: UnresolvedRouteDoc[];
}

/**
 * Generates an OpenAPI 3.0.3 specification from statically scanned routes.
 * Any route that cannot be resolved statically is omitted from `spec.paths`
 * and reported in `unresolved` instead of guessing.
 */
export function generateOpenApi(dir = '.'): DocsResult {
  const { root, entries } = scanRouteEntries(dir);
  const paths: OpenApiDocument['paths'] = {};
  const unresolved: UnresolvedRouteDoc[] = [];
  let hasProtected = false;

  for (const { info, handlerNodes } of entries) {
    if (!info.resolved) {
      unresolved.push({
        method: info.method,
        path: info.path,
        file: info.file,
        line: info.line,
        reason: info.reason ?? 'route could not be resolved statically',
      });
      continue;
    }

    const method = info.method.toLowerCase();
    if (!OPENAPI_METHODS.has(method)) {
      unresolved.push({
        method: info.method,
        path: info.path,
        file: info.file,
        line: info.line,
        reason: `HTTP method "${info.method}" cannot be represented as a single OpenAPI operation`,
      });
      continue;
    }

    const converted = toOpenApiPath(info.path);
    if ('reason' in converted) {
      unresolved.push({
        method: info.method,
        path: info.path,
        file: info.file,
        line: info.line,
        reason: converted.reason,
      });
      continue;
    }

    const opMethod = method as OpenApiHttpMethod;
    const op: OpenApiOperation = {
      responses: {
        '200': { description: 'OK' },
      },
    };

    if (converted.parameters.length > 0) {
      op.parameters = converted.parameters;
    }

    const bodyInfo = extractBodyInfo(handlerNodes);
    if (bodyInfo.fields.size > 0 && opMethod !== 'get' && opMethod !== 'head') {
      op.requestBody = {
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: Object.fromEntries(bodyInfo.fields.entries()),
            },
          },
        },
      };
    } else if (bodyInfo.hasBodyAccess && BODY_METHODS.has(opMethod)) {
      op.requestBody = {
        content: {
          'application/json': {
            schema: { type: 'object' },
          },
        },
      };
    }

    if (isProtected(info)) {
      op.security = [{ bearerAuth: [] }];
      hasProtected = true;
    }

    const pathItem = (paths[converted.openApiPath] ??= {});
    if (!pathItem[opMethod]) {
      pathItem[opMethod] = op;
    }
  }

  const spec: OpenApiDocument = {
    openapi: '3.0.3',
    info: readPackageInfo(root),
    paths,
  };
  if (hasProtected) {
    spec.components = {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    };
  }

  return { spec, unresolved };
}

function readPackageInfo(root: string): { title: string; version: string } {
  const fallbackTitle = path.basename(root) || 'lightapi';
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: unknown;
        version?: unknown;
      };
      return {
        title: typeof raw.name === 'string' && raw.name.trim() ? raw.name : fallbackTitle,
        version: typeof raw.version === 'string' && raw.version.trim() ? raw.version : '0.0.0',
      };
    } catch {
      // ignore unreadable package.json
    }
  }
  return { title: fallbackTitle, version: '0.0.0' };
}

function toOpenApiPath(
  routePath: string,
): { openApiPath: string; parameters: OpenApiParameter[] } | { reason: string } {
  const segs = routePath.split('/').filter((s) => s.length > 0);
  const out: string[] = [];
  const parameters: OpenApiParameter[] = [];
  const seen = new Set<string>();

  for (const seg of segs) {
    if (seg.includes('*')) {
      return {
        reason: `wildcard path segment "${seg}" cannot be represented in OpenAPI without guessing`,
      };
    }
    if (seg.startsWith(':')) {
      const match = /^:([A-Za-z_][A-Za-z0-9_]*)/.exec(seg);
      if (!match) {
        return {
          reason: `path parameter "${seg}" could not be converted to an OpenAPI parameter`,
        };
      }
      const name = match[1]!;
      out.push(`{${name}}`);
      if (!seen.has(name)) {
        seen.add(name);
        parameters.push({
          name,
          in: 'path',
          required: true,
          schema: { type: 'string' },
        });
      }
    } else {
      out.push(seg);
    }
  }

  return { openApiPath: '/' + out.join('/'), parameters };
}

// ------------------------------------------------------------ body extraction

interface BodyInfo {
  hasBodyAccess: boolean;
  fields: Map<string, OpenApiSchema>;
}

function extractBodyInfo(handlerNodes: Node[]): BodyInfo {
  const fields = new Map<string, OpenApiSchema>();
  let hasBodyAccess = false;

  for (const raw of handlerNodes) {
    const fn = resolveFunction(raw);
    if (!fn || !Node.isFunctionLikeDeclaration(fn)) continue;
    const firstParam = fn.getParameters()[0];
    if (!firstParam) continue;

    const bodyAliases = new Set<TsSymbol>();
    const paramName = firstParam.getNameNode();

    if (Node.isObjectBindingPattern(paramName)) {
      for (const el of paramName.getElements()) {
        if (el.getDotDotDotToken()) continue;
        const propName = el.getPropertyNameNode()?.getText() ?? el.getName();
        if (propName !== 'body') continue;
        hasBodyAccess = true;
        const inner = el.getNameNode();
        if (Node.isObjectBindingPattern(inner)) {
          collectBindingPatternFields(inner, fields);
        } else if (Node.isIdentifier(inner)) {
          const sym = inner.getSymbol();
          if (sym) bodyAliases.add(sym);
        }
      }
    } else if (Node.isIdentifier(paramName)) {
      const reqSym = firstParam.getSymbol();
      if (reqSym) {
        for (const prop of fn.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
          if (prop.getName() !== 'body') continue;
          const recv = unwrap(prop.getExpression());
          if (!Node.isIdentifier(recv) || recv.getSymbol() !== reqSym) continue;
          hasBodyAccess = true;
          inspectBodyExpression(prop, fields, bodyAliases);
        }
      }
    }

    if (bodyAliases.size > 0) {
      for (const id of fn.getDescendantsOfKind(SyntaxKind.Identifier)) {
        const sym = id.getSymbol();
        if (!sym || !bodyAliases.has(sym)) continue;
        // Skip the declaration identifier itself.
        const parent = id.getParent();
        if (parent && (Node.isBindingElement(parent) || Node.isVariableDeclaration(parent))) {
          if ((parent as { getNameNode?(): Node }).getNameNode?.() === id) continue;
        }
        inspectBodyExpression(id, fields, bodyAliases);
      }
    }
  }

  return { hasBodyAccess, fields };
}

function inspectBodyExpression(
  expr: Node,
  fields: Map<string, OpenApiSchema>,
  bodyAliases: Set<TsSymbol>,
): void {
  const outer = bubbleWrappers(expr);
  const parent = outer.getParent();
  if (!parent) return;

  if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === outer) {
    mergeField(fields, parent.getName(), schemaFromType(parent.getType()));
    return;
  }

  if (Node.isElementAccessExpression(parent) && parent.getExpression() === outer) {
    const arg = parent.getArgumentExpression();
    if (arg && (Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg))) {
      mergeField(fields, arg.getLiteralValue(), schemaFromType(parent.getType()));
    }
    return;
  }

  if (Node.isVariableDeclaration(parent) && parent.getInitializer() === outer) {
    const lhs = parent.getNameNode();
    if (Node.isObjectBindingPattern(lhs)) {
      collectBindingPatternFields(lhs, fields);
    } else if (Node.isIdentifier(lhs)) {
      const sym = lhs.getSymbol();
      if (sym) bodyAliases.add(sym);
    }
  }
}

function collectBindingPatternFields(
  pattern: ObjectBindingPattern,
  fields: Map<string, OpenApiSchema>,
): void {
  for (const el of pattern.getElements()) {
    if (el.getDotDotDotToken()) continue;
    const propNode = el.getPropertyNameNode();
    let name: string;
    if (!propNode) {
      name = el.getName();
    } else if (Node.isStringLiteral(propNode) || Node.isNoSubstitutionTemplateLiteral(propNode)) {
      name = propNode.getLiteralValue();
    } else if (Node.isIdentifier(propNode)) {
      name = propNode.getText();
    } else {
      continue;
    }
    mergeField(fields, name, schemaFromType(el.getType()));
  }
}

function bubbleWrappers(node: Node): Node {
  let cur = node;
  for (;;) {
    const parent = cur.getParent();
    if (!parent) return cur;
    if (
      Node.isParenthesizedExpression(parent) ||
      Node.isAsExpression(parent) ||
      Node.isNonNullExpression(parent) ||
      Node.isSatisfiesExpression(parent)
    ) {
      cur = parent;
      continue;
    }
    if (Node.isBinaryExpression(parent) && parent.getLeft() === cur) {
      const op = parent.getOperatorToken().getKind();
      if (op === SyntaxKind.QuestionQuestionToken || op === SyntaxKind.BarBarToken) {
        cur = parent;
        continue;
      }
    }
    return cur;
  }
}

function mergeField(fields: Map<string, OpenApiSchema>, name: string, schema: OpenApiSchema): void {
  const prev = fields.get(name);
  if (!prev || (!prev.type && schema.type)) {
    fields.set(name, schema);
  }
}

function schemaFromType(type: Type): OpenApiSchema {
  const nonNull = type.getNonNullableType();
  if (nonNull.isAny() || nonNull.isUnknown() || nonNull.isUndefined() || nonNull.isNever()) {
    return {};
  }
  if (nonNull.isString() || nonNull.isStringLiteral()) return { type: 'string' };
  if (nonNull.isNumber() || nonNull.isNumberLiteral()) return { type: 'number' };
  if (nonNull.isBoolean() || nonNull.isBooleanLiteral()) return { type: 'boolean' };
  if (nonNull.isArray()) return { type: 'array' };
  return {};
}

function resolveFunction(input: Node, depth = 0): Node | undefined {
  if (depth > 6) return undefined;
  const node = unwrap(input);
  if (
    Node.isFunctionDeclaration(node) ||
    Node.isArrowFunction(node) ||
    Node.isFunctionExpression(node)
  ) {
    return node;
  }
  if (Node.isIdentifier(node)) {
    for (const decl of declarationsOf(node)) {
      if (Node.isFunctionDeclaration(decl)) return decl;
      if (Node.isVariableDeclaration(decl)) {
        const init = decl.getInitializer();
        if (init) {
          const hit = resolveFunction(init, depth + 1);
          if (hit) return hit;
        }
      }
      if (Node.isExportAssignment(decl)) {
        const hit = resolveFunction(decl.getExpression(), depth + 1);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}
