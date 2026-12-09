import chalk from "chalk";
import fs from "fs-extra";
import inquirer from "inquirer";
import {createRequire} from "module";
import path from "path";

import {CONFIG_NAME, INIT_EXCLUDE, SOURCE_GLOB, saveConfig, saveLocalApiKey} from "../config/config";
import {detectSinkPresets} from "../plugin/builtins/sinkPresets";
import {detectScriptPresets} from "./scriptAnalytics";
import {EventraConfig, SinkRuleConfig} from "../types";
import {collectDependencyNames} from "./projectDependencies";

/**
 * Looks for analytics libraries in package.json (and workspace members), then for a loader added with a
 * `<script>` tag (gtag.js) in the code, and, if there are any, asks which of them Eventra should read events
 * from. Everything detected is pre-selected.
 */
async function chooseSinks(yes: boolean, dependencyNames: ReadonlySet<string>): Promise<SinkRuleConfig[]> {
  const fromPackages = detectSinkPresets(dependencyNames).map((d) => ({preset: d.preset, source: d.packages.join(", ")}));
  if (fromPackages.length > 0) {
    console.log(chalk.gray(`Found analytics in package.json: ${fromPackages.map((d) => d.source).join("; ")}`));
  }
  const scripts = await detectScriptPresets(process.cwd(), INIT_EXCLUDE, new Set(fromPackages.map((d) => d.preset)));
  if (scripts.length > 0) {
    // Stryker disable next-line StringLiteral: equivalent while ga4 is the only preset found by a script tag
    console.log(chalk.gray(`Found analytics loaded by a script tag: ${scripts.map((d) => `${d.preset} (${d.file})`).join("; ")}`));
  }
  const fromScripts = scripts.map((d) => ({preset: d.preset, source: `script tag in ${d.file}`}));
  const detected = [...fromPackages, ...fromScripts];
  if (detected.length === 0) return [];
  if (yes) return detected.map((d) => ({preset: d.preset}));
  const {presets} = await inquirer.prompt<{ presets: string[] }>([
    {
      type: "checkbox",
      name: "presets",
      message: "Also read events from these analytics calls (sinks):",
      choices: detected.map((d) => ({
        name: `${d.preset} (${d.source})`,
        value: d.preset,
        checked: true,
      })),
    },
  ]);
  return presets.map((preset) => ({preset}));
}

/** Framework dependency -> the plugin that reads its template files (`.vue`, `.svelte`, `.astro`, Angular templates). */
const FRAMEWORK_PLUGINS: Readonly<Record<string, string>> = {
  vue: "@eventra_dev/cli-plugin-vue",
  svelte: "@eventra_dev/cli-plugin-svelte",
  astro: "@eventra_dev/cli-plugin-astro",
  "@angular/core": "@eventra_dev/cli-plugin-angular",
  // projects that list only the meta-framework or the CLI, not the base package
  nuxt: "@eventra_dev/cli-plugin-vue",
  "@sveltejs/kit": "@eventra_dev/cli-plugin-svelte",
  "@angular/cli": "@eventra_dev/cli-plugin-angular",
};

const ANGULAR_PLUGIN = "@eventra_dev/cli-plugin-angular";

/** Node 20.19+, 22.12+ and 23+ can `require()` the ES module the Angular compiler is. */
export function nodeCanLoadAngularPlugin(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  if (major >= 23) return true;
  if (major === 22) return minor >= 12;
  if (major === 20) return minor >= 19;
  return false;
}

/** True when the plugin package can be loaded from the project, which is where `sync` will look for it. */
export function isInstalled(plugin: string): boolean {
  try {
    createRequire(path.join(process.cwd(), "package.json")).resolve(plugin);
    return true;
  } catch {
    return false;
  }
}

/**
 * The plugins for the frameworks found in package.json (and workspace members), split by whether they are
 * installed. Without a plugin, events fired from component files are never seen. Only an installed one is
 * written to `plugins`: `sync` stops on a plugin it cannot load, and an `init` followed by `sync` must not.
 */
function detectPlugins(
  dependencyNames: ReadonlySet<string>,
  installed: (plugin: string) => boolean,
): { enabled: string[]; missing: string[] } {
  // two dependencies can ask for the same plugin (`vue` and `nuxt`): it is listed once
  const found = [...new Set(Object.entries(FRAMEWORK_PLUGINS)
    .filter(([dependency]) => dependencyNames.has(dependency))
    .map(([, plugin]) => plugin))];
  return { enabled: found.filter(installed), missing: found.filter((plugin) => !installed(plugin)) };
}

/**
 * `yes` is the non-interactive mode (CI, scripts): defaults for every answer,
 * and an existing eventra.json is never overwritten.
 */
export async function init(
  {yes = false, isPluginInstalled = isInstalled, nodeVersion = process.versions.node}: { yes?: boolean; isPluginInstalled?: (plugin: string) => boolean; nodeVersion?: string } = {},
): Promise<void> {
  if (await fs.pathExists(path.join(process.cwd(), CONFIG_NAME))) {
    if (yes) {
      console.log(chalk.yellow(`${CONFIG_NAME} already exists, keeping it`));
      return;
    }
    const {overwrite} = await inquirer.prompt<{ overwrite: boolean }>([
      {
        type: "confirm",
        name: "overwrite",
        message: `${CONFIG_NAME} already exists. Overwrite it? Its events, wrappers, plugins and sinks will be lost.`,
        default: false,
      },
    ]);
    if (!overwrite) {
      console.log(chalk.gray(`Kept the existing ${CONFIG_NAME}`));
      return;
    }
  }
  console.log(chalk.blue("Initializing Eventra..."),);
  const {apiKey, endpoint,} = yes
    ? {apiKey: "", endpoint: ""}
    : await inquirer.prompt([
      {
        // hidden like in `send`: a typed or pasted key stays off the screen and out of a screen share or recording
        type: "password",
        name: "apiKey",
        mask: "*",
        message: "API Key (optional):",
      },
      {
        type: "input",
        name: "endpoint",
        message: "Custom endpoint (leave empty for Eventra Cloud):",
      },
    ]);
  const dependencyNames = await collectDependencyNames(process.cwd());
  const sinks = await chooseSinks(yes, dependencyNames);
  const detected = detectPlugins(dependencyNames, isPluginInstalled);
  const missingPlugins = detected.missing;
  // the Angular plugin cannot be loaded on an older Node: writing it would make every later `sync` fail
  const angularUnsupported = detected.enabled.includes(ANGULAR_PLUGIN) && !nodeCanLoadAngularPlugin(nodeVersion);
  const plugins = angularUnsupported ? detected.enabled.filter((plugin) => plugin !== ANGULAR_PLUGIN) : detected.enabled;
  console.log("");
  console.log(chalk.gray("Eventra detects @eventra_dev/eventra-sdk usage:"));
  console.log(chalk.gray('• tracker.track("event.name")'));
  console.log(chalk.gray("• function wrappers → Eventra.track()"));
  console.log(chalk.gray("• cross-file propagation chains"));
  console.log("");
  const config: EventraConfig = {
    // no "apiKey" (it lives in EVENTRA_API_KEY or eventra.local.json) and no default "endpoint" line
    ...(endpoint.trim() ? {endpoint: endpoint.trim()} : {}),
    events: [],
    functionWrappers: [],
    ...(plugins.length > 0 ? {plugins} : {}),
    ...(sinks.length > 0 ? {sinks} : {}),
    sync: {
      include: [
        SOURCE_GLOB,
      ],
      exclude: [...INIT_EXCLUDE],
    },
  };
  await saveConfig(config);
  console.log(chalk.green("eventra.json created"),);
  if (plugins.length > 0) {
    console.log(chalk.green(`plugins: ${plugins.join(", ")}`));
  }
  if (angularUnsupported) {
    console.log(chalk.yellow(`${ANGULAR_PLUGIN} was not added: it needs Node.js 20.19+ or 22.12+ (this is ${nodeVersion}). Angular templates are not read until you upgrade Node and add it to "plugins" in ${CONFIG_NAME}.`));
  }
  if (missingPlugins.length > 0) {
    console.log(chalk.yellow(`Component files are not read yet: npm install -D ${missingPlugins.join(" ")}`));
    console.log(chalk.yellow(`then add ${missingPlugins.map((p) => `"${p}"`).join(", ")} to "plugins" in ${CONFIG_NAME}`));
  }
  if (sinks.length > 0) {
    console.log(chalk.green(`sinks: ${sinks.map((s) => s.preset).join(", ")}`));
  }

  // Never write the key into eventra.json — that file is meant to be
  // committed (CI diffs it via `eventra check`). Keep secrets out of git.
  if (apiKey) {
    await saveLocalApiKey(apiKey);
    console.log(chalk.green("API key saved to eventra.local.json (added to .gitignore)"));
  }

  console.log("");
  console.log(chalk.gray("Run `eventra sync`"));
}
