<p align="center">
<img src="./assets/eventra-icon-animated.svg" width="120">
</p>

# Eventra CLI

<p align="center">
  <a href="https://www.npmjs.com/package/@eventra_dev/eventra-cli"><img alt="npm version" src="https://img.shields.io/npm/v/@eventra_dev/eventra-cli.svg?style=flat-square&color=blue"></a>
  <a href="https://www.npmjs.com/package/@eventra_dev/eventra-cli"><img alt="npm downloads" src="https://img.shields.io/npm/dm/@eventra_dev/eventra-cli.svg?style=flat-square&color=blue"></a>
  <a href="https://github.com/and-1991/eventra-cli/actions/workflows/test.yml"><img alt="tests" src="https://img.shields.io/github/actions/workflow/status/and-1991/eventra-cli/test.yml?branch=main&label=tests&style=flat-square&logo=vitest&logoColor=white"></a>
  <img alt="unit tests" src="https://img.shields.io/badge/unit-1667%20passing-brightgreen?style=flat-square&logo=vitest&logoColor=white">
  <img alt="e2e fixtures" src="https://img.shields.io/badge/e2e-14%20fixtures-brightgreen?style=flat-square">
  <img alt="coverage" src="https://img.shields.io/badge/coverage-100%25%20(unit)-brightgreen?style=flat-square&logo=vitest&logoColor=white">
  <img alt="node" src="https://img.shields.io/node/v/@eventra_dev/eventra-cli?style=flat-square&color=darkgreen&logo=node.js&logoColor=white">
  <a href="https://www.typescriptlang.org/"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-ready-blue?style=flat-square&logo=typescript&logoColor=white"></a>
  <img alt="license" src="https://img.shields.io/npm/l/@eventra_dev/eventra-cli?style=flat-square&color=lightgrey">
</p>

Eventra CLI statically discovers analytics events from [**@eventra_dev/eventra-sdk**](https://www.npmjs.com/package/@eventra_dev/eventra-sdk) usage in your codebase - including function wrappers and cross-file propagation chains.

---

## Overview

The CLI scans TypeScript and JavaScript with the TypeScript compiler API and extracts **only** calls to `Eventra.prototype.track()` on instances of `Eventra` imported from `@eventra_dev/eventra-sdk`. A class of your own that is also called `Eventra` is not the SDK, and its `track()` calls are not counted.

It does **not** detect generic `track()`, Segment, Google Analytics, or other libraries out of the box - but you can opt in to a third-party library with [`sinks`](#third-party-analytics-sinks) (PostHog, Segment, Amplitude, OpenPanel, Google Analytics 4, Mixpanel and RudderStack have built-in presets). Framework files (e.g. `.vue`, `.svelte`, `.astro`, Angular's `.html` templates) require an optional [plugin](#plugins).

---

## Installation

```bash
npm install -D @eventra_dev/eventra-cli
# or
pnpm add -D @eventra_dev/eventra-cli
```

To try it without installing, `npx -p @eventra_dev/eventra-cli eventra init --yes` works in most folders. A repository that sets `devEngines.packageManager` to something other than npm makes npm refuse with `EBADDEVENGINES`: install the CLI as a dev dependency there and run it with that package manager (`pnpm exec eventra sync`).

Your project should use the runtime SDK:

```bash
pnpm add @eventra_dev/eventra-sdk
```

---

## Quick Start

```bash
eventra init
eventra sync
eventra check
eventra send
```

---

## What gets detected

### Direct SDK calls

```ts
import { Eventra } from "@eventra_dev/eventra-sdk";

const tracker = new Eventra({ apiKey: "YOUR_PROJECT_API_KEY" });

tracker.track("checkout.completed");
tracker.track("app.loaded", { userId: "user_123" });
tracker?.track("optional.chain");
tracker["track"]("element.access");

// SDK 2.1.0: a tracker bound to one user
tracker.withUser(req.user.id).track("invoice.created");
const scope = tracker.withUser(userId);
scope.track("invoice.paid");
```

A scope from `withUser()` or `withRequest()` counts like the SDK itself when it is called directly or kept in a variable whose type is known. A scope stored on an untyped object (`req.tracker = tracker.withUser(id)`, then `req.tracker.track("x")`) is not followed: call `withUser()` or `withRequest()` where you track.

The SDK loaded with `require` is read the same way, in `.js`, `.cjs` and `.ts` files: `const { Eventra } = require("@eventra_dev/eventra-sdk")`, `const Eventra = require("@eventra_dev/eventra-sdk").Eventra`, or `const sdk = require("@eventra_dev/eventra-sdk"); new sdk.Eventra(...)`. The specifier has to be a string; `require(name)` is not followed.

### Function wrappers (propagation)

Wrappers that call `Eventra.track()` inside are registered automatically:

```ts
function trackFeature(name: string) {
  sdk.track(name);
}

trackFeature("purchase");
```

The event name can also come from a property on the wrapper's parameter - plain access, optional chaining, element access, or destructuring (including aliased and nested, an array pattern, `function track([event, props])`, a rest tuple, `function track(...[event, props])`, an index of a rest parameter, `function track(...args) { sdk.track(args[0]) }`, and an index of the rest inside a rest tuple, `function track(...[first, ...rest]) { sdk.track(rest[0]) }`, which is the argument after `first`):

```ts
function trackWrapper(payload: { event: string }) {
  sdk.track(payload.event);        // also: payload?.event, payload["event"]
}
trackWrapper({ event: "checkout" });

function trackDestructured({ event: name }: { event: string }) {
  sdk.track(name);
}
trackDestructured({ event: "checkout" });
```

A wrapper called through `call` or `apply` counts too: `trackFeature.call(this, "purchase")` reads the name after `this`, and `trackFeature.apply(this, ["purchase"])` reads it from the array when the array is written out in place.

A wrapper can call another wrapper, across files, up to a chain of eight wrappers (a cycle stops there too). `trackEvent("x")` is found even when it only reaches the SDK through `capture`:

```ts
// capture.ts
export function capture(name: string, props?: object) { posthog.capture(name, props); }

// track.ts
export function trackEvent<E extends string>(event: E) { capture(event); }

// page.ts
trackEvent("checkout_started");
```

Functions handed back by a hook count too (`const analytics = useAnalytics(); analytics.capture("x")`, where the hook ends with `return { capture }`, or hands back a function through `useCallback` or `useMemo`, returned directly or kept in a variable first, as a typed capture hook does; also as a member of the returned object, `return { track: useCallback(...) }` or `useMemo(() => ({ track }), [])`, and taken out with `const { track } = useTrack()`, even when the `react` types are not installed; the member is read from the object the hook returns, so `analytics.trackEvent(...)` is found when the hook declares its result type (`function useAnalytics(): Analytics`) and through a hook that returns another hook's result), and so does a library loaded on demand (`import("posthog-js").then(({ default: ph }) => ph.capture(name))`, `await import(...)`).

A tracking function kept behind a type cast is followed the same way: `const capture = useCapture() as Capture`, `<Capture>useCapture()`, `useCapture()!` or `satisfies`, and a wrapper written as `const track = ((name) => posthog.capture(name)) as Track`.

A tracking function handed to another function as a value counts as well. The name is written inside that function, and the function it is sent with comes from the caller:

```ts
function handleMetric(capture: Capture, size: number) { capture("json_viewer:slow_expand", { size }); }
async function download({ capture }: { capture: Capture }) { capture("session:download"); }

const capture = usePostHogClientCapture();
handleMetric(capture, 5);          // found: "json_viewer:slow_expand"
await download({ capture });       // found: "session:download"

// a callback prop the component calls with its own tracker
<DeleteButton captureOpen={(capture) => capture("monitors:delete_form_open")} />
// inside DeleteButton: const capture = usePostHogClientCapture(); captureOpen(capture);
```

It is followed as a plain argument, a member of an object (`{ capture }`, `{ capture: send }`, `options.capture(...)`), a callback called with the tracker, through a variable typed `any` or a cast (`const f: any = helper; f(capture)`), and on through further functions, up to five functions deep (a callback called with the tracker counts as one more). A longer chain is not followed further, and the call in your file that hands the tracker over is listed as a dynamic name with the cause `depth`. A name the caller passes along (`send(capture, "x")` with `function send(capture, name) { capture(name) }`) is read too, and one it cannot know is listed as a dynamic name at the call in your file that hands the tracker over (`send(capture, name)`). This works from the code alone, so it does not need the types of the tracker (a hand-written function type, or `react` not installed).

### Props and inputs of any name

A component that sends one of its props (an input, in Angular) to a tracking call is found at every place it is used, whatever the prop is called - it does not have to be `event`. The CLI looks at what the component does with the prop, not at its name:

```tsx
function Button({ analyticsName }: { analyticsName: string }) {
  return <button onClick={() => tracker.track(analyticsName)} />;
}

<Button analyticsName="checkout.cta" />   // found: "checkout.cta"
<Button label="Pay" />                    // label never reaches track(): not an event
```

This covers a prop handed on through other components, `React.memo` and `forwardRef`, local aliases of the props (`const { track } = props`, `const name = props.track`), spreads the analysis can see (`<B {...{ n: "x" }} />`, `<B {...consts} />`, `<Inner {...props} />` and `<Inner {...rest} />` that forward what they were given, except the props named beside the rest; a property written after the spread wins, as at runtime; `v-bind="obj"` in Vue and `{...obj}` in Svelte and Astro are read the same way on a component) and class components (`class C extends React.Component` or `PureComponent`: `this.props.x`, and `const { x } = this.props` in any method of the class). It works in React and, with the framework plugins, in Vue (`defineProps`), Svelte (`export let` and `$props()`), Astro (`Astro.props`) and Angular (`@Input()`, `input()`); see each plugin below. A prop the component never tracks is not an event. The plain `event="..."` attribute keeps working on any tag.

#### What is not followed

These are limits, not bugs: the component is scanned as before, so nothing already found is lost, but a prop that only they use is not found.

| Where | Not followed |
|-------|--------------|
| Any code | a function given to `forEach`, `map`, `filter`, `addEventListener`, `then` and the like (`items.forEach((n) => track(n))`): its values are not in the code, so the call is listed as a dynamic name (`callback`) and fails `--strict`; a function given to a function of your own (`outer((s) => track(s))`) is listed "Inside a wrapper", and what `outer` passes it is not traced; calls through `.call`, `.apply` and `.bind`, except the SDK's own `tracker.track.call(thisArg, name)`, which is read (`trackWrapper.call(null, "x")` is not); a function handed to `forEach(wrapper)` by name |
| React / JSX | a spread of something the analysis cannot see into (`{...load()}`, `{...unknownProps}`); a prop's default when the attribute is omitted; components from `node_modules`; a value that comes from a loop variable (`items.map(i => <B n={i.name} />)`) is a dynamic occurrence, not an event |
| Vue | an Options API component whose `export default` is not the last statement, or whose `props` is not written out in the object; `this` inside a nested `function`; components registered by name and `<component :is>`; Nuxt auto-imported components (no `import`); a normal `<script>` with its own `export default` |
| Svelte | `<svelte:component this={X}>`; `$$props` / `$$restProps`; a mixed prop value (`y="p-{x}"`; on `event` it is read as a template literal); an instance script with `export default`, `export *` or an import after code |
| Astro | `define:vars` that is not an object written out (`define:vars={vars}`) or a script that has imports of its own; boolean attributes; template literals in props (on `event` they are read); member tags (`<Foo.Bar>`); non-default imports; a value `export` or an import after code in the frontmatter; a prop put into an attribute string (`onclick={`track("${x}")`}`) is text, not a call |
| Angular | an inline `template:` with `${}` in it; a child reached only through an NgModule in another folder; `inputs: []` metadata; directives; aliases that are not plain identifiers; class selectors and `:not()` |

A name has to be a plain string the CLI can resolve. Anything it cannot is listed under "Dynamic event names" after `sync` and `check` instead of becoming an event. A tracking call inside a wrapper or component itself is listed apart, under "Inside a wrapper": what it tracks is whatever each caller passes, the callers that pass a literal are found, and a caller that passes something it does not know is listed above on its own line. A name that is not known where it is written says why: `env` (read from `process.env` and the like), `variable`, `template` (a template string with an unknown part), `call` (the result of a call), `expression`, `callback` (a parameter of a function given to `forEach`, `map` and the like), `pattern` (a name taken out of a `...rest` inside an array pattern, whose callers are not read) or `depth` (a tracking function handed on through more than five functions, see [Function wrappers](#function-wrappers-propagation)). Only those count for `--strict`.

### Monorepos

Each import is resolved with the compiler options of the nearest `tsconfig.json` above the file that writes it (a config that sets no `paths` keeps the root's aliases; `node_modules` is never read for options), so an app with its own `@/*` or `~/*` aliases works without a tsconfig at the repository root. When a root `tsconfig.json` only lists `references` (the usual Vite and Vue layout), the aliases of the referenced config are used. Packages of the same repository (`workspaces` or `pnpm-workspace.yaml`) are found by their folder (`@acme/lib`, `@acme/lib/hooks/use-x`, also when the package keeps its sources in `src/`), so the scan does not need `node_modules` to link them. A real install still takes precedence.

`sync`, `check`, `watch` and `send` on a machine with room to spare (a container's memory limit counts) start themselves again with a larger memory limit (half of the machine's memory, at most 8 GB), unless you set `--max-old-space-size` (or `--max_old_space_size`) yourself (for a shared CI runner, `NODE_OPTIONS=--max-old-space-size=2048 eventra check` keeps one process with exactly that limit); `init` and `--version` never do. The child passes on `SIGINT`, `SIGTERM`, `SIGHUP` and `SIGQUIT`, a child ended by a signal exits with `128` plus its number, as a shell does, and if the parent is killed outright (`SIGKILL`) the child stops by itself instead of running on. If a command never finishes (a plugin whose promise never settles), the CLI says so and exits with `1` instead of a quiet `0`. `NO_COLOR` turns the colors off. A new `eventra.json` written by `init` leaves out tests, coverage output and the folders frameworks generate (`.svelte-kit`, `.astro`, `.angular`; see `sync.exclude`); a config that already exists keeps scanning what it scanned.

### Variables, templates, conditionals

```ts
const EVENT = "signup";
tracker.track(EVENT);

tracker.track(`feature_${type}`);

tracker.track(flag ? "path.a" : "path.b");
```

A template whose every part has one known value (`const type = "signup"`) is that one name, `feature_signup`, and is not listed as a dynamic name.

Names kept in a `const` object resolve too, one or more levels deep: `EVENTS.LOGIN`, `Events.checkout.name` and `Events["checkout"].name`, in the same file or imported (re-exports are followed). Only a `const` is followed: an object held in a `let`, built by a call, or reached through a spread of an object the scan cannot see stays a dynamic name. A constant inside a namespace resolves the same way: `Events.LOGIN` with `namespace Events { export const LOGIN = "login" }`, a nested namespace, an enum inside one, and a module imported as `import * as Events from "./events"`, also when the constant there is an object (`Events.OBJ.login`).

### Cross-file

```ts
// tracker.ts
export function trackFeature(name: string) {
  client.track(name);
}

// app.ts
import { trackFeature } from "./tracker";
trackFeature("purchase");
```

---

## Third-party analytics (`sinks`)

Already have analytics in place? Declare it in `eventra.json` and the CLI treats its calls as event sources too, with no SDK swap. Wrappers, constants, cross-file imports and JSX component props resolve exactly as they do for the Eventra SDK.

```json
{
  "sinks": [
    { "preset": "posthog" },
    { "preset": "segment" },
    { "preset": "amplitude" },
    { "preset": "openpanel" },
    { "preset": "ga4" },
    { "preset": "mixpanel" },
    { "preset": "rudderstack" },
    { "callee": "analytics.track" },
    { "callee": "gtag", "nameArg": 1, "when": { "arg": 0, "equals": "event" } },
    { "callee": "metadata", "nameProperty": "track.event" },
    { "attribute": "data-analytics" }
  ]
}
```

| Field | Meaning |
|-------|---------|
| `preset` | A built-in rule set: `posthog`, `segment`, `amplitude`, `openpanel`, `ga4`, `mixpanel` or `rudderstack` (see below) |
| `callee` | Dotted call path, matched as a suffix: `analytics.track` also matches `this.analytics.track` and `analytics["track"]`, but not `myanalytics.track` |
| `nameArg` | Zero-based index of the event-name argument (default `0`) |
| `nameProperty` | If that argument is an object literal, read the name from this property (e.g. `event`). A dotted path reads into nested objects: `track.event` reads `"x"` from `metadata({ track: { event: "x" } })`, also when `track` is a constant or a parameter the callers fill in |
| `modules` | Only match when the receiver comes from one of these npm packages (imported, re-exported, typed, or built from them) |
| `when` | Only match when the argument at `arg` is the string literal `equals`, e.g. `{ "arg": 0, "equals": "event" }` for `gtag("event", name)` |
| `attribute` | Instead of a call: an attribute whose value is an event name, read like `event="..."` on any JSX tag and, with the plugins, in Vue, Svelte, Astro and Angular templates (`{ "attribute": "data-analytics" }`). A plain `.html` page (`index.html`) is not scanned: when one holds such an attribute with a name `eventra.json` does not list, `sync` and `check` say so in a note, with the names, so you can add them to `dynamicEvents` |

| Preset | Detects |
|--------|---------|
| `posthog` | `posthog.capture("x")`, the `usePostHog()` hook (from `posthog-js/react` or `@posthog/react`) under any variable name (also through re-exports like `export { usePostHog as useAnalytics }`), and posthog-node's `client.capture({ distinctId, event: "x" })`, including typed class fields |
| `segment` | `analytics.track("x", props)` (analytics.js, `window.analytics`), analytics-node's `client.track({ userId, event: "x" })`, and clients from `@segment/analytics-next`, `@segment/analytics-node`, `@segment/analytics-react-native` or `analytics-node` under any variable name, including `const [analytics] = await AnalyticsBrowser.load(...)` |
| `amplitude` | `amplitude.track("x")`, `amplitude.track({ event_type: "x" })`, `amplitude.logEvent("x")`, `amplitude.getInstance().logEvent("x")` (also on the legacy global, with no import), and clients from the `@amplitude/*` browser, node, react-native and unified packages or `amplitude-js` |
| `openpanel` | `track("x")` from `useOpenPanel()` (also renamed: `const { track: send } = useOpenPanel()`), `op.track("x")` on a client from any `@openpanel/*` package, the script's global `window.op("track", "x")` (not `op("init")` or other commands), and the `data-track="x"` attribute OpenPanel sends on a click, on any tag (in templates too, with the plugins) and inside a spread written in place (`{...(cond ? { "data-track": X } : {})}`) |
| `ga4` | `gtag("event", "x", params)` (also `window.gtag` and nuxt-gtag's `const { gtag } = useGtag()`), `sendGAEvent("event", "x", params)` from `@next/third-parties`, nuxt-gtag's `useTrackEvent("x")`, vue-gtag's `this.$gtag.event("x")` and `event("x")` / `const { event } = useGtag()`, and react-ga4's `ReactGA.event("x")` / `ReactGA.event({ category, action: "x" })`. Other gtag commands (`gtag("config", id)`, `gtag("set", ...)`) are not events and are ignored |
| `mixpanel` | `mixpanel.track("x", props)` (the snippet's global, `mixpanel-browser`, and the Node client, including its `mixpanel.track(identity, "x")` form), `track_with_groups("x", ...)`, `track_links(selector, "x")` and `track_forms(selector, "x")`, and clients from `mixpanel-browser`, `mixpanel` or `mixpanel-react-native` under any variable name (`const mp = Mixpanel.init(token)`, `new Mixpanel(token, true)`, `import { track } from "mixpanel-browser"`, React Native's `trackWithGroups`) |
| `rudderstack` | `rudderanalytics.track("x", props)` (the snippet's global and the older `rudder-sdk-js`), and clients from `@rudderstack/analytics-js`, `@rudderstack/rudder-sdk-react-native`, `@rudderstack/rudder-sdk-node` and `@rudderstack/analytics-js-service-worker` under any variable name, the Node and service worker form `client.track({ userId, event: "x" })` included |

Rules are plain data and never run code, so they are safe to commit. A rule with a typo, an invalid `when`, `nameProperty` or `attribute`, or an unknown preset is skipped with a warning. Libraries that keep the name as data for a middleware to send, as next-safe-action does with `.metadata({ track: { event } })`, need a rule for the place the name is written: `{ "callee": "metadata", "nameProperty": "track.event" }`. A function with its own name (`trackEvent({ event: "x" })`) is not covered by a preset: add a rule such as `{ "callee": "trackEvent", "nameProperty": "event" }`.

The [name rules](#event-name-rules-aligned-with-sdk) below apply to these events too. Names are kept as written, spaces, colons, emoji, `!` and `?` included, so `App: User Sign Up`, `Order Completed` and PostHog's `$pageview` are listed as they are; only invisible characters are removed.

---

## Event name rules (aligned with SDK)

| Rule | Limit |
|------|--------|
| Max length | **64 characters** (same as SDK): a longer name is cut to 64, as `track()` does (never in the middle of an emoji), so the catalog holds what is sent |
| Characters | The SDK's own rule: invisible characters are removed (control characters such as tabs and line breaks, zero-width spaces, direction marks and overrides, the BOM, the soft hyphen, tag characters), as is half of a surrogate pair; the SDK and the server remove them too, so two names that look the same are one event. The zero-width joiners that build emoji such as 👨‍👩‍👧 are kept. The rest is trimmed. Any other character is kept, emoji, `!` and `?` included, so `track("Launch! 🚀")` is listed as `Launch! 🚀` |
| Position | First argument of `.track(name, options?)` |

The second argument (`userId`, `properties`) is **not** used as the event name.

Only a literal name that is empty after that cleaning (the SDK drops such an event) is not added to `events`; it is not a dynamic occurrence either. Before 2.8.0 the CLI accepted fewer characters than the SDK sends, so an event such as `Launch! 🚀` reached the dashboard without being in the catalog. After the scan the CLI lists each one in a note, with its file, line and the reason, so a missing event is not a mystery. `--strict` fails on them (see [`eventra sync`](#eventra-sync)).

---

## What is ignored

By default only the Eventra SDK is read. Calls to other analytics are ignored unless you enable them with [`sinks`](#third-party-analytics-sinks).

```ts
// Not from @eventra_dev/eventra-sdk (and no matching `sinks` rule)
track("legacy");
analytics.track("ga");
segment.track("x");

// Wrong API shape for SDK (object as first argument)
tracker.track({ event: "click" });
```

---

## Commands

### `eventra init`

Creates `eventra.json`. It asks for an API key (typed hidden, as in `send`) and an endpoint, then looks through `package.json` (and the `package.json` of every workspace member in a monorepo: `workspaces` or `pnpm-workspace.yaml`) for analytics libraries and for the framework (`vue`, `svelte`, `astro`, `@angular/core`). Analytics loaded with a `<script>` tag instead of a package is found by its loader in a source, HTML, Vue, Svelte or Astro file outside the excluded folders and tests: gtag.js by its URL (`googletagmanager.com/gtag/js`, offers `ga4`), the Segment snippet by `cdn.segment.com/analytics.js` (`segment`), the Amplitude snippet or script by `cdn.amplitude.com/libs/` or `cdn.amplitude.com/script/` (`amplitude`), the PostHog snippet by the assets host it loads `array.js` from (`posthog`), the OpenPanel script by `openpanel.dev/op1.js` (`openpanel`), the Mixpanel snippet by `mxpnl.com/libs/mixpanel-` (`mixpanel`), and the RudderStack snippet by `cdn.rudderlabs.com/v` (`rudderstack`), as in `Found analytics loaded by a script tag: ga4 (app/components/Analytics.tsx)`. A copy of the snippet on your own host or behind a proxy URL is found by a line of the snippet's own code instead (`gtag('js', new Date())`, `analytics.SNIPPET_VERSION`, `amplitude || { _q: [], _iq: {} }`, `window.posthog || []`, `window.op = window.op ||`, `window.mixpanel || []`, `RudderSnippetVersion`), with spaces and the kind of quote ignored, so a reformatted snippet counts too. A loader that is neither (your own wrapper script) is not found: add the preset to `sinks` yourself. It writes the matching plugin into `plugins` when it is installed. If it is not, `init` prints the install command and the line to add instead: `sync` stops on a plugin it cannot load, so `init` never writes one that would make the next `sync` fail:

```
Found analytics in package.json: posthog-js; @segment/analytics-next
? Also read events from these analytics calls (sinks):
❯◉ posthog (posthog-js)
 ◉ segment (@segment/analytics-next)
```

Everything found is pre-selected; press Enter to accept or untick what you do not want. The chosen presets are written to `sinks` in `eventra.json`. Recognised packages:

| Preset | Packages |
|--------|----------|
| `posthog` | `posthog-js`, `@posthog/react`, `posthog-js-lite`, `posthog-node`, `posthog-react-native` |
| `segment` | `@segment/analytics-next`, `@segment/analytics-node`, `@segment/analytics-react-native`, `@segment/snippet`, and the older `analytics-node`, `@segment/analytics.js-core` |
| `amplitude` | `@amplitude/analytics-browser`, `@amplitude/analytics-node`, `@amplitude/analytics-react-native`, `@amplitude/unified`, `@amplitude/marketing-analytics-browser`, and the older `amplitude-js` |
| `openpanel` | `@openpanel/nextjs`, `@openpanel/web`, `@openpanel/sdk`, `@openpanel/react-native`, `@openpanel/astro`, `@openpanel/express`, `@openpanel/nuxt` |
| `ga4` | `react-ga4`, `vue-gtag`, `@next/third-parties`, `nuxt-gtag`, `@types/gtag.js`, and the older `vue-gtag-next` |
| `mixpanel` | `mixpanel-browser`, `mixpanel`, `mixpanel-react-native` |
| `rudderstack` | `@rudderstack/analytics-js`, `@rudderstack/rudder-sdk-node`, `@rudderstack/rudder-sdk-react-native`, `@rudderstack/analytics-js-service-worker`, and the older `rudder-sdk-js` |

Besides these dependencies, `init` looks for the gtag.js, Segment, Amplitude, PostHog, OpenPanel, Mixpanel and RudderStack snippets pasted into the code with no package (see [`eventra init`](#eventra-init)); a snippet it does not recognise needs the preset added to `sinks` yourself. In a monorepo only the block-list form of `packages:` in `pnpm-workspace.yaml` is understood (not `packages: [a, b]`), and workspace patterns that are absolute or contain `..` are ignored. If `eventra.json` already exists, `init` asks before overwriting it (the default answer is no). `eventra init --yes` never prompts: it writes no `apiKey` and no `endpoint` (so `send` uses Eventra Cloud), accepts every detected preset, and leaves an existing `eventra.json` untouched, so it is safe in scripts and CI.

### `eventra sync`

Full project scan → updates `eventra.json`:

- `events` - discovered event names
- `functionWrappers` - detected wrapper functions

A file that cannot be analysed (a broken `.vue`, `.svelte`, `.astro` or `.html`, or an unreadable file) is skipped, and `sync` prints one summary at the end listing each skipped file and why. While anything is skipped, events already in `eventra.json` are kept, because a missing event may simply live in a skipped file. The exit code stays `0`; `eventra sync --strict` exits `1` if any file was skipped, a file has a syntax error, a plugin's generated code declares a name twice, an event name was rejected, a file is over the size limit (it is not analysed, and its events leave the catalog), a `.vue`, `.svelte` or `.astro` file is not read because no plugin handles it, or a dynamic name could not be resolved at all (see [Dynamic names](#dynamic-names)).

If `sync.include` matches no file at all (a typo, a folder that moved), `sync` and `check` say so, keep the events already in `eventra.json` instead of emptying it, count the scan as not clean and fail `--strict`. A value of the wrong type in `eventra.json` (`events` that is a string, `sinks` that is an object, a `functionWrappers` entry with no name, a `dynamicEvents` name that cannot be used, a bad `sync.maxFileSize`) is reported once with a warning and ignored; it is never turned into something else.

A code file that nests more than about 500 levels (a chain of a thousand `f().g()` calls, or 800 operands of `&&`, say) is listed as skipped with the reason, and the scan goes on. A long chain of `+`, `-`, `*` or comparisons is not counted as nesting.

A `.vue`, `.svelte` or `.astro` file (anywhere `sync.exclude` does not exclude) is only read when its plugin is listed in `plugins`. When it is not, `sync` and `check` say how many files were left out and which package to install, count the scan as not clean, and `sync` keeps the events already in `eventra.json` instead of replacing them with the shorter list.

`eventra.local.json` (it holds your API key) is created readable by you only. Neither it nor `eventra.json` is ever written through a symbolic link: if one is a link (for example one committed to the repository), `init`, `send` and `sync` stop with a message instead of overwriting the file it points to. A rewritten `eventra.json` keeps the permissions it had. `eventra.json` keys the CLI does not know (such as `$schema`) are kept when it rewrites the file. A file whose code nests too deeply to analyse (for example a chain of thousands of `+`) is listed as skipped instead of stopping the scan. Errors are printed as one message; set `EVENTRA_DEBUG=1` for the stack trace. `eventra send` prints its errors (a refused endpoint, a missing key, a request that failed for good, with its reason such as `ECONNREFUSED`) on stderr; progress, warnings and the `Attempt n/4 failed ... Retrying` lines go to stdout. An `eventra.json` that exists but cannot be read (broken JSON, not an object) is reported by `send` as `eventra.json not found. Run 'eventra init'`; `sync` and `check` name the real problem. A key pasted with a space or a line break around it is trimmed.

Text from the scanned repository, from `eventra.json` and from the server (file names, event names and wrappers in `check`, `sync.include` patterns, plugin entries, skip reasons, error messages, the server's error text) is printed with control characters shown as `\x1b`, `\n` and the like, so an escape sequence in a file name or a reply is never run by your terminal. A `.ts`/`.tsx`/`.mts`/`.cts`/`.js`/`.jsx`/`.mjs`/`.cjs` file the TypeScript parser reports syntax errors for is still scanned, but it is listed in a separate note: events after the error may be missed. It is not a skipped file, so it does not keep known events, but `--strict` fails on it. Event names the CLI cannot accept (see [Event name rules](#event-name-rules-aligned-with-sdk)) are listed in a note as well. When the scan was not clean (skipped files, syntax errors, rejected or dynamic names, files over the size limit), the last line says so: `The scan was not clean: 1 skipped file, ...`. A component file whose template holds an expression that does not parse (for example an Astro `onclick={() => track("x"}`, which the Astro compiler lets through) is listed the same way, without a line number (`the code built from the template does not parse`).

A name declared twice in the code a plugin builds from a `.vue`, `.svelte`, `.astro` or Angular file is listed too (since 2.10.0): TypeScript's "Cannot redeclare block-scoped variable" and "Duplicate identifier". Other type errors never change what the scan finds, these can: the name still resolves, to its first declaration, so an event read through it may be the wrong one and another one missing. That happens with two `const e` in one script, or, with a plugin older than Vue 1.3.9, Svelte 1.3.7 or Astro 1.3.7, when two components with no `import` declare the same top-level name (the note then says to update the plugin). Your own `.ts` files are not checked for this: your editor shows the error. Such a file counts as not clean, keeps the events already known (as a skipped file does) and fails `--strict`.

### `eventra check`

Compares config with the current scan (events + wrappers). Exit code `1` on drift. Files with syntax errors and rejected event names are listed in notes, as for `sync`. When files were skipped, known events that were not found are not reported as removed (they cannot be verified) and the skipped files are listed.

When the code calls the SDK's `track()` but no call can carry a user id (none passes `userId`, a spread or an options variable) and nothing calls `identify()`, `withUser()` or `withRequest()`, `check` prints one tip: the dashboard cannot count users without them. It is never a failure, `--strict` included, and it disappears as soon as one call may pass a user.

`check` prints `All good` only when the events match **and** the scan was clean. If the events match but something was skipped, has a syntax error, was rejected or is a dynamic name it could not resolve, it prints `No drift, but the scan was not clean: ...` instead. The exit code is still `0` for that, so an existing pipeline does not start failing; `eventra check --strict` exits `1` on any of them, and on a file over the size limit. Use `--strict` in CI.

#### Dynamic names

A name computed at run time (`track(getName())`, a remote import, `import()`) cannot be read from the code. List the names such a call can produce in `dynamicEvents` in `eventra.json`: they count as found events, so `sync`, `check` and `watch` agree on them, and once the list is not empty `--strict` no longer fails on any dynamic name, listed or not. Declaring them is your acknowledgement that the list is complete. `sync` and `check` say how many dynamic names were let through this way (`2 dynamic event names with no known value are accepted because "dynamicEvents" is set ...`), so a new one does not pass unseen.

```json
{ "dynamicEvents": ["checkout.started", "checkout.completed"] }
```

For a Nuxt plugin that provides a tracking function (`useNuxtApp().$trackFeature("x")`, or `const { $trackFeature } = useNuxtApp()`), add a [`sinks`](#third-party-analytics-sinks) rule for it: `{ "callee": "$trackFeature" }` reads the name from the first argument whatever the receiver is.

### `eventra check --fix`

Writes scan results into `eventra.json`.

### `eventra watch`

Incremental scan with the same rules as `sync` (component files no plugin reads are reported, and the events already known are kept). A component is also rescanned when a file it was built from changes (a template's paired `.ts`, a `<script src>`). It needs Node 20.19+, the CLI's own minimum. Symbolic links to folders are not followed (here and in `sync`): scan the real folder. A symbolic link to a file is scanned. A syntax error that an edit brings in, and a new component file that no plugin reads, are reported while it runs.

### `eventra send`

Uploads `events` from config to the Eventra API. Requires an API key. With no `endpoint` in `eventra.json` it sends to Eventra Cloud, `https://api.eventra.dev/api/v1/cli/events` (`init` writes no `endpoint` line); `EVENTRA_ENDPOINT`, when set, takes priority over the `endpoint` in `eventra.json`. Use `https`: plain `http` works (and is silent for `localhost`, `127.0.0.1` and `[::1]`) but on any other host `send` warns that the API key travels unencrypted. `send` never follows a redirect, so the API key cannot be forwarded to another host. Events are POSTed to `POST /api/v1/cli/events` and marked as non-billable on the backend.

**Limit on the code list.** The plan limits how many events the code list of one project may hold: 250 on Free, 2,500 on Pro, unlimited on Enterprise. A complete scan counts as the whole list, a partial one adds what is not in the list yet, and names removed from the code do not count. A scan over the limit is refused as a whole (HTTP 402): `send` prints the message of the server with the numbers, saves nothing and exits with `1`. Upgrade the plan in the dashboard, or report fewer events (`eventra check` lists what the scan found). Older CLIs print the raw message of the server.

**Key access.** `send` needs a key whose access is `CLI` or `Everything`. A key created for the SDK (`SDK: send events`) is refused with 403, so a key that sits in a public browser bundle cannot rewrite your code catalog. Create a separate CLI key under the project's API keys in the dashboard.

**API key resolution** (checked in this order, never written to `eventra.json`):

1. `EVENTRA_API_KEY` environment variable - recommended for CI
2. `eventra.local.json` (created by `eventra init`/`eventra send`, automatically gitignored)
3. legacy inline `apiKey` in `eventra.json` (deprecated; `sync`, `check`, `watch` and `send` print a warning when it is set. If a real key was ever committed, create a new one in the dashboard and revoke the old one)

`eventra.json` is meant to be committed so CI can diff it via `eventra check`; keeping the key out of it avoids leaking it into source control. If it has to ask for the key, what you type is hidden. In a non-interactive shell (no TTY), `send` fails fast with a message pointing at `EVENTRA_API_KEY` instead of hanging on a prompt.

**Endpoint trust.** The default production endpoint is always used with no extra step. A *custom* `endpoint` is only trusted without approval when it comes from the `EVENTRA_ENDPOINT` environment variable (setting an env var is already a local/CI action, and a pull request cannot change it). A custom `endpoint` committed inline in `eventra.json` is trust-on-first-use: `send` refuses to run until it's approved once with:

```bash
eventra send --trust-endpoint
```

This records the approval for this project folder in your user settings, outside every repository: `~/.config/eventra/trusted-endpoints.json` (`$XDG_CONFIG_HOME/eventra` when set, `%APPDATA%\eventra` on Windows, or the folder in `EVENTRA_CONFIG_DIR`). If `eventra.json`'s `endpoint` later changes to a different value - e.g. a PR silently pointing it at another host - `send` blocks again until re-approved, and a file committed to the repository cannot approve it, so a committed change alone can't redirect where your API key and events get sent. (Before 2.6.8 the approval was kept in `eventra.local.json`, which a pull request could commit with `git add -f`; an approval found there is no longer used, and `send` says so and asks you to approve once more.)

`EVENTRA_ENDPOINT` always wins over `eventra.json`: when it is set (and not empty), that is where events and the API key go, whatever the committed file says. The committed `endpoint` is only used when the variable is unset or empty, and then it needs the approval described above. (Before 2.6.3 the committed value won and the variable only skipped the approval prompt; a pull request could use that to redirect a CI run.)

**Catalog snapshot.** Besides the event list, `send` scans the project once more and tells the server how trustworthy that list is, so the dashboard can compare what is in your code with what actually arrived. It adds four optional fields to the request: `complete`, `dynamicCount`, `branch` and `cliVersion`.

- `complete` is `true` only when the scan would pass `eventra check --strict` and `eventra.json` matches what the scan just found: no skipped file, no error, no file over the size limit, with a syntax error or with a name declared twice in a plugin's generated code, no fewer files read than it should (`.vue`, `.svelte` or `.astro` files with no plugin, or a `sync.include` that matched nothing), no empty event name, and no dynamic name that could not be resolved (unless `dynamicEvents` is declared). When it is `false`, `send` says why in one line. The server marks names that are missing from a complete snapshot as removed from code, so anything doubtful is `false` (a file that could not be parsed, a failed scan, or an `eventra.json` that is out of date: run `eventra sync` first). A request that is not complete never removes anything. When the code has no event left, `send` sends an empty list only as a complete snapshot, and the server then marks every name removed; an empty `eventra.json` with a scan that is not clean (or that matched no file) still stops with `No events found` and exit code `1`.
- `dynamicCount` is the number of event-name call sites that could not be resolved to any string (for example `track(name)` with an unknown `name`). The dashboard uses it to warn that such names may show up as unexpected events.
- `branch` is the current branch, read from the usual CI variables (`GITHUB_REF_NAME`, `CI_COMMIT_REF_NAME`, `BRANCH_NAME`, `BITBUCKET_BRANCH`, `CIRCLE_BRANCH`, `BUILDKITE_BRANCH`, `VERCEL_GIT_COMMIT_REF`) and otherwise from `git`; it is left out when unknown (for example a detached checkout with no CI variable). `cliVersion` is the CLI version.

Run `send` from the main branch in CI: a snapshot from a feature branch describes that branch. A server that predates these fields rejects them, so `send` repeats the request once with the plain event list. The extra scan adds the same time as one `eventra sync`.

Network resilience:

- Up to 4 attempts with exponential backoff + jitter (capped at 8 s)
- Retries on 429 and 5xx responses, and on transport errors (timeout / DNS / connection reset)
- Permanent failure (4xx other than 429) surfaces immediately without retry
- 10 s timeout per attempt via `AbortController`

---

## Plugins

The CLI core is framework-agnostic. Extensions are **separate npm packages** with their own types - the CLI loads them from `eventra.json` and adapts their output internally.

### Vue (`.vue` SFC)

Install the official Vue plugin and enable it in config:

```bash
pnpm add -D @eventra_dev/cli-plugin-vue
```

```json
{
  "plugins": ["@eventra_dev/cli-plugin-vue"],
  "sync": {
    "include": ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
    "exclude": ["node_modules", "dist", ".next", ".git"]
  }
}
```

The plugin:

- parses each `.vue` file with the real Vue compiler (`@vue/compiler-sfc`) into a single virtual TypeScript module combining `<script>`/`<script setup>`
- extracts `track()` calls from the script exactly like a regular `.ts` file (direct calls, wrappers, propagation)
- detects `event="feature_name"` attributes in `<template>` - both literal and dynamic (`:event="expr"`); dynamic bindings resolve through the same module scope as the script, or surface as a dynamic occurrence if unresolvable
- reads calls written anywhere in the template: `@click`/`v-on` handlers (several statements, multi-line arrows), `{{ }}` interpolations and the expressions of `v-bind`, `v-if`, `v-show`, `v-model`, `v-html`, `v-text`
- Nuxt `.vue` files (pages/layouts/components) are handled the same way; auto-imported composables resolve once the project has run `nuxt prepare`/`nuxt dev`
- finds a prop of any name that a `<script setup>` component (`defineProps`) or an Options API component (`props: [...]` read as `this.x`) sends to a tracking call, at every place the component is imported and used; components that are not imported are not followed (see [Props and inputs of any name](#props-and-inputs-of-any-name))

`sync.include` does **not** need `**/*.vue` manually - the plugin registers `**/*.vue` via `includeGlobs`. A `<template lang="pug">` is not read (the CLI says so; the script is). See [`@eventra_dev/cli-plugin-vue`](https://www.npmjs.com/package/@eventra_dev/cli-plugin-vue) for details.

### Svelte (`.svelte`)

```bash
pnpm add -D @eventra_dev/cli-plugin-svelte
```

```json
{
  "plugins": ["@eventra_dev/cli-plugin-svelte"]
}
```

The plugin:

- parses each `.svelte` file with the real Svelte compiler (`svelte/compiler`) into a single virtual TypeScript module combining `context="module"` and instance `<script>` blocks
- extracts `track()` calls from the script exactly like a regular `.ts` file (direct calls, wrappers, propagation); Svelte 5 runes (`$props`, `$state`, …) pass through untouched
- reads calls anywhere in the markup: handlers, `{expr}`, `{@html}`, block expressions (`{#if}`, `{#each}`, `{#key}`, `{#await}`), `use:`/`class:`/`transition:` directives and attribute values
- detects `event="feature_name"` attributes on any tag - plain elements, components, `{#if}`/`{#each}`/`{#await}`/`{#key}` blocks, slots - both literal and dynamic (`event={expr}`); dynamic bindings resolve through the same module scope as the script, or surface as a dynamic occurrence if unresolvable; the `{event}` shorthand and a mixed value (`event="a-{b}"`, read as a template literal) work too
- finds a prop of any name (`export let` or `$props()`) that a component sends to a tracking call, at every place the component is imported and used; `<svelte:component>` is not followed (see [Props and inputs of any name](#props-and-inputs-of-any-name))

`sync.include` does **not** need `**/*.svelte` manually. In SvelteKit run `npx svelte-kit sync` first: a fresh checkout has no `.svelte-kit/tsconfig.json`, so `$lib` imports cannot be followed (the CLI warns about a missing extended `tsconfig.json`). See [`@eventra_dev/cli-plugin-svelte`](https://www.npmjs.com/package/@eventra_dev/cli-plugin-svelte) for details.

### Astro (`.astro`)

```bash
pnpm add -D @eventra_dev/cli-plugin-astro
```

```json
{
  "plugins": ["@eventra_dev/cli-plugin-astro"]
}
```

The plugin:

- parses each `.astro` file with the real Astro compiler (`@astrojs/compiler`) into a single virtual TypeScript module from the frontmatter
- extracts `track()` calls from the frontmatter exactly like a regular `.ts` file (direct calls, wrappers, propagation); `Astro.props` and other globals pass through untouched
- reads calls in template expressions (`{track("x")}`, `attr={expr}`, `{...spread}`) and in the page's `<script>` tags, each as a module of its own, except `<script define:vars={{ ... }}>`, which is read where the frontmatter's variables are in scope (quoted `onclick="..."` strings are browser text and are not read)
- detects `event="feature_name"` attributes on any tag, including inside JSX expressions (`{cond && <Button event="..." />}`, `.map()`) - both literal and dynamic (`event={expr}`, including the `{event}` shorthand and `` event=`a-${b}` ``); dynamic bindings resolve through the same module scope as the frontmatter, or surface as a dynamic occurrence if unresolvable
- finds a prop of any name (`Astro.props`) that a component sends to a tracking call, at every place the component is imported and used (see [Props and inputs of any name](#props-and-inputs-of-any-name))

`sync.include` does **not** need `**/*.astro` manually. A page with about 700 or more children under one element, markup nested about 1000 levels deep (an end tag left out counts as nesting, as the compiler reads it), about 8000 elements, or markup that is large for how it nests, is too large for the Astro compiler: its frontmatter and scripts are read, the template is not, and the CLI names the file. See [`@eventra_dev/cli-plugin-astro`](https://www.npmjs.com/package/@eventra_dev/cli-plugin-astro) for details.

### Angular (`.html` via `templateUrl`, and inline `template:`)

```bash
pnpm add -D @eventra_dev/cli-plugin-angular
```

```json
{
  "plugins": ["@eventra_dev/cli-plugin-angular"],
  "sync": {
    "include": ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
    "exclude": ["node_modules", "dist", ".angular", ".git"]
  }
}
```

The plugin:

- parses each component template with the real Angular compiler (`@angular/compiler`) into a virtual TypeScript module, paired with its component class (`foo.component.html` ↔ `foo.component.ts`, Angular CLI's default naming)
- extracts `track()` calls from the component class exactly like a regular `.ts` file (direct calls, wrappers, propagation) - no plugin needed for that part
- reads calls in the template: `(click)` handlers, `[input]` bindings, `{{ }}` interpolations, `*ngIf` and `@if`/`@switch`/`@for`, written against the component class (`track('x')` is `this.track('x')`); an `.html` file no component names as its `templateUrl` is skipped when it does not parse
- detects `event="feature_name"` attributes on any tag, including `*ngIf`/`*ngFor` and the `@if`/`@for`/`@switch` block syntax - both literal and dynamic; a dynamic binding resolves against the component instance (`this.field`, including getters), or surfaces as a dynamic occurrence if unresolvable
- finds an input of any name (`@Input()`, `input()`) that a component sends to a tracking call, at every template that uses the component by its selector (a child with an inline `template:` included); NgModule-only children and `inputs: []` are not followed (see [Props and inputs of any name](#props-and-inputs-of-any-name))
- use `[attr.event]="expr"`, not `[event]="expr"`, for a dynamic binding on a plain HTML element (the plugin tells the CLI when it sees `[event]` on a native tag, and `sync`/`check` print a note "Notes on"; it never changes the exit code) - `[event]` is a property binding that Angular's real compiler rejects (`NG8002`) unless the element is a component that actually declares `@Input() event`; both forms are detected identically by the plugin, only `[attr.event]` is guaranteed to compile

`sync.include` does **not** need `**/*.html` manually. A component with an inline `template: "..."` (a string or a backtick string with no `${}`) is read from its `.ts` file the same way: the template's calls are added to the component class in that file, so the file keeps its own line numbers. The `.ts` file has to be matched by `sync.include`, as it always was; the plugin does not widen the scan. Requires Node `^20.19.0 || ^22.12.0 || >=24.0.0` (`@angular/compiler`'s own requirement; the CLI itself needs Node 20.19+); on an older Node the plugin stops with a message saying so and `eventra init` does not add it. A file may declare several components (each inline template is read against its own class), and `Component` imported under another name (`import { Component as Cmp }`) is recognised. See [`@eventra_dev/cli-plugin-angular`](https://www.npmjs.com/package/@eventra_dev/cli-plugin-angular) for details.

### Before publishing / local development

Plugins are resolved from your project's `node_modules` (same as any dependency):

```json
{
  "devDependencies": {
    "@eventra_dev/cli-plugin-vue": "file:../cli-plugin-vue"
  }
}
```

The plugin package must be built (`dist/`) before use. Unpublished plugins work the same way - only the install source differs.

### Plugin contract (for authors)

External plugins export an object (or factory) with:

| Field | Purpose |
|-------|---------|
| `id` | Unique preprocessor name |
| `includeGlobs` | Extra glob patterns merged into the scan |
| `match(path)` | Whether this plugin handles a file |
| `transform({ path, source, eventAttributes })` | `eventAttributes` lists the attributes to read as an event name: always `event`, plus `data-track` with the `openpanel` preset and any `attribute` rule from `sinks` (CLI 2.7.12 or later; a plugin treats a missing list as `["event"]`). Returns `{ modules: [{ path, content }] }`, and optionally `notes` (hints, never a failure), `partial` (why the file was read only in part: listed, makes the scan not clean and fails `--strict`) and `dependsOn` (other files the modules were built from: `watch` rescans the file when one of them changes) |
| `staticSinks?` | Declarative callee-based sink rules (CLI converts to internal detectors) |

No dependency on `@eventra_dev/eventra-cli` is required - the host CLI loads the plugin, converts `staticSinks` into its own internal sink detectors, and calls `transform()` on matching files; the plugin never imports anything from the CLI itself.

**Only the four official plugins can be loaded** (`@eventra_dev/cli-plugin-angular`, `-astro`, `-svelte` and `-vue`). `eventra.json` is meant to be committed to git, so its `plugins` array is effectively PR-editable; since the CLI `import()`s whatever is listed there, an arbitrary specifier would be arbitrary code execution on every machine that runs `sync`/`check`/`watch`. Those are the only names the CLI loads (a new plugin needs a new CLI release that lists it), and `@eventra_dev` is an npm scope only the Eventra maintainers can publish to. Before importing, the CLI also reads the `name` in the installed package's own `package.json`: a package that calls itself something else (an npm alias such as `"@eventra_dev/cli-plugin-vue": "npm:other-package"`, or a git dependency of another package) is refused with a message. A plugin folder that git tracks, such as a `node_modules` committed to the repository, is refused too, because a package that npm, pnpm or yarn installed is not in git (set `EVENTRA_ALLOW_TRACKED_PLUGINS=1` for a repository that holds the plugin's own source; if git cannot be run or the folder is not in a repository, nothing is known and the plugin loads). A `file:` dependency can still claim the official name in its `package.json` and be loaded. Review changes to `package.json` and the lockfile as you would for any dependency (they can run install scripts anyway). Any other entry in `plugins` is skipped with a console warning instead of being imported - third-party/community plugins aren't supported today. A plugin listed twice is loaded once, an entry that is not a string is skipped with a warning, and a plugin that cannot be loaded stops the scan with one line naming it (`EVENTRA_DEBUG=1` adds the stack).

---

## Configuration

```json
{
  "events": [],
  "functionWrappers": [],
  "plugins": [],
  "sinks": [],
  "dynamicEvents": [],
  "sync": {
    "include": ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}"],
    "exclude": ["node_modules", "dist", ".next", ".git"],
    "maxFileSize": 2000000
  }
}
```

This is the shape `eventra init` writes. `apiKey` and `endpoint` (see the table) are optional and `eventra init` writes neither (the key lives in `EVENTRA_API_KEY` or `eventra.local.json`, and `send` uses Eventra Cloud when there is no `endpoint`; a saved file leaves out an empty one). A file written by `eventra init` always has `plugins` (an empty list when no framework plugin is enabled) and only contains `sinks` and `dynamicEvents` when they are not empty, and `sync.maxFileSize` only when it differs from the default (and its `sync.exclude` also lists `coverage`, `.svelte-kit`, `.astro`, `.angular`, test files and `__tests__` / `__mocks__` folders); add them by hand when needed.

| Field | Description |
|-------|-------------|
| `apiKey` | Legacy inline API key - leave empty. Use `EVENTRA_API_KEY` or `eventra.local.json` instead (see [`eventra send`](#eventra-send)) so a real key never ends up in this committed file |
| `endpoint` | Custom `eventra send` target (e.g. self-hosted). `EVENTRA_ENDPOINT` overrides it. Non-default values from this file need one-time local approval, and a non-local `http` endpoint produces a warning - see [`eventra send`](#eventra-send) |
| `plugins` | The names of the official plugins to `import()` at startup (`@eventra_dev/cli-plugin-angular`, `-astro`, `-svelte`, `-vue`). Anything else is skipped (see [Plugin contract](#plugin-contract-for-authors)) |
| `sinks` | Third-party analytics calls to treat as event sources, e.g. `[{ "preset": "posthog" }]` (see [Third-party analytics](#third-party-analytics-sinks)) |
| `dynamicEvents` | Names that a computed `track(...)` call can produce, declared by hand (see [Dynamic names](#dynamic-names)) |
| `sync.maxFileSize` | Largest file, in characters, that is analysed. Default 2,000,000; a bigger file is listed as ignored |
| `sync.include` | Base glob patterns; plugin `includeGlobs` are merged automatically. Default: `**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}`. Write `/` in a pattern; a Windows-style `\` is read as `/`. A single string is read as a list of one. A framework plugin adds its own globs (`**/*.vue` and so on): they are limited by `sync.exclude`, not by `sync.include`, so a narrowed `include` does not stop component files elsewhere from being read |
| `sync.exclude` | Paths skipped during scan. Default for a config that has none: `node_modules`, `dist`, `.next`, `.git`. `eventra init` writes a longer list into a new `eventra.json`: that plus `coverage`, the folders frameworks generate (`.svelte-kit`, `.astro`, `.angular`), test files (`**/*.{test,spec}.{ts,tsx,js,jsx}`) and `__tests__`/`__mocks__` folders. A plain name such as `dist` (or `dist/`) matches at any depth (nested `packages/*/dist` too); `/dist` or `./dist` is the folder at the project root; entries containing `/` or glob characters are used as written. `node_modules` is never scanned, whether you list it or not |

`eventra init`/`eventra send` never write a real key into this file - they write to `eventra.local.json` instead, which is automatically added to `.gitignore`.

---

## How it works

1. Load built-in plugins (`eventra-sdk` sink detector) and any packages listed in `plugins`.
2. Glob project files (`sync.include` + plugin `includeGlobs`).
3. Run file preprocessors (e.g. `.vue` → virtual `.ts` modules).
4. Load sources into an incremental TypeScript program (with SDK type shim).
5. **Phase 1** - find `Eventra` instances from `@eventra_dev/eventra-sdk` and register function wrappers that call `.track()`.
6. **Phase 2** - resolve static event names and wrapper propagation chains, a wrapper that calls another wrapper included (sink detector chain includes plugin sinks).
7. Write results to `eventra.json`.

`watch` tracks **disk source files** (including `.vue`), re-runs preprocessors on change, and incrementally updates the engine.

No runtime execution. No monkey-patching.

Scan time and memory grow with the project: a repository of several thousand files takes tens of seconds and a few GB of memory (the CLI raises its own memory limit, see [Monorepos](#monorepos)). A file over 2 MB (or over `sync.maxFileSize`) is not analysed, is listed in the closing summary, and fails `--strict`, because the events in it are missing from the scan; put a generated bundle in `sync.exclude`, or raise `sync.maxFileSize` if it is your own source.

---

## Requirements

- Node.js 20.19+ (`engines`: `>=20.19.0`, what its file-watching dependency requires). Node 18 and 20 are past their end of life; Node 22 or 24 LTS is recommended, also in CI
- TypeScript/JavaScript source using `@eventra_dev/eventra-sdk`

---

## Test Coverage

Two test layers, **1667 unit tests + 14 e2e fixtures + 3 `check` exit-code scenarios + 1 `watch` scenario**.

**100% statement/branch/function/line coverage** (v8 provider, `pnpm test:coverage`), enforced via a `coverage.thresholds` block in `vitest.config.ts` so a regression fails the build instead of silently slipping under 100%. This measures the vitest unit layer only; the e2e/`check`/`watch` fixtures run against the compiled `dist/` binary via `tsx tests/run.ts` and aren't coverage-instrumented. A handful of genuinely unreachable defensive branches (TS-internal invariants - e.g. an aliased import symbol is always fully resolved before its own declarations are ever inspected - that don't hold a second outcome in practice) are marked with `/* v8 ignore */`, with an inline comment explaining why, rather than tested.

**Mutation testing** (`pnpm test:mutation`, Stryker, list in `stryker.conf.json`) covers the files that decide what counts as an event: `src/analysis/sdk/isEventraTrackCall.ts` (only the real SDK class and its `withUser()` and `withRequest()` scopes), the built-in SDK sink, the `check` tip, the scanner's identity counts and `src/analysis/extractor/passedFunctionExtractor.ts` (a tracking function handed to another function), besides the detection and config code listed there. Code that is unreachable for v8 is excluded for Stryker too. Tests that call `process.chdir()` are skipped under Stryker (`vitest.stryker.config.ts`), since its worker threads do not support it.

**Unit tests (vitest)** - 88 test files covering core modules:

| Module | Covers |
|---|---|
| `ImportGraph` | Forward/reverse edges, cycles, stale-edge cleanup, file removal |
| `Scheduler` | Batch coalescing, last-write-wins per file, sequential bursts, error propagation |
| `DocumentRegistry` | Path normalization, version bumping, no-op on identical content, `ensure()` from disk |
| `CompilerContext` | Stage/update/remove files, `resolveModule` with `tsconfig.json` `paths`, source-file enumeration, nearest `tsconfig.json` per file, `references`, workspace packages without an install |
| `wrapper chains` | A wrapper calling a wrapper (depth 2 and 3), either file order, generics, destructuring, cycles, watch updates |
| `hook wrappers` | `return { capture }`, a function returned through `useCallback` or `useMemo`, dynamic `import()` receivers, `.then` callbacks, promise-typed getters |
| `respawn` | Heap sizing (a container's lower memory limit counts), only scanning commands respawn, signals reach the child, no second respawn, explicit `--max-old-space-size` respected |
| `EventraEngine` | Direct calls, SDK isolation, cross-file wrappers, file updates, file removal, wrapper filtering |
| `PluginRegistry` | Built-in SDK sink, preprocessors, virtual-path mapping, include-pattern dedup |
| `external plugin adapter` | Transform output mapping, static sink registration, invalid result rejection |
| `external plugin dynamic sink` | A non-literal argument at a plugin-declared static sink surfaces as a dynamic occurrence instead of being silently dropped |
| `vue-shaped`/`svelte-shaped`/`astro-shaped` external plugin | Adapter path for script + template virtual modules and `staticSinks`, one suite per framework |
| `processFile` | Script-kind detection, import/export specifier extraction |
| `extractTemplateExpressions` | Vue/Svelte/Astro attribute patterns |
| `config` | `normalizeConfig` (sort events, dedupe wrappers, defaults, preserve `apiKey`/`endpoint`/`sync`/`plugins`); `resolveApiKey` env-var > `eventra.local.json` > legacy-inline priority, `saveLocalApiKey`'s gitignore-append, no write through a symbolic link, endpoint approvals in the per-user folder (never read from `eventra.local.json`) |
| `scanResults` (`buildConfigFromScan`) | Replace events + wrappers, preserve everything else |
| `hash` | Stability and uniqueness |
| `SDK class origin` | Only the SDK's own `Eventra` class counts: one declared in the CLI's `declare module "@eventra_dev/eventra-sdk"` stand-in or in a `.d.ts` of the installed package (a workspace link included); a class of your own named `Eventra`, or a folder called `eventra-sdk`, does not |
| `cross-file SDK detection` | Direct `.track()` and wrapper calls resolve across files even when the call-site file never imports the SDK package itself |
| `dynamic event reporter` | Dynamic vs. static call classification, end-to-end `registerDynamicEventReporter` invocation |
| `load plugins` | Only the four official plugin names are loaded, a package installed under that name that calls itself something else is refused, accepted/rejected plugin shapes |
| `plugin committed to git` | A plugin folder tracked by git is refused (`EVENTRA_ALLOW_TRACKED_PLUGINS=1` allows it), an installed one loads, the repository's git config does not run |
| `Nuxt auto-import compatibility` | Ambient `declare const x: typeof import(...)` shape resolution - a hand-written fixture; a real `nuxt prepare` project was also verified manually, but that check is not automated |
| `cast wrappers` | A hook result or a wrapper kept behind `as`, `<T>`, `!`, `satisfies` or parentheses, a hook over a hook that casts the inner result (as Langfuse's `useEvalCapture`), and a cast of something that is not a call or a function |
| `passed functions` | A tracking function given as an argument, as a member of an object (short, renamed, `options.capture`), to a callback prop the component calls, and on through a second function; a name passed along, an unknown one reported with its cause, values that are not tracking functions, a cycle, `{ capture }` when the hook's types are lost, a function called through a variable typed `any` or a cast, and a chain longer than five functions reported with the cause `depth` |
| `wrapper rest tuple` | `function track(...[event, props])`: the name at its place in the tuple (after other parameters, with a hole, through a local `const`, an object or array pattern inside the tuple, another wrapper), an index of the tuple's own `...rest` (`...[first, ...rest]`, `rest[0]`), and what is not followed: the whole `...rest` array, a `...rest` inside a nested pattern, a name that is not one of the tuple's. A call that sends such a name is listed as a dynamic event name with the cause `pattern`, because the calls of that function are not read. Array patterns on any parameter (`[event]`, `{ list: [event] }`) and an index of a rest parameter (`args[0]`) are read at each call; a call whose array the scan cannot see is listed as a dynamic name at that call |
| `nested const objects` | `E.A.name` through a `const` object (any depth, `as const`, element access, imported, re-exported, renamed through another `const`), and what stays dynamic: `let`, a value from a call, a missing or computed key, a spread of an unknown object, constants that refer back to each other |
| `namespace constants` | A constant in a namespace, a nested namespace, an enum inside one and a module imported as `import * as` (a constant object read through it too), the cause of a constant whose value is not known (`env`, `call`, `template`), a member the namespace does not have |
| `redeclarations` | A name declared twice in a plugin's generated module (with `// @ts-nocheck`, as the real plugins write it): two components whose scripts are not modules (listed on both, with the line, and the event that was lost), the same components as modules (nothing listed, both events found), two declarations in one module (the first line and how many more), an Angular template module (named as the template), other type errors (never listed), a plain `.ts` file (never listed); also through `scanProject` and `watch` |
| `wrapper paths and patterns` | The four gaps closed in 2.9.0, each with what must still not be guessed: a shorthand `{ event }` in a wrapper over a `sinks` rule (listed as the wrapper's, so `--strict` passes), a dotted `nameProperty` filled in by the wrapper's caller, a constant object read through `import * as` or a namespace, and an index of the `...rest` inside a rest tuple |
| `property propagation` | Direct/optional/nested property access, destructured/aliased/nested-destructured params, element access, enum member access (same-file and cross-file), wrapper detection surviving a cast/non-null assertion, and direct object-literal payloads to `track()` staying ignored (including when cast) |
| `send()` | Endpoint trust-on-first-use (TOFU): default-trusted, blocked-until-approved, approve-then-persists, re-block-on-change, env-var-bypasses-approval, an approval committed in `eventra.local.json` ignored |
| `wrapper detector plugin` | A custom `WrapperDetector` (e.g. a template-literal wrapper shape the built-in analyzer can't cover) alongside the built-in fallback |
| `configured sinks` | `sinks` rules and the PostHog, Segment, Amplitude, OpenPanel, GA4, Mixpanel and RudderStack presets: Mixpanel's identity-first form, OpenPanel hooks, renamed hook results, `data-track` and attribute rules, spreads written in place, dotted `nameProperty` through constants and wrappers (also written in place in the wrapper, `metadata({ track: { event: name } })`), the shorthand `{ event }` in a wrapper listed as the wrapper's, every call shape, receivers traced through imports, re-exports, hooks, typed fields and aliases, the `when` guard, spaced names, wrong-typed config, circular chains |
| `sink presets` | The package table behind the presets: detection per package, order, legacy and detect-only flags, rules vetted only against their own preset's packages |
| `hook result member` | `const analytics = useAnalytics(); analytics.trackEvent(...)` with a declared result type (as saleor-dashboard), `useAnalytics().trackEvent(...)`, a cast, a hook returning another hook's result (dotted and destructured), a self-returning hook and the hop limit, a member typed by a class, a member that sends nothing |
| `init` script tags | gtag.js loaded by a `<script>` tag or set from code (as Outline) offers `ga4`, the Segment, Amplitude, PostHog and OpenPanel snippets (old and new forms) offer their presets and an npm import does not, an HTML page, no second `ga4` when package.json has it, tests, excluded folders, files over the size limit and unreadable files ignored |
| `project dependencies` | package.json and workspace reading for `eventra init` (`workspaces`, pnpm-workspace.yaml, negations, caps, patterns that leave the project, unreadable files) |
| `init` | `eventra init` prompts, pre-selected presets, written config, exact console output, API key kept out of `eventra.json` |
| `preset package check` | The registry verdicts behind `pnpm check:presets` (missing, deprecated, stale, legacy) |
| `license` | `LICENSE` is the complete MIT text, its holder is the package author, and both match `package.json` |

**End-to-end fixtures** - 14 isolated TS projects scanned via `eventra sync`:

| Fixture | Covers |
|---|---|
| `sdk/direct` | Plain `tracker.track()` calls |
| `frontend/react`, `frontend/next`, `frontend/vue` | Framework-specific code shapes |
| `backend/node`, `backend/express`, `backend/nest` | Backend wrappers and middleware chains |
| `wrappers/function` | Local wrapper functions, methods, objects, ternaries, templates |
| `wrappers/barrel` | `export * from "./tracker"` re-exports |
| `wrappers/default-export` | `export default function trackFeature` propagation |
| `wrappers/path-aliases` | `tsconfig.json` `paths` mapping (`@app/*`) |
| `sinks/presets` | PostHog, Segment, Amplitude and GA4 side by side, including `gtag("config")` that must not count |
| `sinks/spaced-names` | Names with spaces and colons through the SDK, PostHog (client and server shapes), a custom rule, wrappers and JSX, plus calls that must be ignored |
| `watch-incremental` | Engine state across sequential file updates (matches `sync` output) |

**`eventra check` exit-code scenarios:**

- Drift → exit `1`
- `--fix` writes scan results into `eventra.json` → exit `0`
- Parity (no drift) → exit `0`

**`eventra watch` scenario:** a real `watch` process detects a brand-new file (created after startup) and its `.track()` call lands in `eventra.json`.

Run locally:

```bash
pnpm --filter @eventra_dev/eventra-cli test       # unit + e2e + exit codes
pnpm --filter @eventra_dev/eventra-cli test:unit  # vitest only
pnpm --filter @eventra_dev/eventra-cli test:e2e   # fixtures + check exit codes
```

> **Node version note:** the CLI needs Node 20.19+ (see `engines`), and so does its test suite. CI runs the matrix on Node 20, 22 and 24; locally, use Node 22 or 24.

---

## License

MIT, copyright (c) 2026 [Yuriy Korolik](https://github.com/and-1991). See [LICENSE](LICENSE).
