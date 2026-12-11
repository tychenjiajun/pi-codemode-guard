// ---------------------------------------------------------------------------
// Shared acorn parsing
// ---------------------------------------------------------------------------
//
// Codemode scripts run as the body of an async function, so top-level `await`
// and `return` are legal. Acorn is asked to accept exactly that, and to fall
// back to module parsing for the rare script that contains `import`/`export`.

import { parse } from "acorn";

export interface AstNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

const BASE_OPTIONS = {
  ecmaVersion: "latest" as const,
  allowAwaitOutsideFunction: true,
  allowReturnOutsideFunction: true,
  allowHashBang: true,
  locations: false,
  ranges: false,
};

/** Parse script source, returning `undefined` instead of throwing. */
export function parseScript(code: string): AstNode | undefined {
  for (const sourceType of ["script", "module"] as const) {
    try {
      return parse(code, { ...BASE_OPTIONS, sourceType }) as unknown as AstNode;
    } catch {
      // Try the next source type.
    }
  }
  return undefined;
}

export interface ParseFailure {
  /** acorn's message, e.g. `Unterminated string constant (1:38)`. */
  readonly message: string;
  /** Absolute index into the source that acorn pointed at, when it did. */
  readonly pos: number | undefined;
}

/**
 * acorn's first rejection of `code`, for a pass that repairs a specific parse
 * error (`repair-multiline-string`). `undefined` when the script parses — the
 * same verdict `parseScript` gives, so the two can never disagree.
 */
export function parseError(code: string): ParseFailure | undefined {
  let first: ParseFailure | undefined;
  for (const sourceType of ["script", "module"] as const) {
    try {
      parse(code, { ...BASE_OPTIONS, sourceType });
      return undefined;
    } catch (error) {
      if (first !== undefined) continue;
      const failure = error as { message?: unknown; pos?: unknown };
      first = {
        message: typeof failure.message === "string" ? failure.message : "",
        pos: typeof failure.pos === "number" ? failure.pos : undefined,
      };
    }
  }
  return first;
}

/** Child AST nodes of `node`, in source order. */
export function childNodes(node: AstNode): AstNode[] {
  const children: AstNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range") continue;
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (isAstNode(entry)) children.push(entry);
      }
    } else if (isAstNode(value)) {
      children.push(value);
    }
  }
  children.sort((a, b) => a.start - b.start);
  return children;
}

export function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string" &&
    typeof (value as { start?: unknown }).start === "number" &&
    typeof (value as { end?: unknown }).end === "number"
  );
}

/** Whether `node` introduces a function scope, and whether that scope is async. */
export function isFunctionNode(node: AstNode): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

/**
 * The `foo.bar` / `foo["bar"]` property name of a member expression, when it is
 * a plain identifier or a string literal (a computed non-literal is invisible).
 */
export function memberPropertyName(node: AstNode): string | undefined {
  if (node.computed !== true && (node.property as AstNode).type === "Identifier") {
    return (node.property as AstNode).name as string;
  }
  if (
    node.computed === true &&
    (node.property as AstNode).type === "Literal" &&
    typeof (node.property as AstNode).value === "string"
  ) {
    return (node.property as AstNode).value as string;
  }
  return undefined;
}

/** Depth-first AST walk carrying the ancestor chain. */
export function walk(
  node: AstNode,
  parents: readonly AstNode[],
  visit: (node: AstNode, parents: readonly AstNode[]) => void,
): void {
  visit(node, parents);
  const nextParents = [...parents, node];
  for (const child of childNodes(node)) walk(child, nextParents, visit);
}
