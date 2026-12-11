import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EventraEngine } from "../../src/core/EventraEngine";
import { EVENTRA_SDK_SHIM, eventNameRejection, normalizeEventName } from "../../src/analysis/sdk/eventraSdk";
import { EventraConfig } from "../../src/types";

const SDK_TYPES = "__eventra_sdk_types__.d.ts";
const CONFIG: EventraConfig = {
  apiKey: "",
  endpoint: "",
  events: [],
  functionWrappers: [],
  sync: { include: ["**/*.{ts,tsx}"], exclude: [] },
};
const HEAD = `import { Eventra } from "@eventra_dev/eventra-sdk";\nconst sdk = new Eventra({ apiKey: "k" });\n`;

async function scan(source: string, file = "a.ts") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rejected-"));
  try {
    const engine = new EventraEngine(root);
    engine.beginPreload();
    await engine.preloadFile(SDK_TYPES, EVENTRA_SDK_SHIM);
    const abs = path.join(root, file);
    fs.writeFileSync(abs, source);
    await engine.preloadFile(abs, source);
    engine.endPreload();
    await engine.runFullAnalysis([SDK_TYPES, abs], CONFIG);
    return { events: engine.getAllEvents(), rejected: engine.getAllRejectedNames() };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("eventNameRejection", () => {
  it("rejects only a name that is empty once what the SDK removes is gone", () => {
    expect(eventNameRejection("checkout.cta")).toBeNull();
    expect(eventNameRejection("rocket 🚀")).toBeNull();
    expect(eventNameRejection("Why?")).toBeNull();
    expect(eventNameRejection("a\tb")).toBeNull();
    expect(eventNameRejection("a".repeat(500))).toBeNull();
    expect(eventNameRejection("   ")).toBe("the name is empty");
    expect(eventNameRejection("")).toBe("the name is empty");
    expect(eventNameRejection("\u0000\r\n")).toBe("the name is empty");
  });

  it("stays in step with normalizeEventName", () => {
    for (const value of ["ok", "  padded  ", "", "🚀", "a".repeat(65), "a\nb", "\n"]) {
      expect(normalizeEventName(value) === null).toBe(eventNameRejection(value) !== null);
    }
  });
});

describe("rejected event names", () => {
  it("records an empty name with where it is and why, and keeps the rest as the SDK sends them", async () => {
    const { events, rejected } = await scan(
      `${HEAD}sdk.track("good.one");\nsdk.track("tab\\there");\nsdk.track("rocket 🚀");\nsdk.track("${"x".repeat(70)}");\nsdk.track("");\nsdk.track("line\\nbreak");\n`,
    );
    expect(events).toEqual(["good.one", "linebreak", "rocket 🚀", "tab\there", "x".repeat(64)]);
    expect(rejected.map((r) => [r.line, r.name, r.reason])).toEqual([[7, "", "the name is empty"]]);
    expect(rejected[0].calleeText).toBe("sdk.track");
    expect(rejected[0].fileName).toMatch(/a\.ts$/);
  });

  it("records the call site of a wrapper that passes an empty literal on", async () => {
    const { events, rejected } = await scan(
      `${HEAD}function t(name: string) { sdk.track(name); }\nt("ok.name");\nt("  ");\n`,
    );
    expect(events).toEqual(["ok.name"]);
    expect(rejected.map((r) => [r.line, r.name, r.calleeText])).toEqual([[5, "  ", "t"]]);
  });

  it("records an empty prop value of a component", async () => {
    const { events, rejected } = await scan(
      `${HEAD}function B({ n }: { n: string }) { return <i onClick={() => sdk.track(n)} />; }\nexport const P = () => <><B n="fine" /><B n={"\\n"} /></>;\n`,
      "a.tsx",
    );
    expect(events).toEqual(["fine"]);
    expect(rejected.map((r) => r.name)).toEqual(["\n"]);
  });

  it("does not record a name that is dynamic, or one that is fine", async () => {
    const { rejected } = await scan(`${HEAD}export const f = (n: string) => sdk.track(n);\nsdk.track("fine!");\n`);
    expect(rejected).toEqual([]);
  });

  it("lists them in file and line order", async () => {
    const { rejected } = await scan(`${HEAD}sdk.track(" ");\nsdk.track("");\n`);
    expect(rejected.map((r) => r.name)).toEqual([" ", ""]);
    expect(rejected.map((r) => r.line)).toEqual([3, 4]);
  });
});
