import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EventraEngine } from "../../src/core/EventraEngine";
import { redeclarationOf } from "../../src/core/projectScanner";
import { EVENTRA_SDK_SHIM } from "../../src/analysis/sdk/eventraSdk";
import { createBuiltinPluginRegistry } from "../../src/plugin/loadPlugins";
import { registerExternalCliPlugin, type ExternalCliPlugin } from "../../src/plugin/adapters/external";
import type { PluginRegistry } from "../../src/plugin/registry";
import type { EventraConfig } from "../../src/types";

// A plugin that turns `.cmp` files into TypeScript. Generated files with no import and no export are scripts:
// they share one global scope, and the checker resolves a name declared in two of them to the first one, so the
// second file's event is read as the first file's. TypeScript says so ("Cannot redeclare block-scoped variable"),
// and nothing else does: the scan reports it on the user's file.

const SDK_TYPES = "__eventra_sdk_types__.d.ts";
const CALLEE = "__eventra_cmp_event__";

const CONFIG: EventraConfig = {
  apiKey: "",
  endpoint: "",
  events: [],
  functionWrappers: [],
  sync: { include: ["**/*.cmp"], exclude: [] },
};

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-redeclarations-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// The file holds a script, a line `---`, and the name of a variable that the "template" passes as the event. Like
// the real plugins, the module starts with `// @ts-nocheck` (which hides every semantic diagnostic from the public
// API) in place of the file's first line, so the lines of the script stay the user's.
function cmpPlugin({ asModule }: { asModule: boolean }): ExternalCliPlugin {
  return {
    id: "cmp",
    includeGlobs: ["**/*.cmp"],
    staticSinks: [{ id: "cmp-event", callee: CALLEE, eventNameArgumentIndex: 0 }],
    match: (p) => p.endsWith(".cmp"),
    transform: async ({ path: p, source }) => {
      const [script, binding] = source.split("---\n");
      const lines = ["// @ts-nocheck", script.split("\n").slice(1).join("\n").trimEnd(), `declare function ${CALLEE}(name: string): void;`, `${CALLEE}(${binding.trim()});`];
      if (asModule) lines.push("export {};");
      return { modules: [{ path: `${p}.ts`, content: `${lines.join("\n")}\n` }] };
    },
  };
}

async function scan(files: Record<string, string>, plugin: ExternalCliPlugin) {
  const plugins: PluginRegistry = createBuiltinPluginRegistry();
  registerExternalCliPlugin(plugin, plugins);
  const engine = new EventraEngine(root, plugins);
  const generated: { file: string; moduleName: string }[] = [];
  engine.beginPreload();
  await engine.preloadFile(SDK_TYPES, EVENTRA_SDK_SHIM);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.writeFileSync(file, content);
    for (const virtualFile of await plugins.preprocessFile({ fileName: file, content })) {
      generated.push({ file, moduleName: virtualFile.fileName });
      await engine.preloadFile(virtualFile.fileName, virtualFile.content);
    }
  }
  engine.endPreload();
  await engine.runFullAnalysis([SDK_TYPES, ...generated.map((g) => g.moduleName)], CONFIG);
  const redeclarations = generated.flatMap(({ file, moduleName }) => redeclarationOf(file, moduleName, engine, plugins) ?? []);
  return { events: engine.getAllEvents(), redeclarations };
}

const TWO = {
  "A.cmp": `<script>\nconst e = "signup_clicked";\n---\ne\n`,
  "B.cmp": `<script>\nconst e = "checkout_clicked";\n---\ne\n`,
};

describe("a name declared twice in generated code", () => {
  it("is reported on both user files when generated scripts share a top-level name", async () => {
    const { events, redeclarations } = await scan(TWO, cmpPlugin({ asModule: false }));
    // the wrong answer the checker gives without a word: B's binding resolves to A's declaration
    expect(events).not.toContain("checkout_clicked");
    expect(redeclarations.map((r) => path.basename(r.file)).sort()).toEqual(["A.cmp", "B.cmp"]);
    expect(redeclarations[0].reason).toContain("line 2: Cannot redeclare block-scoped variable 'e'; the code built from this file is not a module");
    expect(redeclarations[0].reason).toContain("is not a module");
  });

  it("is not reported when the generated files are modules, and both events are found", async () => {
    const { events, redeclarations } = await scan(TWO, cmpPlugin({ asModule: true }));
    expect(events).toEqual(expect.arrayContaining(["signup_clicked", "checkout_clicked"]));
    expect(redeclarations).toEqual([]);
  });

  it("is reported inside one module too, with the line and how many more there are", async () => {
    const { redeclarations } = await scan(
      { "C.cmp": `<script>\nconst e = "a";\nconst e = "b";\nvar f = 1;\nlet f = 2;\n---\ne\n` },
      cmpPlugin({ asModule: true }),
    );
    expect(redeclarations).toHaveLength(1);
    expect(redeclarations[0].reason).toMatch(/^line 2: Cannot redeclare block-scoped variable 'e' \(and 3 more\); the events read through that name may be the other declaration's$/);
  });

  it("names the template, not a line, for an Angular template module", async () => {
    const plugin = cmpPlugin({ asModule: true });
    const transform = plugin.transform;
    plugin.transform = async (input) => {
      const result = await transform(input);
      return { modules: result.modules.map((m) => ({ ...m, path: m.path.replace(/\.cmp\.ts$/, ".html.ts") })) };
    };
    const { redeclarations } = await scan({ "D.cmp": `<script>\nconst e = 1, e = 2;\n---\ne\n` }, plugin);
    expect(redeclarations).toHaveLength(1);
    // two errors on one line count once
    expect(redeclarations[0].reason).toMatch(/^in the code built from the template: Cannot redeclare block-scoped variable 'e'; /);
  });

  it("reads only redeclarations, and falls back to the public call when the TypeScript internals are missing", async () => {
    const file = path.join(root, "x.ts");
    const engine = new EventraEngine(root);
    engine.beginPreload();
    await engine.preloadFile(file, `const n: number = "s";\nconst e = 1;\nconst e = 2;\n`);
    engine.endPreload();
    await engine.runFullAnalysis([file], CONFIG);
    expect(engine.getRedeclarations(file).errors.map((e) => e.line)).toEqual([2, 3]);
    const compiler = (engine as unknown as { compiler: { getChecker: () => unknown } }).compiler;
    const spy = vi.spyOn(compiler, "getChecker").mockReturnValue({});
    expect(engine.getRedeclarations(file)).toEqual({ isModule: false, errors: [expect.objectContaining({ line: 2 }), expect.objectContaining({ line: 3 })] });
    spy.mockRestore();
    expect(engine.getRedeclarations(path.join(root, "missing.ts"))).toEqual({ isModule: true, errors: [] });
  });

  it("says nothing about a plain .ts file: its own editor shows the error", () => {
    const engine = new EventraEngine(root);
    expect(redeclarationOf("/p/a.ts", "/p/a.ts", engine, createBuiltinPluginRegistry())).toBeUndefined();
  });
});
