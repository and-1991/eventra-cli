import ts from "typescript";

import {TrackCall} from "../shared/types";
import {unwrapExpression} from "../shared/utils";

const DEFAULT_NAMES: ReadonlySet<string> = new Set(["event"]);

/**
 * Detects a JSX `event="literal"` / `event={expr}` attribute - the same
 * declarative-tracking convention the Vue/Svelte/Astro/Angular CLI plugins
 * already use for their own templates, recognized on any tag (plain
 * elements and components alike). No plugin or preprocessing is needed for
 * React: JSX is already part of the TypeScript AST the core walks natively,
 * so this is a plain node-kind check alongside the existing CallExpression
 * sink detection, not a separate virtual-module bridge.
 *
 * Reported through the exact same `TrackCall` shape as a real track() call:
 * a literal value resolves directly, and a dynamic expression is resolved
 * through the same checker-based pipeline as any other TS expression,
 * falling back to a dynamic occurrence (not silently dropped) when it
 * doesn't resolve to a literal.
 */
/**
 * The values an attribute takes inside a spread written in place: `{...{ "data-track": x }}`,
 * `{...(cond ? { "data-track": x } : {})}`, `{...(cond && { event: x })}`.
 */
function spreadValues(expression: ts.Expression, names: ReadonlySet<string>): ts.Expression[] {
  const e = unwrapExpression(expression);
  if (ts.isConditionalExpression(e)) return [...spreadValues(e.whenTrue, names), ...spreadValues(e.whenFalse, names)];
  if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken || e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
    return [...spreadValues(e.left, names), ...spreadValues(e.right, names)];
  }
  if (!ts.isObjectLiteralExpression(e)) return [];
  return e.properties.flatMap((p) => {
    const key = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
    if (key === undefined || !names.has(key)) return [];
    if (ts.isPropertyAssignment(p)) return [p.initializer];
    return ts.isShorthandPropertyAssignment(p) ? [p.name] : [];
  });
}

export function detectJsxEventAttribute(node: ts.Node, names: ReadonlySet<string> = DEFAULT_NAMES): TrackCall | null {
  if (ts.isJsxSpreadAttribute(node)) {
    const values = spreadValues(node.expression, names);
    return values.length === 0 ? null : {
      node,
      sourceFile: node.getSourceFile(),
      trackedArguments: values,
      calleeText: node.parent.parent.tagName.getText(),
    };
  }
  if (!ts.isJsxAttribute(node)) {
    return null;
  }
  // `event` is an identifier; `data-track` is one too in JSX, and `analytics:event` is a namespaced name
  const name = ts.isIdentifier(node.name) ? node.name.text : ts.isJsxNamespacedName(node.name) ? `${node.name.namespace.text}:${node.name.name.text}` : undefined;
  if (name === undefined || !names.has(name)) {
    return null;
  }

  const initializer = node.initializer;
  if (!initializer) {
    // Boolean shorthand `<Button event />` - no name to extract, same as
    // the other plugins' own boolean-shorthand `event` handling.
    return null;
  }

  let value: ts.Expression;
  if (ts.isStringLiteral(initializer)) {
    // event="literal"
    value = initializer;
  } else if (ts.isJsxExpression(initializer)) {
    // event={expr} - an empty event={} has no expression to extract.
    if (!initializer.expression) {
      return null;
    }
    value = initializer.expression;
  } else {
    return null;
  }

  return {
    node,
    sourceFile: node.getSourceFile(),
    trackedArguments: [value],
    calleeText: node.parent.parent.tagName.getText(),
  };
}
