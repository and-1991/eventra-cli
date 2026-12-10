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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-namespace-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    const engine = new EventraEngine(root, await createPluginRegistry(CONFIG));
    engine.beginPreload();
    await engine.preloadFile(SDK_TYPES, EVENTRA_SDK_SHIM);
    const names: string[] = [SDK_TYPES];
    for (const [rel, content] of Object.entries(files)) {
      await engine.preloadFile(path.join(root, rel), content);
      names.push(path.join(root, rel));
    }
    engine.endPreload();
    await engine.runFullAnalysis(names, CONFIG);
    return { events: engine.getAllEvents(), causes: engine.getAllDynamicOccurrences().map((o) => o.cause) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("a constant inside a namespace or a module", () => {
  it("reads a namespace member, a nested namespace, an enum inside one, and a module imported as a namespace", async () => {
    expect(
      await scan({
        "events.ts": `export const IMPORTED = "mod:imported"; export namespace Deep { export const X = "mod:deep"; }`,
        "app.ts": `import ph from "posthog-js";
          import * as E from "./events";
          namespace Ev { export const A = "ns:a"; export namespace In { export const B = "ns:b"; } export enum K { C = "ns:c" } }
          ph.capture(Ev.A); ph.capture(Ev.In.B); ph.capture(Ev.K.C); ph.capture(Ev["A"]); ph.capture(E.IMPORTED); ph.capture(E.Deep.X);`,
      }),
    ).toEqual({ events: ["mod:deep", "mod:imported", "ns:a", "ns:b", "ns:c"], causes: [] });
  });

  it("gives the cause of the constant's own value when that is not known, not `variable`", async () => {
    expect(
      await scan({
        "app.ts": `import ph from "posthog-js";
          declare function pick(): string;
          namespace Ev { export const E = process.env.EVT!; export const C = pick(); export const T = \`x:\${pick()}\`; }
          ph.capture(Ev.E); ph.capture(Ev.C); ph.capture(Ev.T);`,
      }),
    ).toEqual({ events: [], causes: ["env", "call", "template"] });
  });

  it("leaves a member the namespace does not have, and a plain object, to the ordinary reading", async () => {
    expect(
      await scan({
        "app.ts": `import ph from "posthog-js";
          namespace Ev { export const A = "ns:a"; }
          const O = { B: "obj:b" } as const;
          ph.capture((Ev as any).Missing); ph.capture(O.B);`,
      }),
    ).toEqual({ events: ["obj:b"], causes: ["variable"] });
  });
});
