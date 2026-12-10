import type { DynamicOccurrence, RejectedName } from "./analysis/shared/dynamicOccurrence";

export interface ScanResult {
  readonly events: Set<string>;
  readonly detectedFunctionWrappers: Set<string>;
  readonly dynamicOccurrences: readonly DynamicOccurrence[];
  /** Plain-string event names the CLI could not accept (see eventNameRejection). */
  readonly rejectedNames: readonly RejectedName[];
}

export interface FunctionWrapperConfig {
  name: string;
}

/**
 * Declares a third-party analytics call as an event sink. Either a `preset` (e.g. "posthog")
 * or a `callee` with optional matching details. Declarative only - safe to commit.
 */
export interface SinkRuleConfig {
  /** Built-in rule set, e.g. "posthog". */
  preset?: string;
  /** Dotted call path, matched as a suffix: "analytics.track" matches "this.analytics.track". */
  callee?: string;
  /** Zero-based index of the event-name argument. Default 0. */
  nameArg?: number;
  /** When that argument is an object literal, read the name from this property (e.g. "event"), or a dotted path into nested objects ("track.event"). */
  nameProperty?: string;
  /**
   * Instead of a call: a JSX attribute whose value is an event name, as `event="..."` is
   * (e.g. "data-track" for OpenPanel's `<button data-track="x">`).
   */
  attribute?: string;
  /** Require the receiver to come from one of these npm packages. */
  modules?: string[];
  /** Only match when the argument at `arg` is the string literal `equals` (e.g. `gtag("event", name)`). */
  when?: { arg: number; equals: string };
}

export interface EventraConfig {
  readonly apiKey?: string;
  readonly endpoint?: string;
  readonly events: string[];
  functionWrappers?: FunctionWrapperConfig[];
  /**
   * Event names fired through code the scan cannot read (`track(getName())`). Declared by hand, they are
   * part of `events` like any found name, and acknowledge the dynamic names so `--strict` accepts them.
   */
  dynamicEvents?: string[];
  /** Third-party analytics calls to treat as event sinks (e.g. `{ "preset": "posthog" }`). */
  sinks?: SinkRuleConfig[];
  /** Module specifiers for CLI plugins (e.g. "@eventra_dev/cli-plugin-vue"). */
  readonly plugins?: readonly string[];
  readonly sync: {
    readonly include: string[];
    readonly exclude: string[];
    /** Largest file (in characters) that is analysed; bigger ones are listed as ignored. Default 2,000,000. */
    readonly maxFileSize?: number;
  };
}
