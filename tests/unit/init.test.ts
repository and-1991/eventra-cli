import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prompt = vi.fn();
vi.mock("inquirer", () => ({ default: { prompt: (...args: unknown[]) => prompt(...args) } }));

const saved = vi.hoisted(() => ({ configs: [] as unknown[] }));
vi.mock("../../src/config/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config/config")>();
  return {
    ...actual,
    saveConfig: async (config: Parameters<typeof actual.saveConfig>[0]) => {
      saved.configs.push(config);
      return actual.saveConfig(config);
    },
  };
});

import { init, isInstalled } from "../../src/cli/init";
import { INIT_EXCLUDE } from "../../src/config/config";
import { MAX_SCRIPT_FILE_BYTES } from "../../src/cli/scriptAnalytics";

let cwd: string;
let cwdSpy: ReturnType<typeof vi.spyOn>;
let log: ReturnType<typeof vi.spyOn>;

function writePackage(content: object, dir = cwd) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(content));
}

function writeFile(rel: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), content);
}

function readConfig() {
  return JSON.parse(fs.readFileSync(path.join(cwd, "eventra.json"), "utf8"));
}

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-init-"));
  // Not process.chdir(): that is unavailable in worker threads (Stryker's vitest runner uses them).
  cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
  prompt.mockReset();
  saved.configs.length = 0;
  log = vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  cwdSpy.mockRestore();
  fs.rmSync(cwd, { recursive: true, force: true });
  log.mockRestore();
});

const answersFor = (presets?: string[]) => async (questions: Array<{ name: string }>) =>
  questions[0].name === "presets" ? { presets } : { apiKey: "", endpoint: "https://api.eventra.dev/api/v1/cli/events" };

describe("init: analytics detection", () => {
  it("asks about detected analytics with everything pre-selected and writes the chosen presets", async () => {
    writePackage({ dependencies: { "posthog-js": "1", "@segment/analytics-next": "1", react: "19" } });
    prompt.mockImplementation(answersFor(["posthog", "segment"]));
    await init();

    const checkbox = prompt.mock.calls[1][0][0];
    expect(checkbox.type).toBe("checkbox");
    expect(checkbox.choices).toEqual([
      { name: "posthog (posthog-js)", value: "posthog", checked: true },
      { name: "segment (@segment/analytics-next)", value: "segment", checked: true },
    ]);
    expect(readConfig().sinks).toEqual([{ preset: "posthog" }, { preset: "segment" }]);
    expect(log.mock.calls.flat().join("\n")).toContain("sinks: posthog, segment");
  });

  it("writes only the presets the user kept", async () => {
    writePackage({ dependencies: { "posthog-js": "1", "react-ga4": "1" } });
    prompt.mockImplementation(answersFor(["ga4"]));
    await init();
    expect(readConfig().sinks).toEqual([{ preset: "ga4" }]);
  });

  it("writes no sinks when the user unticks everything", async () => {
    writePackage({ dependencies: { "posthog-js": "1" } });
    prompt.mockImplementation(answersFor([]));
    await init();
    expect("sinks" in readConfig()).toBe(false);
    expect(log.mock.calls.flat().join("\n")).not.toContain("sinks:");
  });

  it("does not ask anything extra when no analytics is found", async () => {
    writePackage({ dependencies: { react: "19" } });
    prompt.mockImplementation(answersFor(undefined));
    await init();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect("sinks" in readConfig()).toBe(false);
  });

  it("finds gtag.js loaded by a script tag, which package.json does not list, and offers the ga4 preset", async () => {
    writePackage({ dependencies: { react: "19" } });
    writeFile("app/components/Analytics.tsx", 'script.src = `https://www.googletagmanager.com/gtag/js?id=${id}`;');
    prompt.mockImplementation(answersFor(["ga4"]));
    await init();
    expect(prompt.mock.calls[1][0][0].choices).toEqual([
      { name: "ga4 (script tag in app/components/Analytics.tsx)", value: "ga4", checked: true },
    ]);
    expect(readConfig().sinks).toEqual([{ preset: "ga4" }]);
    expect(log.mock.calls.flat().join("\n")).toContain("Found analytics loaded by a script tag: ga4 (app/components/Analytics.tsx)");
    expect(log.mock.calls.flat().join("\n")).not.toContain("Found analytics in package.json");
  });

  it("takes the loader from an HTML page too, and offers ga4 once when package.json already has it", async () => {
    writePackage({ dependencies: { "posthog-js": "1" } });
    writeFile("public/index.html", '<script async src="https://www.googletagmanager.com/gtag/js?id=G-1"></script>');
    writeFile("src/second.ts", 'const u = "https://www.googletagmanager.com/gtag/js";');
    await init({ yes: true });
    expect(readConfig().sinks).toEqual([{ preset: "posthog" }, { preset: "ga4" }]);
    expect(log.mock.calls.flat().join("\n")).toContain("ga4 (public/index.html)");

    fs.rmSync(path.join(cwd, "eventra.json"));
    log.mockClear();
    writePackage({ dependencies: { "react-ga4": "1" } });
    await init({ yes: true });
    expect(readConfig().sinks).toEqual([{ preset: "ga4" }]);
    expect(log.mock.calls.flat().join("\n")).not.toContain("script tag");
  });

  it("does not count a loader in a test, an excluded folder or a file too big to be a page", async () => {
    writePackage({ dependencies: { react: "19" } });
    const loader = 'const u = "https://www.googletagmanager.com/gtag/js";';
    writeFile("src/analytics.test.ts", loader);
    writeFile("node_modules/lib/index.js", loader);
    writeFile("dist/app.js", loader);
    writeFile("src/bundle.js", loader + " ".repeat(MAX_SCRIPT_FILE_BYTES));
    writeFile("src/other.ts", 'fetch("https://www.googletagmanager.com/");');
    writeFile("src/unreadable.ts", loader);
    fs.chmodSync(path.join(cwd, "src/unreadable.ts"), 0o000);
    await init({ yes: true });
    fs.chmodSync(path.join(cwd, "src/unreadable.ts"), 0o644);
    expect("sinks" in readConfig()).toBe(false);
  });

  it("works without a package.json at all", async () => {
    prompt.mockImplementation(answersFor(undefined));
    await init();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(readConfig().events).toEqual([]);
  });

  it("finds analytics declared in a workspace member", async () => {
    writePackage({ workspaces: ["apps/*"] });
    writePackage({ dependencies: { "@amplitude/analytics-browser": "2" } }, path.join(cwd, "apps/web"));
    prompt.mockImplementation(answersFor(["amplitude"]));
    await init();
    expect(readConfig().sinks).toEqual([{ preset: "amplitude" }]);
  });

  it("still keeps the API key out of eventra.json", async () => {
    prompt.mockImplementation(async (questions: Array<{ name: string }>) =>
      questions[0].name === "presets" ? { presets: [] } : { apiKey: "secret-key", endpoint: "https://api.eventra.dev/api/v1/cli/events" },
    );
    await init();
    expect(JSON.stringify(readConfig())).not.toContain("secret-key");
    expect(JSON.parse(fs.readFileSync(path.join(cwd, "eventra.local.json"), "utf8")).apiKey).toBe("secret-key");
  });
});

const output = () => log.mock.calls.flat().join("\n");

describe("init: prompts, defaults and output", () => {
  it("asks for an API key and an endpoint, the endpoint empty for Eventra Cloud", async () => {
    prompt.mockImplementation(answersFor(undefined));
    await init();
    expect(prompt.mock.calls[0][0]).toEqual([
      { type: "password", name: "apiKey", mask: "*", message: "API Key (optional):" },
      { type: "input", name: "endpoint", message: "Custom endpoint (leave empty for Eventra Cloud):" },
    ]);
  });

  it("writes the documented defaults, uses the chosen endpoint and never puts a key in the committed config", async () => {
    prompt.mockImplementation(async () => ({ apiKey: "", endpoint: "https://eventra.example.com/cli" }));
    await init();
    expect(readConfig()).toEqual({
      endpoint: "https://eventra.example.com/cli",
      events: [],
      functionWrappers: [],
      plugins: [],
      sync: {
        include: ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
        exclude: [...INIT_EXCLUDE],
      },
    });
  });

  it("hands saveConfig a config without a sinks key when nothing was chosen", async () => {
    writePackage({ dependencies: { "posthog-js": "1" } });
    prompt.mockImplementation(answersFor([]));
    await init();
    expect(saved.configs).toHaveLength(1);
    expect("sinks" in (saved.configs[0] as object)).toBe(false);
  });

  it("hands saveConfig the sinks that were chosen", async () => {
    writePackage({ dependencies: { "posthog-js": "1" } });
    prompt.mockImplementation(answersFor(["posthog"]));
    await init();
    expect((saved.configs[0] as { sinks: unknown }).sinks).toEqual([{ preset: "posthog" }]);
  });

  it("prints the intro, what was found and the next step", async () => {
    writePackage({ dependencies: { "posthog-js": "1", "posthog-node": "5", "react-ga4": "3" } });
    prompt.mockImplementation(answersFor(["posthog"]));
    await init();
    const text = output();
    expect(text).toContain("Initializing Eventra...");
    expect(text).toContain("Found analytics in package.json: posthog-js, posthog-node; react-ga4");
    expect(text).toContain("Eventra detects @eventra_dev/eventra-sdk usage:");
    expect(text).toContain('• tracker.track("event.name")');
    expect(text).toContain("• function wrappers → Eventra.track()");
    expect(text).toContain("• cross-file propagation chains");
    expect(text).toContain("eventra.json created");
    expect(text).toContain("sinks: posthog");
    expect(text).toContain("Run `eventra sync`");
  });

  it("words the checkbox choices and question", async () => {
    writePackage({ dependencies: { "posthog-js": "1", "posthog-node": "5" } });
    prompt.mockImplementation(answersFor(["posthog"]));
    await init();
    const [question] = prompt.mock.calls[1][0];
    expect(question).toMatchObject({
      type: "checkbox",
      name: "presets",
      message: "Also read events from these analytics calls (sinks):",
    });
    expect(question.choices[0].name).toBe("posthog (posthog-js, posthog-node)");
  });

  it("saves a typed API key to the gitignored local file and says so", async () => {
    prompt.mockImplementation(async () => ({ apiKey: "k-123", endpoint: "https://api.eventra.dev/api/v1/cli/events" }));
    await init();
    expect(JSON.parse(fs.readFileSync(path.join(cwd, "eventra.local.json"), "utf8")).apiKey).toBe("k-123");
    expect(fs.readFileSync(path.join(cwd, ".gitignore"), "utf8")).toContain("eventra.local.json");
    expect(output()).toContain("API key saved to eventra.local.json (added to .gitignore)");
  });

  it("writes no local file and prints nothing about a key when none was typed", async () => {
    prompt.mockImplementation(answersFor(undefined));
    await init();
    expect(fs.existsSync(path.join(cwd, "eventra.local.json"))).toBe(false);
    expect(output()).not.toContain("API key saved");
  });

  it("hands saveConfig exactly the documented config when no analytics is found", async () => {
    prompt.mockImplementation(async () => ({ apiKey: "", endpoint: "https://eventra.example.com/cli" }));
    await init();
    expect(saved.configs).toEqual([
      {
        endpoint: "https://eventra.example.com/cli",
        events: [],
        functionWrappers: [],
        sync: {
          include: ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
          exclude: [...INIT_EXCLUDE],
        },
      },
    ]);
  });

  it("prints its messages in this exact order, blank lines included", async () => {
    prompt.mockImplementation(answersFor(undefined));
    await init();
    // eslint-disable-next-line no-control-regex
    const lines = log.mock.calls.map((call) => String(call[0]).replace(/\u001b\[[0-9;]*m/g, ""));
    expect(lines).toEqual([
      "Initializing Eventra...",
      "",
      "Eventra detects @eventra_dev/eventra-sdk usage:",
      '• tracker.track("event.name")',
      "• function wrappers → Eventra.track()",
      "• cross-file propagation chains",
      "",
      "eventra.json created",
      "",
      "Run `eventra sync`",
    ]);
  });
});

describe("init: framework plugins", () => {
  const FRAMEWORKS: Array<[string, string]> = [
    ["vue", "@eventra_dev/cli-plugin-vue"],
    ["svelte", "@eventra_dev/cli-plugin-svelte"],
    ["astro", "@eventra_dev/cli-plugin-astro"],
    ["@angular/core", "@eventra_dev/cli-plugin-angular"],
  ];
  const installedOnly = (...plugins: string[]) => (plugin: string) => plugins.includes(plugin);

  it.each(FRAMEWORKS)("enables the plugin for %s when it is installed", async (dependency, plugin) => {
    writePackage({ dependencies: { [dependency]: "1" } });
    await init({ yes: true, isPluginInstalled: installedOnly(plugin) });

    expect(readConfig().plugins).toEqual([plugin]);
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain(`plugins: ${plugin}`);
    expect(out).not.toContain("npm install");
  });

  it.each(FRAMEWORKS)("does not write the plugin for %s when it is not installed, and says what to do", async (dependency, plugin) => {
    writePackage({ dependencies: { [dependency]: "1" } });
    await init({ yes: true, isPluginInstalled: installedOnly() });

    // `sync` stops on a plugin it cannot load, so an init followed by a sync must not be set up to fail
    expect(readConfig().plugins).toEqual([]);
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain(`npm install -D ${plugin}`);
    expect(out).toContain(`add "${plugin}" to "plugins" in eventra.json`);
    expect(out).not.toContain("plugins: @eventra_dev");
  });

  it.each([
    ["nuxt", "@eventra_dev/cli-plugin-vue"],
    ["@sveltejs/kit", "@eventra_dev/cli-plugin-svelte"],
    ["@angular/cli", "@eventra_dev/cli-plugin-angular"],
  ])("finds the plugin for a project that lists only %s", async (dependency, plugin) => {
    writePackage({ devDependencies: { [dependency]: "1" } });
    await init({ yes: true, isPluginInstalled: () => true });
    expect(readConfig().plugins).toEqual([plugin]);
  });

  it("lists a plugin once when two dependencies ask for it (vue and nuxt)", async () => {
    writePackage({ dependencies: { vue: "3", nuxt: "3" } });
    await init({ yes: true, isPluginInstalled: () => true });
    expect(readConfig().plugins).toEqual(["@eventra_dev/cli-plugin-vue"]);
  });

  it("does not write the Angular plugin on a Node that cannot load it, and says why", async () => {
    writePackage({ dependencies: { "@angular/core": "1", vue: "1" } });
    await init({ yes: true, isPluginInstalled: () => true, nodeVersion: "18.18.0" });

    expect(readConfig().plugins).toEqual(["@eventra_dev/cli-plugin-vue"]);
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain("@eventra_dev/cli-plugin-angular was not added");
    expect(out).toContain("18.18.0");
  });

  it("writes the Angular plugin on a Node that can load it", async () => {
    writePackage({ dependencies: { "@angular/core": "1" } });
    await init({ yes: true, isPluginInstalled: () => true, nodeVersion: "22.12.0" });
    expect(readConfig().plugins).toEqual(["@eventra_dev/cli-plugin-angular"]);
    expect(log.mock.calls.flat().join("\n")).not.toContain("was not added");
  });

  it("splits several frameworks into installed and missing", async () => {
    writePackage({ dependencies: { vue: "1", svelte: "1" } });
    await init({ yes: true, isPluginInstalled: installedOnly("@eventra_dev/cli-plugin-vue") });

    expect(readConfig().plugins).toEqual(["@eventra_dev/cli-plugin-vue"]);
    expect(log.mock.calls.flat().join("\n")).toContain("npm install -D @eventra_dev/cli-plugin-svelte");
  });

  it("writes no plugins and prints nothing about them when no framework is found", async () => {
    writePackage({ dependencies: { react: "19" } });
    await init({ yes: true, isPluginInstalled: installedOnly() });
    expect(readConfig().plugins).toEqual([]);
    expect(log.mock.calls.flat().join("\n")).not.toContain("plugins:");
    expect(log.mock.calls.flat().join("\n")).not.toContain("npm install");
  });

  it("the real check finds a plugin installed in the project, and not one that is not", () => {
    const dir = path.join(cwd, "node_modules", "@eventra_dev", "cli-plugin-fake");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@eventra_dev/cli-plugin-fake", main: "index.js" }));
    fs.writeFileSync(path.join(dir, "index.js"), "module.exports = {};");
    expect(isInstalled("@eventra_dev/cli-plugin-fake")).toBe(true);
    expect(isInstalled("@eventra_dev/cli-plugin-surely-not-installed")).toBe(false);
  });
});

describe("init: existing eventra.json and --yes", () => {
  const existing = { apiKey: "", endpoint: "x", events: ["keep.me"], functionWrappers: [], plugins: ["@eventra_dev/cli-plugin-vue"] };

  it("asks before overwriting and keeps the file on no", async () => {
    fs.writeFileSync(path.join(cwd, "eventra.json"), JSON.stringify(existing));
    prompt.mockResolvedValueOnce({ overwrite: false });
    await init();

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(readConfig().events).toEqual(["keep.me"]);
    expect(readConfig().plugins).toEqual(["@eventra_dev/cli-plugin-vue"]);
  });

  it("overwrites only after an explicit yes", async () => {
    fs.writeFileSync(path.join(cwd, "eventra.json"), JSON.stringify(existing));
    prompt.mockImplementation(async (questions: Array<{ name: string }>) =>
      questions[0].name === "overwrite"
        ? { overwrite: true }
        : { apiKey: "", endpoint: "https://api.eventra.dev/api/v1/cli/events" },
    );
    await init();

    expect(readConfig().events).toEqual([]);
    expect(readConfig().plugins).toEqual([]);
  });

  it("--yes never prompts and never overwrites an existing file", async () => {
    fs.writeFileSync(path.join(cwd, "eventra.json"), JSON.stringify(existing));
    await init({ yes: true });

    expect(prompt).not.toHaveBeenCalled();
    expect(readConfig().events).toEqual(["keep.me"]);
  });

  it("--yes creates a config with defaults and every detected preset, without prompting", async () => {
    writePackage({ dependencies: { "posthog-js": "1", react: "19" } });
    await init({ yes: true });

    expect(prompt).not.toHaveBeenCalled();
    // no key and no default endpoint in the committed file: `send` falls back to Eventra Cloud itself
    expect(readConfig()).not.toHaveProperty("apiKey");
    expect(readConfig()).not.toHaveProperty("endpoint");
    expect(readConfig().sinks).toEqual([{ preset: "posthog" }]);
  });

  it("--yes with nothing detected writes no sinks", async () => {
    writePackage({ dependencies: { react: "19" } });
    await init({ yes: true });

    expect(prompt).not.toHaveBeenCalled();
    expect(readConfig().sinks).toBeUndefined();
  });
});



import { nodeCanLoadAngularPlugin } from "../../src/cli/init";

describe("nodeCanLoadAngularPlugin", () => {
  it("follows the Node versions that can require() an ES module", () => {
    expect(["18.18.0", "20.11.0", "20.19.0", "21.7.3", "22.11.0", "22.12.0", "23.0.0", "24.11.1"].map(nodeCanLoadAngularPlugin)).toEqual([
      false, false, true, false, false, true, true, true,
    ]);
  });
});
