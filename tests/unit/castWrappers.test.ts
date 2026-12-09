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

async function eventsOf(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-casts-"));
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
    return engine.getAllEvents();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// `react` is not installed in these projects, as in a fresh clone: the hook types are lost
const DECL = `declare function useCallback<T>(fn: T, deps: unknown[]): T;\n`;
const HOOK = `import ph from "posthog-js";\n${DECL}
  type Fn = (event: string, props?: object) => void;
  export const useCapture = () => useCallback(function capture(eventName: string, ...[properties]: [object?]) {
    return ph.capture(eventName, properties);
  }, []);\n`;

describe("a hook result kept in a variable behind a cast", () => {
  it("follows `const capture = useCapture() as Fn` (as, <T>, !, satisfies, parentheses)", async () => {
    expect(
      await eventsOf({
        "hook.ts": HOOK,
        "use.ts": `import { useCapture } from "./hook";
          type Fn = (event: string, props?: object) => void;
          const a = useCapture() as Fn; a("cast.as");
          const b = <Fn>useCapture(); b("cast.angle");
          const c = useCapture()!; c("cast.non_null");
          const d = useCapture() satisfies Fn; d("cast.satisfies");
          const e = (useCapture() as unknown as Fn); e("cast.double");`,
      }),
    ).toEqual(["cast.angle", "cast.as", "cast.double", "cast.non_null", "cast.satisfies"]);
  });

  it("follows a hook over a hook that casts the inner result, as Langfuse's useEvalCapture does", async () => {
    expect(
      await eventsOf({
        "hook.ts": HOOK,
        "eval.ts": `import { useCapture } from "./hook";\n${DECL}
          type Fn = (event: string, props?: object) => void;
          export function useEvalCapture(): ReturnType<typeof useCapture> {
            const capture = useCapture() as Fn;
            const withIds = useCallback<Fn>((event, props) => capture(event, { ...props, projectId: 1 }), [capture]);
            return withIds as ReturnType<typeof useCapture>;
          }
          export function useTopicsCapture() {
            const capture = useCapture() as (event: "a" | "b", props: object) => void;
            return useCallback(function captureTopics(event: "a" | "b", props: object) { capture(event, props); }, [capture]);
          }`,
        "use.ts": `import { useEvalCapture, useTopicsCapture } from "./eval";
          const capture = useEvalCapture(); capture("evaluators:create");
          useTopicsCapture()("topics:page_viewed", {});`,
      }),
    ).toEqual(["evaluators:create", "topics:page_viewed"]);
  });

  it("follows a function expression kept in a variable or a member behind a cast", async () => {
    expect(
      await eventsOf({
        "lib.ts": `import ph from "posthog-js";
          type Fn = (event: string) => void;
          export const track = ((event: string) => { ph.capture(event); }) as Fn;
          export const api = { send: (function (event: string) { ph.capture(event); }) as Fn };
          export class Client { emit = ((event: string) => ph.capture(event)) as Fn; }`,
        "use.ts": `import { track, api, Client } from "./lib";
          track("var.cast"); api.send("member.cast"); new Client().emit("field.cast");`,
      }),
    ).toEqual(["field.cast", "member.cast", "var.cast"]);
  });

  it("still takes nothing from a cast of something that is not a call or a function", async () => {
    expect(
      await eventsOf({
        "use.ts": `import ph from "posthog-js";
          declare const handler: unknown;
          type Fn = (event: string) => void;
          const a = handler as Fn; a("not.a");
          const b = (5 as unknown) as Fn; b("not.b");
          ph.capture("real.one");`,
      }),
    ).toEqual(["real.one"]);
  });

  it("still reads a member or a class field that holds what a factory returns, through its type", async () => {
    expect(
      await eventsOf({
        "lib.ts": `import ph from "posthog-js";
          export function makeSender() { return (event: string) => ph.capture(event); }
          export const api = { send: makeSender() };
          export class Client { emit = makeSender(); }`,
        "use.ts": `import { api, Client } from "./lib"; api.send("factory.member"); new Client().emit("factory.field");`,
      }),
    ).toEqual(["factory.field", "factory.member"]);
  });
});
