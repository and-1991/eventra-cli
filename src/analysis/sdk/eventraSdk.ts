/** Mirrors the length limit of @eventra_dev/eventra-sdk (see packages/sdk/src/client.ts). */
export const EVENTRA_SDK_PACKAGE = "@eventra_dev/eventra-sdk";
export const MAX_EVENT_NAME_LENGTH = 64;

export function isEventraSdkModuleSpecifier(specifier: string): boolean {
  const normalized = specifier.replace(/\\/g, "/");
  return (
    normalized === EVENTRA_SDK_PACKAGE ||
    normalized.startsWith(`${EVENTRA_SDK_PACKAGE}/`)
  );
}

/**
 * The name contract is the SDK's: whatever `track()` would send is an event name here too, so the code, the
 * catalog and the request never disagree. Like the SDK (`normalizeEventName` in packages/sdk/src/client.ts),
 * invisible characters (control characters, zero-width and direction characters, see below) and half of a
 * surrogate pair are removed (the server removes them too), the rest is trimmed and cut to 64 characters without
 * splitting a character outside the basic plane, and trimmed again at the end. Any other character (emoji, `!`,
 * `?`) is kept, as the SDK keeps it. Only a name left empty is rejected: the SDK drops that event.
 */
// Characters that show nothing, or change how the text around them is shown, so two names that look the same
// would be two events: control characters (tab included), the soft hyphen, zero-width spaces and joiners other
// than ZWJ / ZWNJ (those build emoji like 👨‍👩‍👧 and are needed in Persian and Indic scripts), direction marks
// and overrides, the BOM, Hangul fillers and the tag characters (U+E0000-E007F, used to hide text). The same list
// is in packages/cli (eventraSdk.ts) and in the ingest API (ingest-sanitize.ts). No `u` flag and no lookbehind,
// for older browsers.
// eslint-disable-next-line no-control-regex, no-misleading-character-class
const INVISIBLE_IN_NAME = /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB]|\uDB40[\uDC00-\uDC7F]/g;

function stripUnsafeForName(raw: string): string {
  const value = raw.replace(INVISIBLE_IN_NAME, "");
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0 || code === 0x0a || code === 0x0d) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += value[i];
  }
  return out;
}

function cut(value: string, max: number): string {
  if (value.length <= max) return value;
  const high = value.charCodeAt(max - 1);
  return value.slice(0, high >= 0xd800 && high <= 0xdbff ? max - 1 : max);
}

/** The name the SDK would send and the server would store. */
function stored(value: string): string {
  return cut(stripUnsafeForName(value).trim(), MAX_EVENT_NAME_LENGTH).trimEnd();
}

/** Why `value` cannot be an event name, or null when it can. The reason is shown to the user. */
export function eventNameRejection(value: string): string | null {
  return stripUnsafeForName(value).trim() ? null : "the name is empty";
}

/** The name as the catalog will hold it. Null when it cannot be a name at all. */
export function normalizeEventName(value: string): string | null {
  return eventNameRejection(value) === null ? stored(value) : null;
}

/** The declared dynamic names that are usable event names, trimmed and cut like the SDK does, once each, in order. */
export function normalizeDynamicEvents(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names = value.flatMap((item) => (typeof item === "string" ? [normalizeEventName(item)] : [])).filter((name): name is string => name !== null);
  return [...new Set(names)].sort();
}

export function isValidEventName(value: string): boolean {
  return normalizeEventName(value) !== null;
}

export const EVENTRA_SDK_SHIM = `declare module "@eventra_dev/eventra-sdk" {
  export interface TrackOptions {
    userId?: string | number | null;
    properties?: Record<string, unknown>;
  }
  export interface TrackerOptions {
    apiKey: string;
    endpoint?: string;
  }
  export interface EventraScope<E extends string = string> {
    track(name: E, options?: TrackOptions): void;
  }
  export class Eventra<E extends string = string> {
    constructor(options: TrackerOptions);
    track(name: E, options?: TrackOptions): void;
    identify(userId: string | number): void;
    reset(): void;
    withUser(userId: string | number | null | undefined): EventraScope<E>;
    withRequest(request: unknown, userId?: string | number | null): EventraScope<E>;
  }
}
`;
