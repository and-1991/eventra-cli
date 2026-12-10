import ts from "typescript";

import {resolveFunctionFromCall} from "../resolver/callResolver";
import {resolveNodeValue} from "../resolver/resolver";
import {createEvaluationContext} from "../shared/evaluationContext";
import {WrapperRegistry} from "../symbols/wrapperRegistry";
import {WrapperPropagation} from "../shared/propagation";
import {ResolvedCallCache} from "../cache/resolvedCallCache";
import {ResolvedExportCache} from "../cache/resolvedExportCache";
import {EvaluationCache} from "../cache/evaluationCache";
import {ReturnPropagationCache} from "../cache/returnPropagationCache";
import {getValueSymbol} from "../symbols/symbolUtils";
import {unwrapExpression} from "../shared/utils";
import {eventNameRejection, normalizeEventName} from "../shared/eventValidation";
import {DynamicOccurrence, RejectedName, recordDynamicOccurrence, recordRejectedName} from "../shared/dynamicOccurrence";
import {arrayElementOf, objectLiteralOf, objectPropertyValue} from "../shared/objectLiteral";
import {CallForm, callSiteArgumentFor, callSiteExpression, callThrough, WrapperCallSite} from "../shared/callSite";

function resolveObjectPath(expression: ts.Expression, path: readonly string[], checker: ts.TypeChecker): ts.Expression | null {
  let current: ts.Expression = expression;
  for (const segment of path) {
    // `function track([event])` / `rest[0]`: a place in an array the caller passes
    const element = /^\d+$/.test(segment) ? arrayElementOf(current, Number(segment), checker) : null;
    if (element) {
      current = element;
      continue;
    }
    const literal = objectLiteralOf(current, checker);
    if (!literal) {
      return null;
    }
    const matched = objectPropertyValue(literal, segment, checker);
    if (!matched) {
      return null;
    }
    current = matched;
  }
  return current;
}

/**
 * Whether `path` cannot be read off `expression` because part of it is not visible (a variable with no known value, a
 * spread of one), as opposed to a literal that does not have it: a call that leaves out an optional member is fine.
 */
function pathUnknown(expression: ts.Expression, path: readonly string[], checker: ts.TypeChecker): boolean {
  let current: ts.Expression = expression;
  for (const segment of path) {
    const index = /^\d+$/.test(segment) ? Number(segment) : null;
    const element = index === null ? null : arrayElementOf(current, index, checker);
    if (element) {
      current = element;
      continue;
    }
    const value = unwrapExpression(current);
    if (ts.isArrayLiteralExpression(value)) {
      // a spread or a hole up to the place hides it; a short literal, or a key an array does not have, is just missing
      return index !== null && value.elements.slice(0, index + 1).some((item) => ts.isSpreadElement(item) || ts.isOmittedExpression(item));
    }
    // a string, a number, `null`: a plain value has no members to look into
    if (ts.isLiteralExpression(value) || value.kind === ts.SyntaxKind.NullKeyword || value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword) {
      return false;
    }
    const literal = objectLiteralOf(current, checker);
    if (!literal) {
      return true;
    }
    const matched = objectPropertyValue(literal, segment, checker);
    if (!matched) {
      return literal.properties.some(ts.isSpreadAssignment);
    }
    current = matched;
  }
  return false;
}

/** A name the call passes inside something this scan cannot see into: listed as a dynamic name at the call. */
function reportUnreadable(call: WrapperCallSite, reportAt: WrapperCallSite, argument: ts.Expression, path: readonly string[], checker: ts.TypeChecker, outerBindings: ReadonlyMap<ts.Symbol, ts.Expression> | undefined, dynamicOccurrences: DynamicOccurrence[]): void {
  // a component is often given a spread of props it does not track; only a plain call is told about
  if (ts.isCallExpression(call) && pathUnknown(argument, path, checker)) {
    recordDynamicOccurrence(reportAt, callSiteExpression(reportAt)!.getText(), [], dynamicOccurrences, {expression: boundValue(argument, outerBindings, checker), checker});
  }
}

export function extractPropagationEvents(call: WrapperCallSite, checker: ts.TypeChecker, wrapperRegistry: WrapperRegistry, resolvedCallCache: ResolvedCallCache, returnPropagationCache: ReturnPropagationCache, evaluationCache: EvaluationCache, exportCache: ResolvedExportCache, events: Set<string>, visited: Set<ts.Signature>, dynamicOccurrences: DynamicOccurrence[], rejectedNames: RejectedName[]): void {
  const callee = callSiteExpression(call);
  let resolved = callee && resolveFunctionFromCall(callee, checker, resolvedCallCache, exportCache);
  let semantic = resolved ? wrapperRegistry.get(resolved) : undefined;
  let form: CallForm = "direct";
  if (!semantic) {
    // `trackWrapper.call(this, "x")` / `.apply(this, ["x"])` call the wrapper too; tried only when the call
    // itself is not a wrapper, so a wrapper that is a method named `call` keeps working as before
    const through = callThrough(call);
    if (!through) {
      return;
    }
    resolved = resolveFunctionFromCall(through.callee, checker, resolvedCallCache, exportCache);
    semantic = resolved ? wrapperRegistry.get(resolved) : undefined;
    form = through.form;
  }
  if (!resolved || !semantic) {
    return;
  }
  const signature = checker.getSignatureFromDeclaration(resolved);
  // resolveFunctionFromCall only ever returns a FunctionDeclaration,
  // MethodDeclaration, ArrowFunction, or FunctionExpression (verified: every
  // one of those kinds — including a bodyless ambient overload signature —
  // yields a signature from getSignatureFromDeclaration), so this guard has
  // no reachable failure case; it's defensive only.
  /* v8 ignore if */
  if (!signature) {
    return;
  }
  if (visited.has(signature)) {
    return;
  }
  visited.add(signature);
  try {
    for (const propagation of semantic.propagations) {
      // A component only ever receives props (an object), so a propagation that reads the
      // parameter as a whole (`name` rather than `props.name`) can't be satisfied by a JSX site.
      if (!ts.isCallExpression(call) && (propagation.sourceParameterIndex !== 0 || propagation.propertyPath.length === 0)) {
        continue;
      }
      extractPropagation(propagation, call, form, checker, evaluationCache, resolvedCallCache, returnPropagationCache, exportCache, events, dynamicOccurrences, rejectedNames);
    }
  } finally {
    visited.delete(signature);
  }
}

/**
 * A name given from further out stands for what was given (`send(capture, unknown)` makes `name` in `capture(name)`
 * the variable `unknown`), so the reason a name is not known is told about that value, not about the parameter.
 */
function boundValue(expression: ts.Expression, outerBindings: ReadonlyMap<ts.Symbol, ts.Expression> | undefined, checker: ts.TypeChecker): ts.Expression {
  let current = expression;
  // a few renames at most; a name bound to itself stops the loop
  // Stryker disable next-line all: defensive, bindings never form a cycle
  for (let renames = 0; renames < 8; renames++) {
    const value = unwrapExpression(current);
    const symbol = ts.isIdentifier(value) ? getValueSymbol(value, checker) : undefined;
    const bound = symbol && outerBindings?.get(symbol);
    // Stryker disable next-line ConditionalExpression: defensive, as above
    if (!bound || bound === current) break;
    current = bound;
  }
  return current;
}

/**
 * Reads the event names one wrapper call passes. `outerBindings` are the parameters of the functions around the call
 * that are known from a call further out (see `passedFunctionExtractor`), so a name forwarded through them resolves;
 * `reportAt` is that call, where a name that is not known or not accepted is reported.
 */
export function extractPropagation(propagation: WrapperPropagation, call: WrapperCallSite, form: CallForm, checker: ts.TypeChecker, evaluationCache: EvaluationCache, resolvedCallCache: ResolvedCallCache, returnPropagationCache: ReturnPropagationCache, exportCache: ResolvedExportCache, events: Set<string>, dynamicOccurrences: DynamicOccurrence[], rejectedNames: RejectedName[], outerBindings?: ReadonlyMap<ts.Symbol, ts.Expression>, reportAt: WrapperCallSite = call): void {
  // Call site can omit the argument and rely on the parameter's own default
  // value (`function f(event = "x") {}` called as `f()`) - that default is a
  // real static literal, so fall back to it instead of dropping the call site.
  const argument = callSiteArgumentFor(call, propagation.sourceParameterIndex, form) ?? propagation.sourceParameter.initializer;
  if (!argument) {
    return;
  }
  const context = createEvaluationContext();
  // Stryker disable next-line ArrayDeclaration: equivalent, an entry of the fallback is never a symbol any name is bound to
  for (const [symbol, value] of outerBindings ?? []) {
    context.parameterBindings.set(symbol, value);
  }
  let directTarget: ts.Expression | undefined;
  if (propagation.viaAlias) {
    // `const { track } = props; sdk.track(track)`: the sink's own node is a local, not the parameter,
    // so the value is whatever the call site passes at the path the alias reads
    const leaf = propagation.propertyPath.length === 0 ? argument : resolveObjectPath(argument, propagation.propertyPath, checker);
    if (!leaf) {
      reportUnreadable(call, reportAt, argument, propagation.propertyPath, checker, outerBindings, dynamicOccurrences);
      return;
    }
    directTarget = leaf;
  } else if (ts.isIdentifier(propagation.sourceParameter.name)) {
    // sourceParameter is a plain identifier (`function f(payload)`), so
    // propagation.targetNode — `payload`, `payload.event`, or any expression
    // a plugin builds from it (e.g. a template literal) — can resolve its own
    // propertyPath by evaluating targetNode with `payload` substituted for
    // the *raw*, un-narrowed call-site argument.
    const parameterSymbol = checker.getSymbolAtLocation(propagation.sourceParameter.name);
    // Every real ts.ParameterDeclaration identifier is bound to a symbol by
    // the TS binder (verified across ordinary functions, type-only function
    // types, interface call signatures, and ambient declarations), so
    // `parameterSymbol` is never undefined here; the guard is defensive only.
    /* v8 ignore else */
    if (parameterSymbol) {
      context.parameterBindings.set(parameterSymbol, argument);
    }
  } else {
    // sourceParameter is a destructuring pattern (`function f({ event })`),
    // which has no symbol of its own — `getSymbolAtLocation` on the pattern
    // returns nothing. Narrow to the leaf value ourselves via propertyPath,
    // then bind it to the destructured binding's own symbol (targetNode is
    // that binding's reference, e.g. `event` in `sdk.track(event)`).
    //
    // A rest tuple (`function f(...[event, props])`) is the same, except that a name in it is the argument
    // itself, so an empty path is the whole argument; a path inside an object pattern still needs a path.
    const wholeArgument = propagation.propertyPath.length === 0 && ts.isArrayBindingPattern(propagation.sourceParameter.name);
    if (propagation.propertyPath.length === 0 && !wholeArgument) {
      return;
    }
    const resolvedPath = wholeArgument ? argument : resolveObjectPath(argument, propagation.propertyPath, checker);
    if (!resolvedPath) {
      reportUnreadable(call, reportAt, argument, propagation.propertyPath, checker, outerBindings, dynamicOccurrences);
      return;
    }
    if (ts.isIdentifier(propagation.targetNode)) {
      const bindingSymbol = getValueSymbol(propagation.targetNode, checker);
      if (!bindingSymbol) {
        return;
      }
      context.parameterBindings.set(bindingSymbol, resolvedPath);
    } else if (ts.isPropertyAccessExpression(propagation.targetNode) || ts.isElementAccessExpression(propagation.targetNode)) {
      // `function f({ analytics }) { track(analytics.name) }`: propertyPath already walks the binding
      // AND the trailing property access (["analytics", "name"]), so resolvedPath is the leaf value.
      directTarget = resolvedPath;
    } else {
      return;
    }
  }
  const resolved = resolveNodeValue(directTarget ?? propagation.targetNode, checker, context, new Set(), evaluationCache, resolvedCallCache, returnPropagationCache, exportCache);
  for (const value of resolved.values) {
    const normalized = normalizeEventName(value);
    if (normalized) {
      events.add(normalized);
    } else {
      recordRejectedName(reportAt, callSiteExpression(reportAt)!.getText(), value, eventNameRejection(value)!, rejectedNames);
    }
  }
  if (resolved.dynamic) {
    // what the caller passes at the tracked place: that is where the name is, or is not, known
    // Stryker disable next-line ConditionalExpression: equivalent, an empty path resolves to the argument itself
    const passed = propagation.propertyPath.length === 0 ? argument : resolveObjectPath(argument, propagation.propertyPath, checker) ?? argument;
    recordDynamicOccurrence(reportAt, callSiteExpression(reportAt)!.getText(), resolved.values, dynamicOccurrences, {expression: boundValue(passed, outerBindings, checker), checker});
  }
}
