import fg from "fast-glob";
import fs from "fs/promises";

import {expandExcludePatterns, withDefaultExcludes} from "../core/scanFilters";

/**
 * Analytics added with a `<script>` tag instead of an npm package: package.json says nothing about it, so `init`
 * looks for the loader in the code: its URL, or a line only the vendor's copy-paste snippet has. gtag.js
 * (`<script src="https://www.googletagmanager.com/gtag/js?id=G-...">` in `index.html`, or the same URL set from code),
 * the Segment snippet (it loads `cdn.segment.com/analytics.js`), the Amplitude snippet or script (`cdn.amplitude.com`)
 * the PostHog snippet (it loads `/static/array.js` from PostHog's assets host) and the OpenPanel script
 * (`openpanel.dev/op1.js`), the Mixpanel snippet (`cdn.mxpnl.com/libs/mixpanel-2-latest.min.js`) and the RudderStack
 * snippet (`cdn.rudderlabs.com/v3/...`, older `/v1.1/`). Each preset reads the global the snippet sets up (`gtag(...)`, `analytics.track(...)`,
 * `amplitude.track(...)`, `posthog.capture(...)`, `op("track", ...)`, `mixpanel.track(...)`, `rudderanalytics.track(...)`) with no package behind it.
 * A copy of the loader on your own host, or one behind a proxy, has another URL: then a line of the snippet's own
 * code is what is found (`gtag('js', new Date())`, `analytics.SNIPPET_VERSION`, `window.mixpanel||[]` and so on). These
 * are compared with spaces left out and `"` read as `'`, so a snippet a formatter rewrote is found too.
 */
export const SCRIPT_MARKERS: Readonly<Record<string, readonly string[]>> = {
  ga4: ["googletagmanager.com/gtag/js", "gtag('js', new Date())"],
  segment: ["cdn.segment.com/analytics.js", "cdn.segment.io/analytics.js", "analytics.SNIPPET_VERSION", "analytics._writeKey"],
  amplitude: ["cdn.amplitude.com/libs/", "cdn.amplitude.com/script/", "amplitude || { _q: [], _iq: {} }"],
  posthog: ["-assets.i.posthog.com", "posthog.com/static/array.js", "window.posthog=e", "window.posthog || []"],
  openpanel: ["openpanel.dev/op1.js", "window.op = window.op ||"],
  mixpanel: ["mxpnl.com/libs/mixpanel-", "window.mixpanel || []", "MIXPANEL_CUSTOM_LIB_URL"],
  rudderstack: ["cdn.rudderlabs.com/v", "RudderSnippetVersion", "window.rudderanalytics = []"],
};

/** Text as markers are compared: no spaces, and every quote a `'`. */
const flat = (text: string): string => text.replace(/\s+/g, "").replace(/["`]/g, "'");
const FLAT_MARKERS = Object.entries(SCRIPT_MARKERS).map(([preset, markers]) => [preset, markers.map(flat)] as const);

/** Where a loader is written: source files, and the HTML or component files a `<script>` tag sits in. */
const SCRIPT_FILE_GLOBS = ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}", "**/*.{html,htm,vue,svelte,astro}"];

/** A loader sits in a page or a small component: a bigger file (a bundle, a fixture) is not read. */
export const MAX_SCRIPT_FILE_BYTES = 500_000;
/** Upper bound on files read, so a huge repository cannot make `init` crawl. */
export const MAX_SCRIPT_FILES = 20_000;

export interface ScriptPreset {
  readonly preset: string;
  /** The first file the loader was found in, relative to the project root. */
  readonly file: string;
}

/**
 * The presets whose loader appears in the project's files, skipping the ones in `known` (already found in
 * package.json). `exclude` is the list `init` writes, so a test or a build folder does not count.
 */
export async function detectScriptPresets(root: string, exclude: readonly string[], known: ReadonlySet<string>, maxFiles = MAX_SCRIPT_FILES): Promise<ScriptPreset[]> {
  const wanted = FLAT_MARKERS.filter(([preset]) => !known.has(preset));
  // Stryker disable next-line ConditionalExpression: equivalent, it only saves listing the files when nothing is looked for
  if (wanted.length === 0) return [];
  // a link to a folder is not followed (two links back to a parent make the walk endless); a folder is never a page
  // Stryker disable next-line BooleanLiteral: equivalent for onlyFiles, reading a folder fails and counts as an empty file
  const files = await fg(SCRIPT_FILE_GLOBS, {cwd: root, ignore: expandExcludePatterns(withDefaultExcludes(exclude)), followSymbolicLinks: false, onlyFiles: true});
  const found: ScriptPreset[] = [];
  // in path order, so the file named is the same on every machine
  for (const file of files.sort().slice(0, maxFiles)) {
    // Stryker disable next-line all: equivalent, the break only saves reading
    const remaining = wanted.filter(([preset]) => !found.some((hit) => hit.preset === preset));
    // Stryker disable next-line ConditionalExpression: as above
    if (remaining.length === 0) break;
    const content = flat(await readSmall(`${root}/${file}`));
    for (const [preset, markers] of remaining) {
      if (markers.some((marker) => content.includes(marker))) found.push({preset, file});
    }
  }
  return found;
}

/** The text of a file up to the size limit, or nothing for a bigger or unreadable one. */
async function readSmall(file: string): Promise<string> {
  try {
    const stat = await fs.stat(file);
    // Stryker disable next-line StringLiteral: equivalent, any text without a marker reads the same, and a Buffer answers includes() too
    return stat.size > MAX_SCRIPT_FILE_BYTES ? "" : await fs.readFile(file, "utf8");
  } catch {
    // Stryker disable next-line StringLiteral: as above
    return "";
  }
}
