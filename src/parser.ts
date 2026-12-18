import ts from "typescript";

/** HTTP verbs we can map to a Datadog resource name. `ALL` matches any verb. */
export type HttpVerb = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS" | "ALL";

/** Where the method name sits, so hovering it can show details. 0-based. */
export interface NameRange {
  line: number;
  start: number;
  end: number;
}

export interface RouteTarget {
  kind: "route";
  className: string;
  methodName: string;
  name: NameRange;
  verb: HttpVerb;
  /** Full path as Express sees it, e.g. `/api/tickets/:id`. */
  path: string;
  /** 0-based line the lens goes on (the first decorator of the method). */
  line: number;
}

export interface MethodTarget {
  kind: "method";
  className: string;
  methodName: string;
  name: NameRange;
  line: number;
}

export type Target = RouteTarget | MethodTarget;

export interface ParseResult {
  /** True when the file has at least one controller class. */
  hasControllers: boolean;
  targets: Target[];
}

/** Class decorators that mark an HTTP controller (routing-controllers and NestJS). */
const CONTROLLER_DECORATORS = new Set(["Controller", "JsonController"]);

/** Method decorators that register a route, mapped to their verb. */
const ROUTE_DECORATORS: Record<string, HttpVerb> = {
  Get: "GET",
  Post: "POST",
  Put: "PUT",
  Patch: "PATCH",
  Delete: "DELETE",
  Head: "HEAD",
  Options: "OPTIONS",
  All: "ALL",
};

const VERBS = new Set<string>(Object.values(ROUTE_DECORATORS));

/**
 * Find the controllers, routes and methods in a TypeScript file.
 *
 * Only reads the syntax tree, so it never needs the project's types and is cheap enough to run on
 * every CodeLens request.
 */
export function parseSource(text: string, fileName = "file.ts", routePrefix = ""): ParseResult {
  const sf = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(fileName)
  );
  const targets: Target[] = [];
  let hasControllers = false;

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name) {
      const controllerPath = controllerPathOf(node);
      if (controllerPath !== undefined) hasControllers = true;
      collectClass(sf, node, node.name.text, controllerPath, routePrefix, targets);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { hasControllers, targets };
}

function scriptKind(fileName: string): ts.ScriptKind {
  if (fileName.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (fileName.endsWith(".js") || fileName.endsWith(".mjs") || fileName.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function collectClass(
  sf: ts.SourceFile,
  cls: ts.ClassDeclaration,
  className: string,
  controllerPath: string | undefined,
  routePrefix: string,
  out: Target[]
): void {
  for (const member of cls.members) {
    if (!ts.isMethodDeclaration(member) || !member.body) continue;
    // `#private` and computed names can't be matched to a span resource.
    if (!ts.isIdentifier(member.name) && !ts.isStringLiteral(member.name)) continue;
    if (hasModifier(member, ts.SyntaxKind.StaticKeyword)) continue;

    const methodName = member.name.text;
    const line = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line;
    const nameStart = sf.getLineAndCharacterOfPosition(member.name.getStart(sf));
    const nameEnd = sf.getLineAndCharacterOfPosition(member.name.getEnd());
    const name: NameRange = {
      line: nameStart.line,
      start: nameStart.character,
      end: nameEnd.line === nameStart.line ? nameEnd.character : nameStart.character + 1,
    };

    const route = controllerPath === undefined ? undefined : routeOf(member);
    if (route) {
      out.push({
        kind: "route",
        className,
        methodName,
        verb: route.verb,
        path: joinPaths(routePrefix, controllerPath ?? "", route.path),
        line,
        name,
      });
    } else {
      out.push({ kind: "method", className, methodName, line, name });
    }
  }
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);
}

interface DecoratorCall {
  name: string;
  args: readonly ts.Expression[];
}

function decoratorsOf(node: ts.Node): DecoratorCall[] {
  if (!ts.canHaveDecorators(node)) return [];
  const result: DecoratorCall[] = [];
  for (const d of ts.getDecorators(node) ?? []) {
    const expr = d.expression;
    if (ts.isCallExpression(expr)) {
      const name = calleeName(expr.expression);
      if (name) result.push({ name, args: expr.arguments });
    } else {
      const name = calleeName(expr);
      if (name) result.push({ name, args: [] });
    }
  }
  return result;
}

/** `Get` for `@Get()`, and also for `@rc.Get()` (namespace imports). */
function calleeName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return undefined;
}

/** Path of the controller, `""` for `@Controller()`, `undefined` when the class isn't one. */
function controllerPathOf(cls: ts.ClassDeclaration): string | undefined {
  for (const d of decoratorsOf(cls)) {
    if (!CONTROLLER_DECORATORS.has(d.name)) continue;
    const first = d.args[0];
    if (!first) return "";
    const path = stringPath(first);
    if (path !== undefined) return path;
    // NestJS: @Controller({ path: "tickets", version: "1" })
    if (ts.isObjectLiteralExpression(first)) {
      for (const prop of first.properties) {
        if (
          ts.isPropertyAssignment(prop) &&
          propertyName(prop.name) === "path" &&
          stringPath(prop.initializer) !== undefined
        ) {
          return stringPath(prop.initializer);
        }
      }
      return "";
    }
    // Options object only, or something we can't read: treat as mounted at the root.
    return "";
  }
  return undefined;
}

function routeOf(method: ts.MethodDeclaration): { verb: HttpVerb; path: string } | undefined {
  for (const d of decoratorsOf(method)) {
    const verb = ROUTE_DECORATORS[d.name];
    if (verb) {
      const first = d.args[0];
      if (!first) return { verb, path: "" };
      const path = stringPath(first);
      // A RegExp or computed route can't be mapped to a resource name.
      if (path === undefined) return undefined;
      return { verb, path };
    }
    // routing-controllers: @Method("get", "/path")
    if (d.name === "Method" && d.args[0] && ts.isStringLiteralLike(d.args[0])) {
      const upper = d.args[0].text.toUpperCase();
      if (!VERBS.has(upper)) return undefined;
      const second = d.args[1];
      const path = second ? stringPath(second) : "";
      if (path === undefined) return undefined;
      return { verb: upper as HttpVerb, path };
    }
  }
  return undefined;
}

function propertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return undefined;
}

/** A string literal, or the first entry of an array of them (NestJS allows `["a", "b"]`). */
function stringPath(expr: ts.Expression): string | undefined {
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isArrayLiteralExpression(expr) && expr.elements[0]) {
    const first = expr.elements[0];
    if (ts.isStringLiteralLike(first)) return first.text;
  }
  return undefined;
}

/** Join path segments the way Express builds a route: `/api` + `tickets/` + `:id` → `/api/tickets/:id`. */
export function joinPaths(...parts: string[]): string {
  const segments = parts
    .flatMap((p) => p.split("/"))
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return "/" + segments.join("/");
}
