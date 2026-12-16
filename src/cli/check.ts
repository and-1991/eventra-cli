import chalk from "chalk";

import type { IdentityUsage } from "../analysis/shared/types";

import { normalizeDynamicEvents } from "../analysis/sdk/eventraSdk";
import { requireConfig, saveConfig } from "../config/config";
import { scanProject } from "../core/projectScanner";
import { buildConfigFromScan } from "../core/scanResults";
import { describeProblems, hasStrictProblems, plural, reportAcceptedDynamic, printable, reportIgnored, reportPluginNotes, reportRejectedNames, reportNothingScanned, reportPartial, reportRedeclarations, reportSkipped, reportSyntaxErrors, reportUnreadComponents } from "../core/skipped";

function diffSets(found: Set<string>, known: Set<string>): { added: string[]; removed: string[] } {
  return {
    added: [...found].filter((e) => !known.has(e)),
    removed: [...known].filter((e) => !found.has(e)),
  };
}

/**
 * A tip, never a failure: the code calls the SDK's `track()` but no call can carry a user id and nothing calls
 * `identify()` or `withUser()`, so the dashboard cannot count users. Silent when any call may pass a `userId`.
 */
export function identifyHint(usage: IdentityUsage): string | null {
  if (usage.trackCalls === 0 || usage.trackCallsWithUser > 0 || usage.identityCalls > 0) return null;
  return (
    "Tip: no Eventra track() call passes a userId and nothing calls identify() or withUser(), so the dashboard " +
    "cannot count users. Call tracker.identify(userId) after sign-in (withUser() on a server): " +
    "https://eventra.dev/docs#sdk-identify"
  );
}

export async function check({ fix = false, strict = false }: { fix?: boolean; strict?: boolean } = {}) {
  const config = await requireConfig();
  if (!config) return;
  console.log(chalk.blue("Checking events and function wrappers..."));
  const { engine, plugins, skipped, ignored, syntaxErrors, unread, partial, redeclarations, files, notes: pluginNotes } = await scanProject(config);
  const nothingScanned = files.length === 0;
  const rejected = plugins.attributeToSources(engine.getAllRejectedNames());
  const dynamic = engine.getAllDynamicOccurrences();
  const reportNotes = (): void => {
    if (nothingScanned) reportNothingScanned(config.sync.include);
    reportUnreadComponents(unread);
    reportPartial(partial);
    reportSyntaxErrors(syntaxErrors);
    reportRedeclarations(redeclarations);
    reportRejectedNames(rejected);
    reportPluginNotes(pluginNotes);
    reportAcceptedDynamic(problems);
  };
  await plugins.runDynamicEventReporters(dynamic);
  const problems = { skipped, ignored, syntaxErrors, rejected, dynamic, unread, partial, redeclarations, nothingScanned, dynamicDeclared: normalizeDynamicEvents(config.dynamicEvents).length > 0 };
  const notes = describeProblems(problems);
  const strictFailure = strict && hasStrictProblems(problems);
  const incomplete = skipped.length > 0 || unread.length > 0 || partial.length > 0 || redeclarations.length > 0 || nothingScanned;

  const foundEvents = new Set(engine.getAllEvents());
  const knownEvents = new Set(config.events ?? []);
  const eventDiff = diffSets(foundEvents, knownEvents);

  const foundWrappers = new Set(engine.getAllFunctionWrappers());
  const knownWrappers = new Set(config.functionWrappers?.map((w) => w.name) ?? []);
  const wrapperDiff = diffSets(foundWrappers, knownWrappers);

  // With skipped files the scan is incomplete: a known event that was not found
  // may simply live in a skipped file, so it is not reported as removed.
  const unverified = incomplete ? eventDiff.removed.length + wrapperDiff.removed.length : 0;
  if (incomplete) {
    eventDiff.removed = [];
    wrapperDiff.removed = [];
  }

  // a file that was not analysed may hold the identify() call: say nothing rather than something false
  const tip = incomplete || syntaxErrors.length > 0 ? null : identifyHint(engine.getIdentityUsage());

  if (fix) {
    await saveConfig(buildConfigFromScan(config, engine, { preserveKnown: incomplete }));
    console.log(chalk.green("Synced"));
    reportSkipped(skipped);
    reportIgnored(ignored);
    reportNotes();
    if (tip) console.error(chalk.gray(tip));
    if (notes.length > 0) console.error(chalk.yellow(`The scan was not clean: ${notes.join(", ")}.`));
    if (strictFailure) process.exitCode = 1;
    return;
  }

  let hasDiff = false;

  if (eventDiff.added.length || eventDiff.removed.length) {
    hasDiff = true;
    console.log(chalk.blue("\nEvents:"));
    eventDiff.added.forEach((e) => console.log(chalk.red(`+ ${printable(e)}`)));
    eventDiff.removed.forEach((e) => console.log(chalk.yellow(`- ${printable(e)}`)));
  }

  if (wrapperDiff.added.length || wrapperDiff.removed.length) {
    hasDiff = true;
    console.log(chalk.blue("\nFunction wrappers:"));
    wrapperDiff.added.forEach((w) => console.log(chalk.red(`+ ${printable(w)}`)));
    wrapperDiff.removed.forEach((w) => console.log(chalk.yellow(`- ${printable(w)}`)));
  }

  reportSkipped(skipped);
  reportIgnored(ignored);
  reportNotes();
  if (tip) console.error(chalk.gray(tip));
  if (unverified > 0) {
    console.error(
      chalk.gray(`${plural(unverified, "known entry", "known entries")} could not be verified because files were skipped or not read.`),
    );
  }

  if (notes.length > 0) {
    // the events match, but a scan with problems proves less than a clean one: do not call it good
    console.log(chalk.yellow(`${hasDiff ? "Drift found, and the" : "No drift, but the"} scan was not clean: ${notes.join(", ")}.`));
    if (!strict) console.error(chalk.gray("Use --strict to fail on skipped files, syntax errors, names declared twice, rejected names, dynamic names and files over the size limit."));
  }

  if (hasDiff || strictFailure) {
    process.exit(1);
  }
  if (notes.length === 0) console.log(chalk.green("All good"));
}
