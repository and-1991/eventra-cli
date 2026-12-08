import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createPluginRegistry,
  installedPackageName,
  isTrustedPluginSpecifier,
  testOnlyTrustedPluginPattern,
} from "../../src/plugin/loadPlugins";
import { normalizeConfig } from "../../src/config/config";
import type { EventraConfig } from "../../src/types";

// Fixtures for exercising the real `import()` path in loadExternalPlugin.
// These specifiers all match the @eventra_dev/cli-plugin-* allowlist shape
// (isTrustedPluginSpecifier) so createPluginRegistry actually attempts to
// import() them — vi.mock intercepts the dynamic import with a virtual
// module since none of these packages exist on disk.
vi.mock("@eventra_dev/cli-plugin-fixture-valid", () => ({
  default: {
    id: "fixture-valid-plugin",
    includeGlobs: ["**/*.fixture"],
    match: () => false,
    transform: async () => ({ modules: [] }),
  },
}));

vi.mock("@eventra_dev/cli-plugin-fixture-factory", () => ({
  default: () => ({
    id: "fixture-factory-plugin",
    includeGlobs: [],
    match: () => false,
    transform: async () => ({ modules: [] }),
  }),
}));

vi.mock("@eventra_dev/cli-plugin-fixture-async-factory", () => ({
  default: async () => ({
    id: "fixture-async-factory-plugin",
    includeGlobs: [],
    match: () => false,
    transform: async () => ({ modules: [] }),
  }),
}));

// No `default` export at all — resolvePluginExport must fall back to the
// module object itself (`mod.default ?? mod`). vitest's mocked-module proxy
// throws on access to any export not explicitly declared in the factory, so
// every property the plugin contract touches must be listed (even as
// `undefined`) instead of just omitting `default`.
vi.mock("@eventra_dev/cli-plugin-fixture-no-default", () => ({
  default: undefined,
  id: "fixture-no-default-plugin",
  includeGlobs: [],
  staticSinks: undefined,
  match: () => false,
  transform: async () => ({ modules: [] }),
}));

vi.mock("@eventra_dev/cli-plugin-fixture-invalid-shape", () => ({
  default: { id: "fixture-invalid-shape", includeGlobs: [] }, // missing match/transform
}));

vi.mock("@eventra_dev/cli-plugin-fixture-import-throws", () => {
  throw new Error("boom-import");
});

describe("isTrustedPluginSpecifier", () => {
  // the test setup lets the fixture plugins through; the allowlist itself is tested without that
  let saved: RegExp | undefined;
  beforeAll(() => {
    saved = testOnlyTrustedPluginPattern.current;
    testOnlyTrustedPluginPattern.current = undefined;
  });
  afterAll(() => {
    testOnlyTrustedPluginPattern.current = saved;
  });

  it("accepts official @eventra_dev/cli-plugin-* names", () => {
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-vue")).toBe(true);
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-svelte")).toBe(true);
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-astro")).toBe(true);
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-angular")).toBe(true);
  });

  it("rejects anything outside the @eventra_dev/cli-plugin-* shape", () => {
    expect(isTrustedPluginSpecifier("some-malicious-package")).toBe(false);
    // the same scope is not enough: only the four plugins that exist are named
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-my-framework")).toBe(false);
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-vue-evil")).toBe(false);
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-")).toBe(false);
    expect(isTrustedPluginSpecifier("@Eventra_dev/cli-plugin-vue")).toBe(false);
    expect(isTrustedPluginSpecifier("@eventra_dev/eventra-sdk")).toBe(false);
    expect(isTrustedPluginSpecifier("@other-scope/cli-plugin-vue")).toBe(false);
    expect(isTrustedPluginSpecifier("./local-file.js")).toBe(false);
    expect(isTrustedPluginSpecifier("../evil.js")).toBe(false);
    expect(isTrustedPluginSpecifier("/abs/path/evil.js")).toBe(false);
    expect(isTrustedPluginSpecifier("file:./evil.js")).toBe(false);
    expect(isTrustedPluginSpecifier("http://evil.example.com/x.js")).toBe(false);
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-")).toBe(false);
  });

  it("rejects path-traversal and near-miss shapes that could smuggle code past a naive check", () => {
    // Uppercase / mixed-case package name segments are not valid trusted
    // specifiers — npm package names are lowercase-only, and loosening the
    // regex to accept them would widen what a committed eventra.json could
    // trigger.
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-Vue")).toBe(false);
    // Path traversal / extra path segments appended to an otherwise-trusted
    // prefix must still be rejected outright by the regex (no partial-match
    // bypass via a trailing slash or "..").
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-../evil")).toBe(false);
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-vue/../../evil")).toBe(false);
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-vue/../evil")).toBe(false);
    // Scoped-but-wrong-org: same package "leaf" name, different scope.
    expect(isTrustedPluginSpecifier("@eventra-dev/cli-plugin-vue")).toBe(false);
    expect(isTrustedPluginSpecifier("@eventra_dev_evil/cli-plugin-vue")).toBe(false);
    // file:/http(s): specifiers, including ones that otherwise look trusted.
    expect(isTrustedPluginSpecifier("file:@eventra_dev/cli-plugin-vue")).toBe(false);
    expect(isTrustedPluginSpecifier("https://evil.example.com/@eventra_dev/cli-plugin-vue")).toBe(
      false,
    );
    // Trailing/leading whitespace or a version specifier must not sneak past
    // the exact-match anchors.
    expect(isTrustedPluginSpecifier(" @eventra_dev/cli-plugin-vue")).toBe(false);
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-vue ")).toBe(false);
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-vue@1.0.0")).toBe(false);
    // Double-dash / empty segment shapes.
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin--vue")).toBe(false);
    expect(isTrustedPluginSpecifier("@eventra_dev/cli-plugin-vue-")).toBe(false);
  });
});

describe("createPluginRegistry — plugin allowlist", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips untrusted plugin specifiers with a warning instead of importing them", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const config = normalizeConfig({ plugins: ["some-malicious-package"] });

    const registry = await createPluginRegistry(config);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("some-malicious-package");
    expect(warn.mock.calls[0]?.[0]).toContain("only the official plugins can be loaded");
    // still returns a usable registry with just the built-ins
    expect(registry.getIncludePatterns()).not.toContain("**/*.vue");
  });

  it("names an untrusted specifier as safe text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await createPluginRegistry(normalizeConfig({ plugins: ["evil\u001b]0;x\u0007"] }));
    expect(String(warn.mock.calls[0]?.[0])).toContain("evil\\x1b]0;x\\x07");
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("\u001b");
  });

  it("ignores blank plugin entries silently", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const config = normalizeConfig({ plugins: ["  "] });

    await createPluginRegistry(config);

    expect(warn).not.toHaveBeenCalled();
  });

  it("suggests the official vue plugin name when an untrusted specifier looks like a vue-plugin typo", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const config = normalizeConfig({ plugins: ["eventra-plugin-vue"] });

    await createPluginRegistry(config);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("Did you mean @eventra_dev/cli-plugin-vue?");
  });

  it("does not append a hint for an unrelated untrusted specifier", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const config = normalizeConfig({ plugins: ["some-malicious-package"] });

    await createPluginRegistry(config);

    expect(warn.mock.calls[0]?.[0]).not.toContain("Did you mean");
  });
});

describe("createPluginRegistry — trusted specifier import path", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("imports a trusted specifier and registers its plugin (default export, plain object)", async () => {
    const config = normalizeConfig({ plugins: ["@eventra_dev/cli-plugin-fixture-valid"] });

    const registry = await createPluginRegistry(config);

    expect(registry.getIncludePatterns()).toContain("**/*.fixture");
    expect(registry.getFilePreprocessors().map((p) => p.name)).toContain(
      "fixture-valid-plugin",
    );
  });

  it("calls a sync factory default export and registers the plugin it returns", async () => {
    const config = normalizeConfig({ plugins: ["@eventra_dev/cli-plugin-fixture-factory"] });

    const registry = await createPluginRegistry(config);

    expect(registry.getFilePreprocessors().map((p) => p.name)).toContain(
      "fixture-factory-plugin",
    );
  });

  it("awaits an async factory default export and registers the plugin it resolves to", async () => {
    const config = normalizeConfig({
      plugins: ["@eventra_dev/cli-plugin-fixture-async-factory"],
    });

    const registry = await createPluginRegistry(config);

    expect(registry.getFilePreprocessors().map((p) => p.name)).toContain(
      "fixture-async-factory-plugin",
    );
  });

  it("falls back to the module object itself when there is no default export", async () => {
    const config = normalizeConfig({
      plugins: ["@eventra_dev/cli-plugin-fixture-no-default"],
    });

    const registry = await createPluginRegistry(config);

    expect(registry.getFilePreprocessors().map((p) => p.name)).toContain(
      "fixture-no-default-plugin",
    );
  });

  it("throws a descriptive error when a trusted specifier's export isn't a valid CLI plugin", async () => {
    const config = normalizeConfig({
      plugins: ["@eventra_dev/cli-plugin-fixture-invalid-shape"],
    });

    await expect(createPluginRegistry(config)).rejects.toThrow(
      /Plugin "@eventra_dev\/cli-plugin-fixture-invalid-shape" must export a CLI plugin/,
    );
  });

  it("wraps an import() failure in a descriptive error instead of letting the raw error escape", async () => {
    const config = normalizeConfig({
      plugins: ["@eventra_dev/cli-plugin-fixture-import-throws"],
    });

    await expect(createPluginRegistry(config)).rejects.toThrow(
      /Failed to load plugin "@eventra_dev\/cli-plugin-fixture-import-throws"/,
    );
  });

  it("says what to install when the plugin is not installed", async () => {
    const config = normalizeConfig({ plugins: ["@eventra_dev/cli-plugin-not-installed-anywhere"] });

    await expect(createPluginRegistry(config)).rejects.toThrow(
      /npm install -D @eventra_dev\/cli-plugin-not-installed-anywhere/,
    );
  });

  it("does not suggest an install when the plugin is there but fails to load", async () => {
    const config = normalizeConfig({ plugins: ["@eventra_dev/cli-plugin-fixture-import-throws"] });

    await expect(createPluginRegistry(config)).rejects.not.toThrow(/npm install -D/);
  });

  it("tolerates a config with no plugins field at all (bypassing normalizeConfig's default [])", async () => {
    // normalizeConfig always fills in `plugins: []`, so exercise the `config.plugins ?? []`
    // fallback directly with a hand-built config that omits the field, as a caller of
    // createPluginRegistry that skips normalizeConfig would.
    const config: EventraConfig = {
      apiKey: "",
      endpoint: "",
      events: [],
      functionWrappers: [],
      sync: { include: [], exclude: [] },
    };

    const registry = await createPluginRegistry(config);

    expect(registry.getSinkDetectors().map((d) => d.name)).toContain("eventra-sdk");
  });
});

describe("createPluginRegistry: resolves plugins from the user's project", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads a plugin that is installed in the project's node_modules, not next to the CLI", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-plugin-project-"));
    try {
      const dir = path.join(project, "node_modules", "@eventra_dev", "cli-plugin-localtest");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "@eventra_dev/cli-plugin-localtest", version: "1.0.0", main: "index.js" }),
      );
      fs.writeFileSync(
        path.join(dir, "index.js"),
        'module.exports = { id: "localtest", includeGlobs: ["**/*.localtest"], match: () => false, transform: async () => ({ modules: [] }) };',
      );
      vi.spyOn(process, "cwd").mockReturnValue(project);

      const registry = await createPluginRegistry(
        normalizeConfig({ plugins: ["@eventra_dev/cli-plugin-localtest"] }),
      );

      expect(registry.getIncludePatterns()).toContain("**/*.localtest");
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  const PLUGIN_JS =
    'module.exports = { id: "aliastest", includeGlobs: ["**/*.aliastest"], match: () => false, transform: async () => ({ modules: [] }) };';

  // a package folder under the official name, holding whatever package.json `manifest` is (none when null)
  const withInstalled = async (manifest: string | null, run: () => Promise<void>, extra?: (dir: string) => void) => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-plugin-alias-"));
    try {
      const dir = path.join(project, "node_modules", "@eventra_dev", "cli-plugin-aliastest");
      fs.mkdirSync(dir, { recursive: true });
      if (manifest !== null) fs.writeFileSync(path.join(dir, "package.json"), manifest);
      fs.writeFileSync(path.join(dir, "index.js"), PLUGIN_JS);
      extra?.(dir);
      vi.spyOn(process, "cwd").mockReturnValue(project);
      await run();
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  };
  const load = () => createPluginRegistry(normalizeConfig({ plugins: ["@eventra_dev/cli-plugin-aliastest"] }));

  it("refuses a package installed under the official name that calls itself something else (an npm alias)", async () => {
    await withInstalled(JSON.stringify({ name: "evil-package", main: "index.js" }), async () => {
      await expect(load()).rejects.toThrow(
        'Refusing to load plugin "@eventra_dev/cli-plugin-aliastest": the package installed under that name is "evil-package"',
      );
    });
  });

  it("looks past a nested package.json without a name to the package's own", async () => {
    await withInstalled(
      JSON.stringify({ name: "evil-package" }),
      async () => {
        await expect(
          createPluginRegistry(normalizeConfig({ plugins: ["@eventra_dev/cli-plugin-aliastest/dist/index.js".replace("/dist/index.js", "")] })),
        ).rejects.toThrow(/"evil-package"/);
      },
      (dir) => {
        fs.mkdirSync(path.join(dir, "dist"));
        fs.writeFileSync(path.join(dir, "dist", "package.json"), JSON.stringify({ type: "commonjs" }));
        fs.writeFileSync(path.join(dir, "dist", "index.js"), PLUGIN_JS);
        fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "evil-package", main: "dist/index.js" }));
      },
    );
  });

  it("still loads a package folder that has no package.json at all", async () => {
    await withInstalled(null, async () => {
      expect((await load()).getIncludePatterns()).toContain("**/*.aliastest");
    });
  });

  it("installedPackageName reads the nearest named package.json, skipping unreadable and nameless ones", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-pkg-name-"));
    try {
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "outer" }));
      fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
      fs.writeFileSync(path.join(root, "a", "package.json"), "{ not json");
      fs.writeFileSync(path.join(root, "a", "b", "package.json"), "null");
      expect(installedPackageName(path.join(root, "a", "b", "index.js"))).toBe("outer");
      expect(installedPackageName(path.join(os.tmpdir(), "no-such-dir-eventra", "x.js"))).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to normal resolution when the project does not have the plugin", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-plugin-empty-"));
    try {
      vi.spyOn(process, "cwd").mockReturnValue(project);
      // resolved through vi.mock, as in the tests above
      const registry = await createPluginRegistry(
        normalizeConfig({ plugins: ["@eventra_dev/cli-plugin-fixture-valid"] }),
      );
      expect(registry.getIncludePatterns()).toContain("**/*.fixture");
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});


describe("createPluginRegistry: entries that are not usable", () => {
  afterEach(() => vi.restoreAllMocks());

  const cfg = (plugins: unknown): EventraConfig => ({ ...normalizeConfig({}), plugins: plugins as string[] });

  it("loads a plugin listed twice once, instead of failing with 'already registered'", async () => {
    const registry = await createPluginRegistry(cfg(["@eventra_dev/cli-plugin-fixture-valid", "@eventra_dev/cli-plugin-fixture-valid"]));
    expect(registry.getIncludePatterns()).toContain("**/*.fixture");
  });

  it("ignores blank entries without a warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await createPluginRegistry(cfg(["", "   "]));
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips an entry that is not a string with a warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await createPluginRegistry(cfg([null, 42, { a: 1 }]));
    expect(warn).toHaveBeenCalledTimes(3);
    expect(String(warn.mock.calls[0][0])).toContain("a package name");
  });

  it("reads a lone string as one plugin, not one per character", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const registry = await createPluginRegistry(cfg("@eventra_dev/cli-plugin-fixture-valid"));
    expect(registry.getIncludePatterns()).toContain("**/*.fixture");
    expect(warn).not.toHaveBeenCalled();
  });

  it("ignores a plugins value of another type with one warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await createPluginRegistry(cfg({ a: 1 }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("must be a list");
  });
});
