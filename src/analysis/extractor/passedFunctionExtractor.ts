import ts from "typescript";

import {resolveFunctionFromCall} from "../resolver/callResolver";
import {WrapperRegistry} from "../symbols/wrapperRegistry";
import {getValueSymbol} from "../symbols/symbolUtils";
import {ResolvedCallCache} from "../cache/resolvedCallCache";
import {ResolvedExportCache} from "../cache/resolvedExportCache";
import {EvaluationCache} from "../cache/evaluationCache";
import {ReturnPropagationCache} from "../cache/returnPropagationCache";
import {DynamicOccurrence, RejectedName, recordDynamicOccurrence} from "../shared/dynamicOccurrence";
import {objectLiteralOf, objectPropertyValue} from "../shared/objectLiteral";
import {WrapperSemanticInfo} from "../shared/propagation";
import {argumentIndexOf, callSiteArgument, callSiteExpression, WrapperCallSite} from "../shared/callSite";
import {unwrapExpression} from "../shared/utils";
import {extractPropagation} from "./propagationExtractor";

/**
 * A tracking function handed to another function as a value: `handleMetric(capture, size)`,
 * `download({ capture })`, or a callback prop the component calls with it
 * (`<DeleteButton captureOpen={(capture) => capture("x")} />`, where `DeleteButton` calls `captureOpen(capture)`).
 *
 * Wrapper detection follows the event name from the caller into the function. Here the name is written inside the
 * function and only the function that sends it comes from the caller, so a call of the parameter is a call of the
 * wrapper it was given. Read from the code, so it works when the types that would tie the parameter to the wrapper
 * (`ReturnType<typeof useCapture>` with `react` not installed, or a type written by hand) are lost.
 *
 * Followed from every call of the file being read; a name that is not known is reported at that call, the place in
 * this file where the tracker is given, the way a wrapper call is.
 */

// Functions handed on more than this many times are not followed: real code hands a tracker on once or twice.
export const MAX_PASSED_DEPTH = 4;
// A name bound to a name bound to ...: a few renames, never a cycle (a function on the path is not entered again).
const MAX_RENAMES = 8;

type Bindings = Map<ts.Symbol, ts.Expression>;
type FunctionWithBody = ts.FunctionLikeDeclaration & { readonly body: ts.Node };

export interface PassedFunctionContext {
  readonly checker: ts.TypeChecker;
  readonly registry: WrapperRegistry;
  readonly callCache: ResolvedCallCache;
  readonly returnCache: ReturnPropagationCache;
  readonly evaluationCache: EvaluationCache;
  readonly exportCache: ResolvedExportCache;
  readonly events: Set<string>;
  readonly dynamicOccurrences: DynamicOccurrence[];
  readonly rejectedNames: RejectedName[];
}

const isFunctionValue = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

// the calls of a function never change during one extraction, and a component is rendered from many places
const callsCache = new WeakMap<ts.FunctionLikeDeclaration, ts.CallExpression[]>();

/** Every call inside `fn`, nested functions included (a handler calls the tracker as often as the body does). */
function callsWithin(fn: FunctionWithBody): ts.CallExpression[] {
  const cached = callsCache.get(fn);
  // Stryker disable next-line ConditionalExpression: equivalent, the cache only saves walking the same body again
  if (cached) return cached;
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  callsCache.set(fn, calls);
  return calls;
}

/**
 * What an expression stands for once the parameters known from further out are put in: `capture` for a parameter
 * given `capture`, `options.capture` for a parameter given `{ capture }`. The expression itself when nothing is bound.
 */
function substitute(expression: ts.Expression, bindings: Bindings, checker: ts.TypeChecker, renames = 0): ts.Expression {
  const current = unwrapExpression(expression);
  // Stryker disable next-line all: defensive, bindings never form a cycle (see MAX_RENAMES)
  if (renames >= MAX_RENAMES) return current;
  if (ts.isIdentifier(current)) {
    const symbol = getValueSymbol(current, checker);
    const bound = symbol && bindings.get(symbol);
    // Stryker disable next-line ArithmeticOperator: defensive, as above
    return bound ? substitute(bound, bindings, checker, renames + 1) : current;
  }
  if (ts.isPropertyAccessExpression(current)) {
    // Stryker disable next-line ArithmeticOperator: defensive, as above
    const owner = substitute(current.expression, bindings, checker, renames + 1);
    // Stryker disable next-line ConditionalExpression: equivalent, a member of an object nothing was given for resolves the same way through the ordinary resolution
    if (owner === unwrapExpression(current.expression)) return current;
    const literal = objectLiteralOf(owner, checker);
    const member = literal && objectPropertyValue(literal, current.name.text, checker);
    // Stryker disable next-line ArithmeticOperator: defensive, as above
    return member ? substitute(member, bindings, checker, renames + 1) : current;
  }
  return current;
}

/** The function a value is: a function written in place, or what a name, member or call resolves to. */
function functionOf(value: ts.Expression, context: PassedFunctionContext): ts.FunctionLikeDeclaration | null {
  return isFunctionValue(value) ? value : resolveFunctionFromCall(value, context.checker, context.callCache, context.exportCache);
}

// Stryker disable all: a pre-filter that only saves reading bodies; without it the same calls are found, since a call
// of a parameter that holds no function resolves to nothing and a value handed on is checked again further in
/** Whether a value given at a call is a function, or an object the analysis can see with a function among its members. */
function holdsFunction(value: ts.Expression, bindings: Bindings, context: PassedFunctionContext): boolean {
  if (functionOf(value, context)) return true;
  const literal = objectLiteralOf(value, context.checker);
  return (literal?.properties ?? []).some((property) => {
    const member = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : null;
    return member !== null && functionOf(substitute(member, bindings, context.checker), context) !== null;
  });
}

/** Whether a value is a tracking function the analysis knows (a wrapper), or an object it can see holding one. */
function holdsTracker(value: ts.Expression, bindings: Bindings, context: PassedFunctionContext): boolean {
  const isTracker = (candidate: ts.Expression): boolean => {
    const fn = functionOf(candidate, context);
    return fn !== null && context.registry.get(fn) !== undefined;
  };
  if (isTracker(value)) return true;
  const literal = objectLiteralOf(value, context.checker);
  return (literal?.properties ?? []).some((property) => {
    const member = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : null;
    return member !== null && isTracker(substitute(member, bindings, context.checker));
  });
}

/** Whether an argument carries a value bound from further out: the name itself, or a member of an object written in place. */
function carriesBound(argument: ts.Expression, bindings: Bindings, checker: ts.TypeChecker): boolean {
  const value = unwrapExpression(argument);
  if (ts.isObjectLiteralExpression(value)) {
    return value.properties.some((property) =>
      (ts.isShorthandPropertyAssignment(property) && carriesBound(property.name, bindings, checker)) ||
      (ts.isPropertyAssignment(property) && carriesBound(property.initializer, bindings, checker)));
  }
  return substitute(value, bindings, checker) !== value;
}
// Stryker restore all

/**
 * The parameters of `fn` given a value at `site`, on top of the ones already known. A plain parameter takes the
 * argument; `{ capture }` and `{ capture: send }` take the member of an object the analysis can see. A rest element
 * (`{ ...rest }`), a nested pattern, a computed key and an array pattern take nothing.
 */
function bindParameters(fn: ts.FunctionLikeDeclaration, site: WrapperCallSite, outer: Bindings, checker: ts.TypeChecker): Bindings {
  const bindings: Bindings = new Map(outer);
  for (const parameter of fn.parameters) {
    const argument = callSiteArgument(site, argumentIndexOf(fn, parameter));
    if (!argument) continue;
    if (ts.isIdentifier(parameter.name)) {
      // the binder gives every parameter name a symbol
      bindings.set(checker.getSymbolAtLocation(parameter.name)!, argument);
      continue;
    }
    if (!ts.isObjectBindingPattern(parameter.name)) continue;
    const literal = objectLiteralOf(substitute(argument, outer, checker), checker);
    for (const element of literal ? parameter.name.elements : []) {
      const key = element.propertyName ?? element.name;
      // Stryker disable next-line ConditionalExpression: equivalent, a computed key has no text, so no member is found for it
      if (element.dotDotDotToken || !(ts.isIdentifier(key) || ts.isStringLiteral(key))) continue;
      const member = objectPropertyValue(literal!, key.text, checker);
      // a nested pattern (`{ a: { capture } }`) has no symbol of its own
      const symbol = checker.getSymbolAtLocation(element.name);
      if (member && symbol) bindings.set(symbol, member);
    }
  }
  return bindings;
}

/** A call of a parameter that was given a wrapper is a call of that wrapper: read its names like any wrapper call. */
function extractWrapperCall(call: ts.CallExpression, wrapper: WrapperSemanticInfo, bindings: Bindings, origin: WrapperCallSite, context: PassedFunctionContext): void {
  // a call the ordinary extraction already reads as a wrapper call (the types tie it to the wrapper) is left to it
  const direct = resolveFunctionFromCall(call.expression, context.checker, context.callCache, context.exportCache);
  if (direct && context.registry.get(direct)) return;
  for (const propagation of wrapper.propagations) {
    extractPropagation(propagation, call, "direct", context.checker, context.evaluationCache, context.callCache, context.returnCache, context.exportCache, context.events, context.dynamicOccurrences, context.rejectedNames, bindings, origin);
  }
}

function follow(site: WrapperCallSite, fn: ts.FunctionLikeDeclaration, outer: Bindings, depth: number, path: Set<ts.FunctionLikeDeclaration>, origin: WrapperCallSite, context: PassedFunctionContext): void {
  if (!fn.body || path.has(fn)) return;
  const bindings = bindParameters(fn, site, outer, context.checker);
  // Stryker disable next-line all: the pre-filter, see holdsFunction
  if (![...bindings].filter(([symbol]) => !outer.has(symbol)).some(([, value]) => holdsFunction(substitute(value, bindings, context.checker), bindings, context))) return;
  if (depth > MAX_PASSED_DEPTH) {
    // not followed further: said at the call in this file that hands the tracker over, once per such call. Only for
    // a tracking function: callbacks and other functions are handed on through long chains all the time
    if (![...bindings].filter(([symbol]) => !outer.has(symbol)).some(([, value]) => holdsTracker(substitute(value, bindings, context.checker), bindings, context))) return;
    const callee = callSiteExpression(origin)!;
    const at = origin.getSourceFile();
    const line = ts.getLineAndCharacterOfPosition(at, origin.getStart(at)).line + 1;
    if (!context.dynamicOccurrences.some((o) => o.cause === "depth" && o.fileName === at.fileName && o.line === line)) {
      recordDynamicOccurrence(origin, callee.getText(), [], context.dynamicOccurrences, {kind: "unresolved", cause: "depth"});
    }
    return;
  }
  path.add(fn);
  try {
    for (const call of callsWithin(fn as FunctionWithBody)) {
      const callee = unwrapExpression(call.expression);
      const passed = substitute(callee, bindings, context.checker);
      // Stryker disable next-line ConditionalExpression: equivalent, a callee nothing was given for resolves to the same function the hand-on branch below follows
      if (passed !== callee) {
        // `capture("x")` where `capture` was given: the wrapper itself, or a function that is called in its turn
        const target = functionOf(passed, context);
        const wrapper = target && context.registry.get(target);
        if (wrapper) extractWrapperCall(call, wrapper, bindings, origin, context);
        else if (target) follow(call, target, bindings, depth + 1, path, origin, context);
        continue;
      }
      // `inner(capture, "x")`: the function given here is handed on to another function
      // Stryker disable next-line ConditionalExpression: the pre-filter, see holdsFunction
      if (call.arguments.some((argument) => carriesBound(argument, bindings, context.checker))) {
        const next = resolveFunctionFromCall(call.expression, context.checker, context.callCache, context.exportCache);
        if (next) follow(call, next, bindings, depth + 1, path, origin, context);
      }
    }
  } finally {
    path.delete(fn);
  }
}

/**
 * Entry point, for every call and JSX element of a file: when the function called is defined in the project, follow
 * the functions given to it. A wrapper is followed too: it may forward a name and be given a tracker at the same time.
 */
export function extractPassedFunctionEvents(site: WrapperCallSite, context: PassedFunctionContext): void {
  // Stryker disable next-line ConditionalExpression: the pre-filter, a call with no arguments gives no function
  if (ts.isCallExpression(site) && site.arguments.length === 0) return;
  const callee = callSiteExpression(site);
  const fn = callee && resolveFunctionFromCall(callee, context.checker, context.callCache, context.exportCache);
  if (fn) follow(site, fn, new Map(), 0, new Set(), site, context);
}
