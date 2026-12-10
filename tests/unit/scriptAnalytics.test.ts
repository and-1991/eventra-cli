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

  it("finds the Segment, Amplitude and PostHog snippets, each by its own loader", async () => {
    write("a/segment.html", `<script>!function(){var i="analytics",analytics=window[i]=window[i]||[];t.src="https://cdn.segment.com/analytics.js/v1/" + key + "/analytics.min.js"}();</script>`);
    write("b/amplitude.html", `<script src="https://cdn.amplitude.com/script/KEY.js"></script>`);
    write("c/posthog.ts", `p.src=s.api_host.replace(".i.posthog.com","-assets.i.posthog.com")+"/static/array.js"`);
    write("d/old-amplitude.html", `<script src="https://cdn.amplitude.com/libs/analytics-browser-2.11.1-min.js.gz"></script>`);
    write("e/old-posthog.html", `<script>!function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[])}(document,window.posthog||[]);</script>`);
    expect(await detectScriptPresets(root, INIT_EXCLUDE, new Set())).toEqual([
      { preset: "segment", file: "a/segment.html" },
      { preset: "amplitude", file: "b/amplitude.html" },
      { preset: "posthog", file: "c/posthog.ts" },
    ]);
    for (const [file, preset] of [["d/old-amplitude.html", "amplitude"], ["e/old-posthog.html", "posthog"]]) {
      const other = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-script-one-"));
      try {
        write(file, fs.readFileSync(path.join(root, file), "utf8"), other);
        expect(await detectScriptPresets(other, INIT_EXCLUDE, new Set())).toEqual([{ preset, file }]);
      } finally {
        fs.rmSync(other, { recursive: true, force: true });
      }
    }
  });

  it("does not take an npm import or a mention of the vendor for a snippet", async () => {
    write("src/a.ts", `import posthog from "posthog-js"; import { AnalyticsBrowser } from "@segment/analytics-next"; import * as amplitude from "@amplitude/analytics-browser";\nposthog.init(key, { api_host: "https://us.i.posthog.com" });`);
    expect(await detectScriptPresets(root, INIT_EXCLUDE, new Set())).toEqual([]);
  });

  it("looks for nothing when package.json already gave the preset", async () => {
    write("page.ts", LOADER);
    expect(await detectScriptPresets(root, INIT_EXCLUDE, new Set(["ga4"]))).toEqual([]);
  });
});
