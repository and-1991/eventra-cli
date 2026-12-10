import ts from "typescript";

import {resolveExportedSymbol} from "./exportResolver";
import {memberOfDeclaredType} from "../shared/declaredType";
import {ResolvedCallCache} from "../cache/resolvedCallCache";
import {ResolvedExportCache} from "../cache/resolvedExportCache";
import {unwrapExpression} from "../shared/utils";
import {renderMethodOf} from "../symbols/classComponent";
import {getValueSymbol, hookMemoValue, hookProvidedFunction, unwrapComponentWrapper, unwrapHookCallback} from "../symbols/symbolUtils";

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

/** `return expr` statements of a function body, not looking into functions nested in it. */
function returnedExpressions(fn: ts.FunctionLikeDeclaration): ts.Expression[] {
  if (!fn.body) {
    return [];
  }
  if (!ts.isBlock(fn.body)) {
    return [fn.body];
  }
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) {
      return;
    }
    if (ts.isReturnStatement(node) && node.expression) {
      found.push(node.expression);
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return found;
}

const MAX_RETURN_HOPS = 4;

/**
 * The function a call hands back: `useTracker()` for `function useTracker() { return (n) => t.track(n) }`,
 * where the returned value is a function expression or a name bound to one.
 */
function resolveReturnedFunction(call: ts.CallExpression, checker: ts.TypeChecker, callCache: ResolvedCallCache, exportCache: ResolvedExportCache, hops: number): ts.FunctionLikeDeclaration | null {
  if (hops > MAX_RETURN_HOPS) {
    return null;
  }
  const factory = resolveFunctionFromCall(call.expression, checker, callCache, exportCache, hops + 1);
  if (!factory) {
    return null;
  }
  for (const returned of returnedExpressions(factory)) {
    const value = unwrapHookCallback(returned);
    if (isFunctionLike(value)) {
      return value;
    }
    if (ts.isIdentifier(value)) {
      for (const next of checker.getSymbolAtLocation(value)?.getDeclarations() ?? []) {
        const resolved = resolveDeclaration(next, checker);
        if (resolved) {
          return resolved;
        }
      }
    }
  }
  return null;
}

/**
 * The object literal an expression stands for: itself, the value a `useMemo` factory returns, or a name bound to one.
 * Read from the code, so it works when the types behind a hook (`react` not installed) are lost.
 */
function objectLiteralOf(expression: ts.Expression, checker: ts.TypeChecker, hops = 0): ts.ObjectLiteralExpression | null {
  if (hops > MAX_RETURN_HOPS) {
    return null;
  }
  const value = unwrapExpression(expression);
  if (ts.isObjectLiteralExpression(value)) {
    return value;
  }
  const memoValue = hookMemoValue(value);
  if (memoValue) {
    return objectLiteralOf(memoValue, checker, hops + 1);
  }
  if (ts.isIdentifier(value)) {
    for (const declaration of checker.getSymbolAtLocation(value)?.getDeclarations() ?? []) {
      const literal = ts.isVariableDeclaration(declaration) && declaration.initializer ? objectLiteralOf(declaration.initializer, checker, hops + 1) : null;
      if (literal) {
        return literal;
      }
    }
  }
  return null;
}

/** The call an expression is the result of: the call itself, or a name set from one (`const api = useApi()`). */
function callBehind(expression: ts.Expression, checker: ts.TypeChecker): ts.CallExpression | null {
  const value = unwrapExpression(expression);
  if (ts.isCallExpression(value)) {
    return value;
  }
  if (ts.isIdentifier(value)) {
    for (const declaration of checker.getSymbolAtLocation(value)?.getDeclarations() ?? []) {
      const init = ts.isVariableDeclaration(declaration) && declaration.initializer ? unwrapExpression(declaration.initializer) : undefined;
      if (init && ts.isCallExpression(init)) {
        return init;
      }
    }
  }
  return null;
}

/**
 * `useTrack().track`, `const api = useTrack(); api.track` and `const { track } = useTrack()`: the member `name` of the
 * object a hook or factory returns, read from the returned object literal.
 */
function resolveMemberOfResult(receiver: ts.Expression, name: string, checker: ts.TypeChecker, callCache: ResolvedCallCache, exportCache: ResolvedExportCache, hops: number): ts.FunctionLikeDeclaration | null {
  const call = callBehind(receiver, checker);
  const factory = call && hops <= MAX_RETURN_HOPS ? resolveFunctionFromCall(call.expression, checker, callCache, exportCache, hops + 1) : null;
  for (const returned of factory ? returnedExpressions(factory) : []) {
    // `function useOuter() { return useAnalytics(); }`: the member of the object the inner call returns
    const inner = ts.isCallExpression(unwrapExpression(returned))
      ? resolveMemberOfResult(returned, name, checker, callCache, exportCache, hops + 1)
      : null;
    if (inner) {
      return inner;
    }
    // Stryker disable next-line ArrayDeclaration: equivalent, a fallback entry is never a property assignment
    for (const property of objectLiteralOf(returned, checker)?.properties ?? []) {
      const isMember = ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property) || ts.isMethodDeclaration(property);
      if (isMember && ts.isIdentifier(property.name) && property.name.text === name) {
        const resolved = resolveDeclaration(property, checker);
        if (resolved) {
          return resolved;
        }
      }
    }
  }
  return null;
}

/** `const { track } = useTrack()` / `const { track: send } = useTrack()`: the member the binding takes from a call result. */
function resolveBinding(declaration: ts.BindingElement, checker: ts.TypeChecker, callCache: ResolvedCallCache, exportCache: ResolvedExportCache, hops: number): ts.FunctionLikeDeclaration | null {
  const pattern = declaration.parent;
  const holder = pattern.parent;
  const member = declaration.propertyName ?? declaration.name;
  if (!ts.isObjectBindingPattern(pattern) || !ts.isVariableDeclaration(holder) || !holder.initializer || !ts.isIdentifier(member)) {
    return null;
  }
  return resolveMemberOfResult(holder.initializer, member.text, checker, callCache, exportCache, hops);
}

function resolveDeclaration(declaration: ts.Declaration, checker: ts.TypeChecker): ts.FunctionLikeDeclaration | null {
  // class Button extends Component { render() {} }: <Button /> renders it, so its props reach render()
  if (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) {
    return renderMethodOf(declaration);
  }
  // function foo() {}
  if (isFunctionLike(declaration)) {
    return declaration;
  }
  // class field = (() => {}) as Fn / { track: (() => {}) as Fn }: the function behind any cast
  const raw = (declaration as { readonly initializer?: ts.Expression }).initializer;
  const initializer = raw && unwrapExpression(raw);
  // const foo = useCallback((n) => ..., []) / useMemo(() => (n) => ..., []): the function the hook hands back
  const provided = ts.isVariableDeclaration(declaration) && declaration.initializer ? hookProvidedFunction(declaration.initializer) : null;
  if (provided) {
    return provided;
  }
  // const foo = () => {} / const Button = memo(() => {}) / forwardRef((props, ref) => {}), behind any cast
  if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
    const component = unwrapComponentWrapper(declaration.initializer);
    if (component) {
      return component;
    }
  }
  // class field = () => {}
  // Stryker disable next-line LogicalOperator: equivalent, a function initializer of any other declaration is the function it holds too
  if (ts.isPropertyDeclaration(declaration) && initializer && isFunctionLike(initializer)) {
    return initializer;
  }
  // { trackFeature() {} }
  // Stryker disable next-line LogicalOperator: equivalent, as above
  if (ts.isPropertyAssignment(declaration) && initializer && isFunctionLike(initializer)) {
    return initializer;
  }
  // { track: useCallback((n) => ..., []) }: a member that holds the function a hook hands back
  const providedMember = ts.isPropertyAssignment(declaration) ? hookProvidedFunction(declaration.initializer) : null;
  if (providedMember) {
    return providedMember;
  }
  // `return { capture }` / `return { capture: capture }`: a hook or factory that hands back functions
  // it defined, so `analytics.capture(...)` is a call of the `capture` declared next to the return
  const target = ts.isShorthandPropertyAssignment(declaration)
    ? checker.getShorthandAssignmentValueSymbol(declaration)
    : ts.isPropertyAssignment(declaration) && ts.isIdentifier(declaration.initializer)
      ? checker.getSymbolAtLocation(declaration.initializer)
      : undefined;
  // the target is a variable, never another property, so this does not recurse into a cycle
  for (const next of target?.getDeclarations() ?? []) {
    const resolved = resolveDeclaration(next, checker);
    if (resolved) {
      return resolved;
    }
  }
  return null;
}

function getExpressionSymbol(expression: ts.Expression, checker: ts.TypeChecker): ts.Symbol | undefined {
  // analytics.track(): from the declared type of `analytics` when that settles it, which skips a flow analysis per call
  if (ts.isPropertyAccessExpression(expression,)) {
    return memberOfDeclaredType(expression.expression, expression.name.text, checker) ?? checker.getSymbolAtLocation(expression.name);
  }
  // analytics?.track()
  // A PropertyAccessChain has the exact same SyntaxKind (PropertyAccessExpression)
  // as a plain property access - the "chain" distinction is purely a flag
  // (NodeFlags.OptionalChain) on the same node kind, not a separate kind. The
  // isPropertyAccessExpression check above already matches (and returns for)
  // every property-access-chain node, so this branch can never be reached.
  /* v8 ignore next 3 */
  if (ts.isPropertyAccessChain(expression)) {
    return checker.getSymbolAtLocation(expression.name);
  }
  // analytics["track"]()
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression) {
    return checker.getSymbolAtLocation(expression.argumentExpression);
  }
  // track(), and `capture` in `{ capture }`, which stands for the variable, not for the property it makes
  return ts.isIdentifier(expression) ? getValueSymbol(expression, checker) : checker.getSymbolAtLocation(expression);
}

export function resolveFunctionFromCall(expression: ts.Expression, checker: ts.TypeChecker, callCache: ResolvedCallCache, exportCache: ResolvedExportCache, hops = 0): ts.FunctionLikeDeclaration | null {
  // useTracker()("x"), and `(helper as any)(capture)`: the function behind a cast
  const callee = unwrapExpression(expression);
  if (callee !== expression) {
    return resolveFunctionFromCall(callee, checker, callCache, exportCache, hops);
  }
  if (ts.isCallExpression(callee)) {
    return resolveReturnedFunction(callee, checker, callCache, exportCache, hops);
  }
  // `useTrack().track(...)` / `const api = useTrack(); api.track(...)`: the member of the object the call returns, read
  // from the code. Before the symbol: when the hook declares its result type (`useAnalytics(): Analytics`), the symbol
  // is the interface member, which has no body, and the type alone does not lead to the function.
  const access = ts.isPropertyAccessExpression(expression) ? expression : null;
  const member = access && resolveMemberOfResult(access.expression, access.name.text, checker, callCache, exportCache, hops);
  if (member) {
    return member;
  }
  let symbol = getExpressionSymbol(expression, checker);
  if (!symbol) {
    return null;
  }
  // export unwrap
  symbol = resolveExportedSymbol(symbol, checker, exportCache) ?? symbol;
  // alias unwrap
  if (symbol.flags & ts.SymbolFlags.Alias) {
    symbol = checker.getAliasedSymbol(symbol);
  }
  // cache
  const cached = callCache.get(symbol);
  if (cached !== undefined) {
    return cached;
  }
  // declaration resolution
  const declarations = symbol.getDeclarations() ?? [];
  for (const declaration of declarations) {
    // const track = useTracker(); track("x") / const track = useTracker() as Fn
    const initializer = ts.isVariableDeclaration(declaration) && declaration.initializer ? unwrapExpression(declaration.initializer) : undefined;
    const resolved = resolveDeclaration(declaration, checker) ?? (
      initializer && ts.isCallExpression(initializer)
        ? resolveReturnedFunction(initializer, checker, callCache, exportCache, hops)
        : ts.isBindingElement(declaration)
          ? resolveBinding(declaration, checker, callCache, exportCache, hops)
          // `const f: any = helper` / `const f = api.send`: another name for a function, whatever type is written
          : initializer && (ts.isIdentifier(initializer) || ts.isPropertyAccessExpression(initializer)) && hops < MAX_RETURN_HOPS
            ? resolveFunctionFromCall(initializer, checker, callCache, exportCache, hops + 1)
            : null
    );
    if (!resolved) {
      continue;
    }
    callCache.set(symbol, resolved);
    return resolved;
  }
  // fallback:
  // type signatures

  const type = checker.getTypeOfSymbolAtLocation(symbol, declarations[0] ?? expression);
  const signatures = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
  for (const signature of signatures) {
    const declaration = signature.declaration;
    if (declaration && isFunctionLike(declaration)) {
      callCache.set(symbol, declaration);
      return declaration;
    }
  }
  // unresolved
  callCache.set(symbol, null);
  return null;
}
