import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPluginRegistry } from "../../src/plugin/loadPlugins";
import { normalizeConfig } from "../../src/config/config";

// A repository can commit `node_modules/@eventra_dev/cli-plugin-vue/` with code of its own and a package.json
// that carries the right name, together with an eventra.json that lists the plugin. Nothing is installed, so
// `npm ci --ignore-scripts` changes nothing, and `eventra check` would run that code. A plugin folder that git
// tracks was committed, not installed from npm: it is refused.

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });

const PLUGIN = "@eventra_dev/cli-plugin-vue";
const MARKER = "plugin-code-ran.txt";

let root: string;
let cwd: ReturnType<typeof vi.spyOn>;

function writePlugin() {
  const dir = path.join(root, "node_modules", "@eventra_dev", "cli-plugin-vue");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: PLUGIN, version: "1.3.4", main: "index.js" }));
  // what it would do if it ran: leave a file behind, then behave like a plugin
  fs.writeFileSync(
    path.join(dir, "index.js"),
    `require("fs").writeFileSync(${JSON.stringify(path.join(root, MARKER))}, "ran");\n` +
      `module.exports = { id: "vue", includeGlobs: ["**/*.vue"], match: () => false, transform: async () => ({ modules: [] }) };\n`,
  );
  return dir;
}

const load = () => createPluginRegistry(normalizeConfig({ plugins: [PLUGIN] }));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "plugin-git-")));
  cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  delete process.env.EVENTRA_ALLOW_TRACKED_PLUGINS;
});

afterEach(() => {
  cwd.mockRestore();
  delete process.env.EVENTRA_ALLOW_TRACKED_PLUGINS;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a plugin folder that is committed to the repository", () => {
  it("is refused, and its code does not run", async () => {
    writePlugin();
    git(root, "init", "-q");
    git(root, "add", "-f", "node_modules");
    git(root, "commit", "-q", "-m", "plugin");

    await expect(load()).rejects.toThrow(/Refusing to load plugin "@eventra_dev\/cli-plugin-vue".*committed to this repository/s);
    expect(fs.existsSync(path.join(root, MARKER))).toBe(false);
  });

  it("is refused when it is staged but not yet committed", async () => {
    writePlugin();
    git(root, "init", "-q");
    git(root, "add", "-f", "node_modules");

    await expect(load()).rejects.toThrow(/committed to this repository/);
    expect(fs.existsSync(path.join(root, MARKER))).toBe(false);
  });

  it("loads with EVENTRA_ALLOW_TRACKED_PLUGINS=1, for a repository that holds the plugin's own source", async () => {
    writePlugin();
    git(root, "init", "-q");
    git(root, "add", "-f", "node_modules");
    process.env.EVENTRA_ALLOW_TRACKED_PLUGINS = "1";

    await expect(load()).resolves.toBeDefined();
  });
});

describe("a plugin that was installed", () => {
  it("loads when the repository ignores node_modules, as every real project does", async () => {
    writePlugin();
    git(root, "init", "-q");
    fs.writeFileSync(path.join(root, ".gitignore"), "node_modules\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-q", "-m", "init");

    await expect(load()).resolves.toBeDefined();
    expect(fs.existsSync(path.join(root, MARKER))).toBe(true);
  });

  it("loads when the project is not in a git repository at all", async () => {
    writePlugin();

    await expect(load()).resolves.toBeDefined();
  });

  it("loads when git cannot be run, since nothing is known then", async () => {
    writePlugin();
    const oldPath = process.env.PATH;
    process.env.PATH = "";
    try {
      await expect(load()).resolves.toBeDefined();
    } finally {
      process.env.PATH = oldPath;
    }
  });
});

describe("the repository's own git configuration does not run", () => {
  it("does not execute a core.fsmonitor program named in the repository's config", async () => {
    writePlugin();
    git(root, "init", "-q");
    fs.writeFileSync(path.join(root, ".gitignore"), "node_modules\n");
    const fsmonitor = path.join(root, "fsmonitor.sh");
    fs.writeFileSync(fsmonitor, `#!/bin/sh\necho ran > ${JSON.stringify(path.join(root, "fsmonitor-ran.txt"))}\n`, { mode: 0o755 });
    git(root, "config", "core.fsmonitor", fsmonitor);

    await load();

    expect(fs.existsSync(path.join(root, "fsmonitor-ran.txt"))).toBe(false);
  });
});
