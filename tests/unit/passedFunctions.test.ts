import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { EventraEngine } from "../../src/core/EventraEngine";
import { EVENTRA_SDK_SHIM } from "../../src/analysis/sdk/eventraSdk";
import { normalizeConfig } from "../../src/config/config";
import { createPluginRegistry } from "../../src/plugin/loadPlugins";

const SDK_TYPES = "__eventra_sdk_types__.d.ts";
const CONFIG = normalizeConfig({ sinks: [{ preset: "posthog" }] });

async function scan(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-passed-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    const engine = new EventraEngine(root, await createPluginRegistry(CONFIG));
    engine.beginPreload();
    await engine.preloadFile(SDK_TYPES, EVENTRA_SDK_SHIM);
    const names: string[] = [SDK_TYPES];
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      await engine.preloadFile(abs, content);
      names.push(abs);
    }
    engine.endPreload();
    await engine.runFullAnalysis(names, CONFIG);
    return { events: engine.getAllEvents(), rejected: engine.getAllRejectedNames().map((o) => `${path.basename(o.fileName)}:${o.line}`), dynamic: engine.getAllDynamicOccurrences().filter((o) => o.kind !== "wrapper").map((o) => `${path.basename(o.fileName)}:${o.line}:${o.cause}`) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const eventsOf = async (files: Record<string, string>) => (await scan(files)).events;

// `react` is not installed, as in a fresh clone: types are lost, so the value has to be followed in the code
const DECL = `declare function useCallback<T>(fn: T, deps: unknown[]): T;\n`;
const HOOK = `import ph from "posthog-js";\n${DECL}
  export const useCapture = () => useCallback(function capture(eventName: string, props?: object) {
    return ph.capture(eventName, props);
  }, []);\n`;
// the parameter types are written by hand, so the type of `capture` says nothing about the wrapper
const FN = `type Fn = (event: string, props?: object) => void;\n`;

describe("a tracking function passed to another function", () => {
  it("follows it as a plain argument and as a member of an object argument", async () => {
    expect(
      await eventsOf({
        "hook.ts": HOOK,
        "helpers.ts": `${FN}
          export function handleMetric(capture: Fn, size: number) { if (size > 1) capture("json_viewer:slow_expand", { size }); }
          export async function download({ capture, id }: { capture: Fn; id: string }) { capture("session:download", { id }); }
          export function rowActions(options: { capture: Fn }) { return [() => options.capture("row:action")]; }
          export function renamed({ capture: send }: { capture: Fn }) { send("row:renamed"); }`,
        "use.ts": `import { useCapture } from "./hook";
          import { handleMetric, download, rowActions, renamed } from "./helpers";
          export function Viewer() {
            const capture = useCapture();
            handleMetric(capture, 5);
            void download({ capture, id: "1" });
            rowActions({ capture: capture });
            renamed({ capture });
          }`,
      }),
    ).toEqual(["json_viewer:slow_expand", "row:action", "row:renamed", "session:download"]);
  });

  it("follows the wrapper itself and a function passed on through a second function", async () => {
    expect(
      await eventsOf({
        "hook.ts": HOOK,
        "helpers.ts": `${FN}
          import ph from "posthog-js";
          export const direct = (n: string) => ph.capture(n);
          export function outer(capture: Fn) { inner(capture, "nested:inner"); }
          function inner(send: Fn, name: string) { send(name); }
          export function viaObject(deps: { capture: Fn }) { inner(deps.capture, "nested:object"); }`,
        "use.ts": `import { useCapture } from "./hook";
          import { direct, outer, viaObject } from "./helpers";
          ${FN}
          function call(fn: Fn) { fn("plain:direct"); }
          call(direct);
          const capture = useCapture();
          outer(capture);
          viaObject({ capture });`,
      }),
    ).toEqual(["nested:inner", "nested:object", "plain:direct"]);
  });

  it("follows a callback prop that the component calls with the tracking function, as Langfuse's DeleteButton does", async () => {
    expect(
      await eventsOf({
        "hook.ts": HOOK,
        "button.tsx": `import { useCapture } from "./hook";
          ${FN}
          type Props = { captureOpen: (capture: Fn, isTable: boolean) => void; label: string };
          export function DeleteButton({ captureOpen, label }: Props) {
            const capture = useCapture();
            return <button onClick={() => captureOpen(capture, true)}>{label}</button>;
          }
          export function Plain(props: Props) {
            const capture = useCapture();
            props.captureOpen(capture, false);
            return null;
          }
          export function Monitors() {
            return <>
              <DeleteButton label="x" captureOpen={(capture, isTable) => capture("monitors:delete_form_open", { isTable })} />
              <Plain label="y" captureOpen={(c) => c("plain:prop_object")} />
            </>;
          }`,
      }),
    ).toEqual(["monitors:delete_form_open", "plain:prop_object"]);
  });

  it("reads a name the outer call passes along, and reports one it cannot know at that call, once per call", async () => {
    const result = await scan({
      "hook.ts": HOOK,
      "use.ts": `import { useCapture } from "./hook";
        ${FN}
        function send(capture: Fn, name: string) { capture(name); }
        declare const unknown: string;
        declare const other: string;
        const capture = useCapture();
        send(capture, "forwarded:name");
        send(capture, unknown);
        send(capture, other);
        send(capture, "   ");`,
    });
    expect(result.events).toEqual(["forwarded:name"]);
    expect(result.dynamic).toEqual(["use.ts:9:variable", "use.ts:10:variable"]);
    expect(result.rejected).toEqual(["use.ts:11"]);
  });

  it("leaves a call the types already tie to the wrapper to the ordinary reading, so it is reported once", async () => {
    const result = await scan({
      "hook.ts": HOOK,
      "use.ts": `import { useCapture } from "./hook";
        function typed(capture: ReturnType<typeof useCapture>, name: string) { capture(name); }
        declare const unknown: string;
        typed(useCapture(), "typed:name");
        typed(useCapture(), unknown);`,
    });
    expect(result.events).toEqual(["typed:name"]);
    expect(result.dynamic).toEqual(["use.ts:5:variable"]);
  });

  it("counts a callback called with the tracker as one more step", async () => {
    // r0 hands its callback a0 the tracker, a0 hands it to r1 with a1, and so on: two steps per pair
    const chain = (pairs: number) => Array.from({ length: pairs }, (_, i) =>
      `function r${i}(f: (c: Fn) => void, c: Fn) { f(c); }\nconst a${i} = (c: Fn) => ${i === pairs - 1 ? `c("pairs:${pairs}")` : `r${i + 1}(a${i + 1}, c)`};`).join("\n");
    const run = async (pairs: number) => eventsOf({
      "hook.ts": HOOK,
      "use.ts": `import { useCapture } from "./hook";\n${FN}${chain(pairs)}\nr0(a0, useCapture());`,
    });
    expect(await run(2)).toEqual(["pairs:2"]);
    expect(await run(3)).toEqual([]);
  });

  it("follows a tracker handed on four times, not five", async () => {
    const chain = (n: number) => Array.from({ length: n }, (_, i) => `function f${i}(c: Fn) { ${i === n - 1 ? `c("depth:${n}")` : `f${i + 1}(c)`}; }`).join("\n");
    const run = async (n: number) => eventsOf({
      "hook.ts": HOOK,
      "use.ts": `import { useCapture } from "./hook";\n${FN}${chain(n)}\nf0(useCapture());`,
    });
    expect(await run(5)).toEqual(["depth:5"]);
    expect(await run(6)).toEqual([]);
  });

  it("says so at the call that hands the tracker over when the chain is longer than it follows, once per call", async () => {
    const chain = Array.from({ length: 6 }, (_, i) => `function f${i}(c: Fn) { ${i === 5 ? `c("depth:6")` : `f${i + 1}(c)`}; }`).join("\n");
    const found = await scan({
      "hook.ts": HOOK,
      "use.ts": `import { useCapture } from "./hook";\n${FN}${chain}\nconst capture = useCapture();\nf0(capture);\nf0(capture);`,
    });
    expect(found.events).toEqual([]);
    expect(found.dynamic.filter((d) => d.endsWith(":depth"))).toEqual(["use.ts:10:depth", "use.ts:11:depth"]);
  });

  it("follows a function called through a variable typed `any` or a cast", async () => {
    expect(
      await eventsOf({
        "hook.ts": HOOK,
        "use.ts": `import { useCapture } from "./hook";
          ${FN}
          function helper(c: Fn) { c("any:variable"); }
          function other(c: Fn) { c("any:cast"); }
          function third(c: Fn) { c("any:member"); }
          const api = { third };
          const capture = useCapture();
          const f: any = helper; f(capture);
          (other as any)(capture);
          const g: any = api.third; g(capture);`,
      }),
    ).toEqual(["any:cast", "any:member", "any:variable"]);
  });

  it("does not take a tracker from an array pattern, a rest element or a nested pattern, nor stop at a function without a body", async () => {
    expect(
      await eventsOf({
        "hook.ts": HOOK,
        "use.ts": `import { useCapture } from "./hook";
          ${FN}
          declare function lib(fn: Fn): void;
          function arr([capture]: any) { capture("not:array"); }
          function rest({ ...capture }: any) { capture("not:rest"); }
          function nested({ a: { capture } }: any) { capture("not:nested"); }
          function handOn(capture: Fn) { lib(capture); capture("handed:yes"); }
          function two(capture: Fn, other: any) { other("not:other"); }
          const capture = useCapture();
          two(capture, 5);
          arr({ capture, 0: capture });
          rest({ capture });
          nested({ a: { capture } });
          handOn(capture);`,
      }),
    ).toEqual(["handed:yes"]);
  });


  it("takes nothing when what is passed is not a tracking function", async () => {
    expect(
      await eventsOf({
        "use.ts": `import ph from "posthog-js";
          ${FN}
          function call(fn: Fn) { fn("not:called"); }
          function callObj({ fn }: { fn: Fn }) { fn("not:object"); }
          declare const external: Fn;
          declare function lib(fn: Fn): void;
          const log = (event: string) => console.log(event);
          call(log);
          call(external);
          callObj({ fn: log });
          callObj({ ...{} } as any);
          call();
          lib((n) => ph.capture(n));
          [1].forEach((x) => call(log));
          ph.capture("real:one");`,
      }),
    ).toEqual(["real:one"]);
  });

  it("does not loop on a function that passes the tracking function back to itself", async () => {
    expect(
      await eventsOf({
        "hook.ts": HOOK,
        "use.ts": `import { useCapture } from "./hook";
          ${FN}
          function ping(capture: Fn, n: number): void { capture("loop:ping"); if (n > 0) pong(capture, n - 1); }
          function pong(capture: Fn, n: number): void { ping(capture, n); }
          ping(useCapture(), 3);`,
      }),
    ).toEqual(["loop:ping"]);
  });

  it("reads the edge forms: a string key, a missing member or argument, an object handed on, a typed parameter", async () => {
    const result = await scan({
      "hook.ts": HOOK,
      "use.ts": `import { useCapture } from "./hook";
        import ph from "posthog-js";
        ${FN}
        declare const k: string;
        const direct = (n: string) => ph.capture(n);
        function quoted({ "capture": c, [k]: other }: any) { c("edge:quoted"); other("edge:computed"); }
        function members(o: any) { o.missing("edge:missing"); o.capture("edge:member"); }
        function optional(capture: Fn, extra?: Fn) { capture("edge:optional"); extra?.("edge:extra"); }
        function handOn(capture: Fn, name: string) { inner({ capture }, name); inner({ capture: capture, n: 1, m() {} }, "edge:handed_long"); inner({ n: 1 }, "edge:not_handed"); (globalThis as any).ext(capture); direct(name); }
        function inner({ capture }: { capture: Fn }, name: string) { capture(name); }
        function typed(capture: ReturnType<typeof useCapture>) { capture("edge:typed"); }
        const capture = useCapture();
        quoted({ "capture": capture, ...{} });
        members({ capture, run() {} });
        optional(capture);
        handOn(capture, "edge:handed");
        typed(capture);`,
    });
    expect(result.events).toEqual(["edge:handed", "edge:handed_long", "edge:member", "edge:optional", "edge:quoted", "edge:typed"]);
    expect(result.dynamic).toEqual([]);
  });

  it("follows `{ capture }` written short when the hook's types are lost, as in a clone without react", async () => {
    expect(
      await eventsOf({
        "hook.ts": `import ph from "posthog-js";
          declare const useCallback: any;
          export const useCapture = () => useCallback(function capture(eventName: string) { return ph.capture(eventName); }, []);`,
        "use.ts": `import { useCapture } from "./hook";
          ${FN}
          function download({ capture }: { capture: Fn }) { capture("lost:short"); }
          function rows(options: { capture: Fn }) { options.capture("lost:member"); }
          export function Page() {
            const capture = useCapture();
            download({ capture });
            rows({ capture });
          }`,
      }),
    ).toEqual(["lost:member", "lost:short"]);
  });
});
