import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { detectScriptPresets, MAX_SCRIPT_FILE_BYTES } from "../../src/cli/scriptAnalytics";
import { INIT_EXCLUDE } from "../../src/config/config";

const LOADER = 'const src = "https://www.googletagmanager.com/gtag/js?id=G-1";';
let root: string;
let outside: string;

function write(rel: string, content: string, base = root) {
  fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
  fs.writeFileSync(path.join(base, rel), content);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-script-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-script-out-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("detectScriptPresets", () => {
  it("names the first file in path order, not in the order the folders are walked", async () => {
    write("z.html", `<script src="https://www.googletagmanager.com/gtag/js?id=G-1"></script>`);
    write("a/b/page.ts", LOADER);
    expect(await detectScriptPresets(root, INIT_EXCLUDE, new Set())).toEqual([{ preset: "ga4", file: "a/b/page.ts" }]);
  });

  it("reads a file of exactly the size limit and skips one byte more", async () => {
    write("src/exact.ts", LOADER + " ".repeat(MAX_SCRIPT_FILE_BYTES - LOADER.length));
    expect(await detectScriptPresets(root, INIT_EXCLUDE, new Set())).toEqual([{ preset: "ga4", file: "src/exact.ts" }]);
    write("src/exact.ts", LOADER + " ".repeat(MAX_SCRIPT_FILE_BYTES - LOADER.length + 1));
    expect(await detectScriptPresets(root, INIT_EXCLUDE, new Set())).toEqual([]);
  });

  it("reads no more files than the limit", async () => {
    write("a.ts", "export {};");
    write("b.ts", LOADER);
    expect(await detectScriptPresets(root, INIT_EXCLUDE, new Set(), 1)).toEqual([]);
    expect(await detectScriptPresets(root, INIT_EXCLUDE, new Set(), 2)).toEqual([{ preset: "ga4", file: "b.ts" }]);
  });

  it("does not follow a link to a folder outside the project", async () => {
    write("page.ts", LOADER, outside);
    fs.symlinkSync(outside, path.join(root, "linked"));
    expect(await detectScriptPresets(root, INIT_EXCLUDE, new Set())).toEqual([]);
  });

  it("looks for nothing when package.json already gave the preset", async () => {
    write("page.ts", LOADER);
    expect(await detectScriptPresets(root, INIT_EXCLUDE, new Set(["ga4"]))).toEqual([]);
  });
});
