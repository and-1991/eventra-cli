import ts from "typescript";

import {unwrapExpression} from "../shared/utils";
import {objectLiteralOf, objectPropertyValue} from "../shared/objectLiteral";
import {FileSemanticIndex, TrackCall} from "../shared/types";
import {TrackSink, WrapperSemanticInfo} from "../shared/propagation";
import {detectTrackSink} from "./sinkDetector";
import {isEventraSdkIdentityCall, trackCallMayPassUser} from "../sdk/isEventraTrackCall";
import {detectJsxEventAttribute} from "./jsxEventAttribute";
import {analyzeWrapperPropagation} from "./analyzer/propagationAnalyzer";
import {componentClassOfRender} from "../symbols/classComponent";
import {WrapperRegistry} from "../symbols/wrapperRegistry";
import type { PluginRegistry } from "../../plugin/registry";

export function scanSource(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  wrapperRegistry: WrapperRegistry,
  plugins: PluginRegistry,
): FileSemanticIndex {
  const sinks: TrackSink[] = [];
  const wrappers: WrapperSemanticInfo[] = [];
  const trackCalls: TrackCall[] = [];
  const functions: ts.FunctionLikeDeclaration[] = [];
  let identityCalls = 0;
  let sdkTrackCalls = 0;
  let sdkTrackCallsWithUser = 0;

  // Walked with an explicit stack: a long `"a" + "a" + ...` chain nests thousands of levels deep, and a
  // recursive walk overflowed the call stack and aborted the whole scan.
  function inspect(node: ts.Node): boolean {
    // imports/exports are irrelevant
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      return false;
    }
    // function collection
    if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) {
      functions.push(node);
    }
    // sink detection
    if (ts.isCallExpression(node)) {
      const sink = detectTrackSink(node, checker, plugins);
      // Stryker disable next-line LogicalOperator: equivalent, a track() sink is never an identify()/withUser() call
      if (!sink && isEventraSdkIdentityCall(node, checker)) {
        identityCalls++;
      }
      // the SDK's detector already resolved the receiver: no second type walk here
      if (sink?.eventraSdk) {
        sdkTrackCalls++;
        if (trackCallMayPassUser(node)) sdkTrackCallsWithUser++;
      }
      if (sink) {
        sinks.push(sink);
        const trackedArguments = sink.trackedArguments.map(tracked => {
            const argument = node.arguments[tracked.index];
            if (!argument) {
              return undefined;
            }
            // track({
            //   event: name
            // })
            // track({ event: name }), and down a dotted path: metadata({ track: { event: name } })
            // the first level must be written in place (the rule matched on it); deeper ones may be a `const` object
            let current: ts.Expression = argument;
            for (const [depth, segment] of tracked.propertyPath.entries()) {
              const literal = depth === 0 ? unwrapExpression(current) : objectLiteralOf(current, checker);
              if (!literal || !ts.isObjectLiteralExpression(literal)) break;
              const value = objectPropertyValue(literal, segment, checker);
              if (!value) break;
              // track({ event }): the name stands for the variable
              current = value;
            }
            // track(name)
            return current;
          },
        ).filter((value): value is ts.Expression => {
            return Boolean(value);
          },
        );
        trackCalls.push({
          node,
          sourceFile: source,
          trackedArguments,
          calleeText: node.expression.getText(source),
        });
      }
    }
    // JSX `event="..."`/`event={expr}` attribute detection (React/JSX files
    // only - a plain .ts/.js file never contains a JsxAttribute node).
    const jsxEventAttribute = detectJsxEventAttribute(node, plugins.getEventAttributes());
    if (jsxEventAttribute) {
      trackCalls.push(jsxEventAttribute);
    }
    return true;
  }

  const stack: ts.Node[] = [source];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!inspect(node)) continue;
    const children: ts.Node[] = [];
    ts.forEachChild(node, (child) => {
      children.push(child);
    });
    // children are visited in source order, as the recursive walk did
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }

  // semantic wrapper analysis
  for (const fn of functions) {
    if (!fn.body) {
      continue;
    }
    // the render() of a class component reads the props in every method of the class, not only its own body
    const scope: ts.Node = componentClassOfRender(fn) ?? fn;
    const localSinks = sinks.filter(sink => {
        let current: ts.Node | undefined = sink.call;
        while (current) {
          if (current === scope) {
            return true;
          }
          current = current.parent;
        }
        return false;
      },
    );
    const wrapper =
      plugins.detectWrapper({ fn, checker, sinks: localSinks }) ??
      analyzeWrapperPropagation(fn, checker, localSinks);
    if (!wrapper) {
      continue;
    }
    wrappers.push(wrapper);
    wrapperRegistry.set(wrapper);
  }
  return {
    fileName: source.fileName,
    sourceFile: source,
    sinks,
    trackCalls,
    wrappers,
    functions,
    identity: { identityCalls, trackCalls: sdkTrackCalls, trackCallsWithUser: sdkTrackCallsWithUser },
  };
}
