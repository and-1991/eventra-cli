import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { EventraEngine } from "../../src/core/EventraEngine";
import { EVENTRA_SDK_SHIM } from "../../src/analysis/sdk/eventraSdk";
import { normalizeConfig } from "../../src/config/config";
import { createPluginRegistry } from "../../src/plugin/loadPlugins";
import type { SinkRuleConfig } from "../../src/types";

// Four gaps found on the CLI 2.7.12 source (docs/TODO-NEXT.md) and fixed in 2.9.0: a shorthand `{ event }` in a
// wrapper over a sinks rule, a dotted `nameProperty` filled in by a wrapper's caller, a constant object read through
// `import * as` or a namespace, and the `...rest` of a rest parameter's tuple read by index.

const SDK_TYPES = "__eventra_sdk_types__.d.ts";
const SDK = `import { Eventra } from "@eventra_dev/eventra-sdk"; const t = new Eventra({ apiKey: "k" });`;

async function scan(sinks: SinkRuleConfig[], files: Record<string, string>) {
  const config = normalizeConfig({ sinks });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-paths-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    const engine = new EventraEngine(root, await createPluginRegistry(config));
    engine.beginPreload();
    await engine.preloadFile(SDK_TYPES, EVENTRA_SDK_SHIM);
    const names: string[] = [SDK_TYPES];
    for (const [rel, content] of Object.entries(files)) {
      await engine.preloadFile(path.join(root, rel), content);
      names.push(path.join(root, rel));
    }
    engine.endPreload();
    await engine.runFullAnalysis(names, config);
    const dynamic = engine.getAllDynamicOccurrences().map((o) => `${o.kind}:${o.cause}`);
    return { events: engine.getAllEvents(), dynamic };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("a shorthand { event } in a wrapper over a sinks rule", () => {
  const RULE = [{ callee: "capture", nameProperty: "event" }];

  it("lists the call as a wrapper's, not as an unknown variable, so --strict passes", async () => {
    const { events, dynamic } = await scan(RULE, {
      "a.ts": `declare const ph: { capture(o: object): void };
        function send(event: string) { ph.capture({ event }); }
        function sendWith(event: string, plan: string) { ph.capture({ plan, event }); }
        send("short.one"); sendWith("short.two", "pro");`,
    });
    expect(events).toEqual(["short.one", "short.two"]);
    expect(dynamic).toEqual(["wrapper:parameter", "wrapper:parameter"]);
  });

  it("still reports a shorthand of a variable with no known value", async () => {
    const { events, dynamic } = await scan(RULE, {
      "a.ts": `declare const ph: { capture(o: object): void }; declare let event: string; ph.capture({ event });`,
    });
    expect(events).toEqual([]);
    expect(dynamic).toEqual(["unresolved:variable"]);
  });
});

describe("a dotted nameProperty filled in by a wrapper's caller", () => {
  const RULE = [{ callee: "metadata", nameProperty: "track.event" }];

  it("follows the name from the literal written in place to the caller", async () => {
    const { events, dynamic } = await scan(RULE, {
      "a.ts": `declare function metadata(o: object): void;
        function mk(ev: string) { metadata({ track: { event: ev } }); }
        function mkShort(event: string) { metadata({ track: { event, plan: "pro" } }); }
        function mkDeep(o: { name: string }) { metadata({ track: { event: o.name } }); }
        mk("dotted.direct"); mkShort("dotted.short"); mkDeep({ name: "dotted.deep" });`,
    });
    expect(events).toEqual(["dotted.deep", "dotted.direct", "dotted.short"]);
    expect(dynamic.every((d) => d === "wrapper:parameter")).toBe(true);
  });

  it("still reads a whole object passed down, and a literal name", async () => {
    const { events } = await scan(RULE, {
      "a.ts": `declare function metadata(o: object): void;
        function pass(track: { event: string }) { metadata({ track }); }
        pass({ event: "dotted.object" });
        metadata({ track: { event: "dotted.literal" } });`,
    });
    expect(events).toEqual(["dotted.literal", "dotted.object"]);
  });

  it("invents nothing when the path is missing from the literal", async () => {
    const { events } = await scan(RULE, {
      "a.ts": `declare function metadata(o: object): void;
        function mk(ev: string) { metadata({ track: { name: ev } }); }
        mk("not.an.event");`,
    });
    expect(events).toEqual([]);
  });
});

describe("a constant object read through import * as or a namespace", () => {
  it("reads Ev.OBJ.k as it reads OBJ.k", async () => {
    const { events, dynamic } = await scan([], {
      "ev.ts": `export const OBJ = { k: "ns.module", nested: { n: "ns.nested" } } as const; export const PLAIN = "ns.plain";`,
      "a.ts": `${SDK}
        import * as Ev from "./ev";
        namespace Local { export const OBJ = { k: "ns.local" } as const; }
        t.track(Ev.OBJ.k); t.track(Ev.OBJ.nested.n); t.track(Ev.PLAIN); t.track(Local.OBJ.k); t.track(Ev.OBJ["k"]);`,
    });
    expect(events).toEqual(["ns.local", "ns.module", "ns.nested", "ns.plain"]);
    expect(dynamic).toEqual([]);
  });

  it("reports a key the object does not have, and a mutable object, instead of guessing", async () => {
    const { events, dynamic } = await scan([], {
      "ev.ts": `export const OBJ = { k: "x" } as const; export let MUT = { k: "mut" };`,
      "a.ts": `${SDK} import * as Ev from "./ev"; t.track((Ev.OBJ as any).missing); t.track(Ev.MUT.k);`,
    });
    expect(events).toEqual([]);
    expect(dynamic).toHaveLength(2);
  });
});

describe("the ...rest of a rest parameter's tuple", () => {
  it("reads rest[i] as the argument i places after the rest", async () => {
    const { events, dynamic } = await scan([], {
      "a.ts": `${SDK}
        function r(...[first, ...rest]: string[]) { t.track(rest[0]); }
        function r2(a: number, ...[, , ...rest]: string[]) { t.track(rest[1]); }
        r("skip", "tuple.first");
        r2(1, "x", "y", "z", "tuple.second");`,
    });
    expect(events).toEqual(["tuple.first", "tuple.second"]);
    expect(dynamic.every((d) => d === "wrapper:parameter")).toBe(true);
  });

  it("follows rest[i] kept in a const and a prop read off rest[i]", async () => {
    const { events, dynamic } = await scan([], {
      "a.ts": `${SDK}
        function kept(...[first, ...rest]: string[]) { const name = rest[0]; t.track(name); }
        function prop(...[first, ...rest]: { event: string }[]) { t.track(rest[0].event); }
        kept("skip", "tuple.kept");
        prop({ event: "skip" }, { event: "tuple.prop" });`,
    });
    expect(events).toEqual(["tuple.kept", "tuple.prop"]);
    expect(dynamic.every((d) => d === "wrapper:parameter")).toBe(true);
  });

  it("still does not follow the whole rest array or a rest that is not the tuple's own", async () => {
    const { events, dynamic } = await scan([], {
      "a.ts": `${SDK}
        function whole(...[first, ...rest]: string[]) { t.track(rest as any); }
        function nested(...[[a, ...inner]]: string[][]) { t.track(inner[0]); }
        whole("a", "b"); nested(["a", "b"]);`,
    });
    expect(events).toEqual([]);
    expect(dynamic).toEqual(["unresolved:pattern", "unresolved:pattern"]);
  });
});
