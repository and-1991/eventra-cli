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

async function eventsOf(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eventra-hook-member-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    const engine = new EventraEngine(root, await createPluginRegistry(CONFIG));
    engine.beginPreload();
    await engine.preloadFile(SDK_TYPES, EVENTRA_SDK_SHIM);
    const names: string[] = [SDK_TYPES];
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      await engine.preloadFile(abs, content);
      names.push(abs);
    }
    engine.endPreload();
    await engine.runFullAnalysis(names, CONFIG);
    return engine.getAllEvents();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// as in saleor-dashboard: a hook with a declared return type, its result kept whole and its member called
const HOOK = `import posthog from "posthog-js";
  declare function useCallback<T>(fn: T, deps: unknown[]): T;
  type TrackEvent = (event: string, props?: object) => void;
  interface Analytics { trackEvent: TrackEvent; initialize: () => void }
  export function useAnalytics(): Analytics {
    const trackEvent: TrackEvent = useCallback((event: string, props?: object) => { posthog.capture(event, props); }, []);
    function initialize() {}
    return { trackEvent, initialize };
  }`;

describe("a member of a hook result kept whole", () => {
  it("follows `const analytics = useAnalytics(); analytics.trackEvent(...)` like the destructured form", async () => {
    expect(
      await eventsOf({
        "hook.ts": HOOK,
        "use.ts": `import { useAnalytics } from "./hook";
          const analytics = useAnalytics();
          analytics.trackEvent("member.call");
          const { trackEvent } = useAnalytics();
          trackEvent("destructured.call");`,
      }),
    ).toEqual(["destructured.call", "member.call"]);
  });

  it("reads the member of a call result written in place, behind a cast, and through a hook that returns the hook", async () => {
    expect(
      await eventsOf({
        "hook.ts": HOOK,
        "use.ts": `import { useAnalytics } from "./hook";
          useAnalytics().trackEvent("inline.call");
          const cast = useAnalytics() as unknown as { trackEvent: (e: string) => void };
          cast.trackEvent("cast.call");
          function useOuter() { return useAnalytics(); }
          const outer = useOuter();
          outer.trackEvent("outer.call");
          const { trackEvent } = useOuter();
          trackEvent("outer.destructured");`,
      }),
    ).toEqual(["cast.call", "inline.call", "outer.call", "outer.destructured"]);
  });

  it("stops on a hook that returns itself and on a chain of hooks deeper than it follows", async () => {
    const chain = Array.from({ length: 7 }, (_, i) => `function h${i}() { return ${i === 6 ? "useAnalytics()" : `h${i + 1}()`}; }`).join("\n");
    expect(
      await eventsOf({
        "hook.ts": HOOK,
        "use.ts": `import { useAnalytics } from "./hook";
          function loop(): any { return loop(); }
          loop().trackEvent("never.read");
          ${chain}
          h4().trackEvent("near.chain");
          h0().trackEvent("deep.chain");`,
      }),
    ).toEqual(["near.chain"]);
  });

  it("still takes a member the returned object does not hold from its type, and nothing from a member that sends nothing", async () => {
    expect(
      await eventsOf({
        "hook.ts": `import posthog from "posthog-js";
          export class Client { send(event: string) { posthog.capture(event); } }
          export function useClient(): Client { return new Client(); }
          export function useNothing() { return { trackEvent: (e: string) => e.length }; }`,
        "use.ts": `import { useClient, useNothing } from "./hook";
          const client = useClient();
          client.send("typed.member");
          const nothing = useNothing();
          nothing.trackEvent("not.an.event");`,
      }),
    ).toEqual(["typed.member"]);
  });
});
