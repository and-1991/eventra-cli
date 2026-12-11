import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { normalizeEventName } from "../../src/analysis/sdk/eventraSdk";

const FILE = path.join(__dirname, "fixtures", "event-names.json");
const { cases } = JSON.parse(fs.readFileSync(FILE, "utf8")) as { cases: [string, string | null][] };

describe("event name contract shared with the SDK", () => {
  it.each(cases)("normalizeEventName(%j) is %j", (input, expected) => {
    expect(normalizeEventName(input)).toBe(expected);
  });

  // in the monorepo the SDK's copy sits next to this package; a mirror repository has only its own
  const sdkCopy = path.join(__dirname, "..", "..", "..", "sdk", "tests", "fixtures", "event-names.json");
  it.runIf(fs.existsSync(sdkCopy))("uses the same table as the SDK", () => {
    expect(fs.readFileSync(FILE, "utf8")).toBe(fs.readFileSync(sdkCopy, "utf8"));
  });
});
