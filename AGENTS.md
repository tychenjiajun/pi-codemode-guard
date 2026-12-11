# Agent Instructions

## Package Manager
- Use **pnpm**: `pnpm install`

## Commands
| Task | Command |
|------|---------|
| Run all tests | `pnpm test` |
| Type check | `pnpm typecheck` |
| Run a single test file | `pnpm vitest run src/dialect/detect.test.ts` |

## Key Conventions
- This is a **pi extension** — entry point is `src/index.ts` (declared in `package.json` under `pi.extensions`)
- Source lives under `src/`, grouped into `core/` (pure AST/catalog infrastructure), `passes/` (the string → string compile passes) and `dialect/` (detection + translation). Tests are `*.test.ts` alongside the module they cover; shared fixtures live in `src/test-support.ts`
- Keep the compiler **pure**: every pass in `src/passes/` takes a string and returns a string; no I/O, no pi state. Passes that need the tool catalog get it as a name list (`translateCodemode(code, { tools, dialect })`, `rewriteToolIdentifiers(code, tools?)`, `compileCodemodeSource(input, { tools })`), so they stay data-only
- A compile pass must be **best-effort and idempotent**: `compile(compile(x)) === compile(x)`, and an unparseable script is returned unchanged (with a warning) instead of throwing
- Translation is **statement-based**, not whole-snippet: `translateCodemode` parses once and repairs each construct by its shape, so a snippet that mixes dialects is fully translated. Do not reintroduce a single-dialect `if/else` in `compile.ts`; add a rule to `dialect/translate.ts` instead
- Use `vi`/fixtures for time-dependent or UI tests; mock `pi` and `ctx.ui` as `index.test.ts` does

## Architecture

```
src/
  index.ts            pi extension entry (tool proxy + tool_call/tool_result hooks)
  arguments.ts        prepareArguments normalization
  compile.ts          the pipeline
  diagnostics.ts      script-failure source excerpt (a tool_result concern, not a pass)
  contract.ts         details.piCodemodeGuard interop contract
  ui.ts               compile receipt + transient footer status
  test-support.ts     shared test fixtures + the live-sandbox probe helper
  core/               pure infrastructure shared by every pass
  passes/             the string -> string compile passes
  dialect/            dialect detection + statement translation
```

Root files:
- `index.ts` — Extension entry. Runs `createCodemodeExtension()` through a `pi` proxy that adds `prepareArguments` to the codemode tool; compiles validated `code` in the `tool_call` handler; stamps `details.piCodemodeGuard` and appends a script-failure excerpt in `tool_result`
- `arguments.ts` — Pre-validation argument normalization (`prepareArguments` shim): raw string, alias fields, nested source, JSON programs
- `compile.ts` — The compiler pipeline (fences → options → JSON program → dialect TypeScript → generic strip-typescript → multiline-string repair → IIFE → statement translation → await → identifiers) and the public `CompileOptions`/`CompileResult`
- `diagnostics.ts` — `scriptFailureExcerpt(code, resultText, { rewritten })`: turns pi's bare `SyntaxError: … / at codemode.js:L:C` into the failing line with a caret (pi #12510). Pure string → string, but a **result** concern: positions refer to the code pi ran, so it runs in `tool_result`, never in `compile.ts`
- `contract.ts` — Versioned `details.piCodemodeGuard` interop contract
- `ui.ts` — Compile receipt + transient footer status

`core/` — pure, dialect-agnostic infrastructure (no rewriting):
- `parse.ts` — Shared acorn parsing helpers (`parseScript`, `parseError`, `childNodes`, `walk`, `memberPropertyName`, `isFunctionNode`)
- `scope.ts` — Scope/binding analysis (`collectBoundNames`, `isShadowedAt`, `isReferenceIdentifier`, `isDeclarationPosition`, `patternBinds`), shared by detection, translation, the await pass and the identifier rewrite
- `catalog.ts` — Tool catalog (`buildCatalog`) and catalog-aware path resolution (`resolveToolPath`, with dialect hooks for an alternate spelling and a fallback)
- `cloudflare-names.ts` — Cloudflare's `sanitizeToolName` rules and `resolveCloudflarePath` (a `resolveToolPath` built with Cloudflare's spelling as the alternate identifier)
- `replacements.ts` — Shared source-range replacement selection (`selectReplacements`) and splicing (`applyReplacements`)
- `identifiers.ts` — pi's `toCodemodeIdentifier` rule
- `pi-globals.ts` — the single home for the sandbox environment vocabulary: `PI_LOOKUP_HELPERS` (the promise-returning helpers — the await pass's `ASYNC_GLOBALS` and a detector signal), `PI_SANDBOX_GLOBALS` (every non-tool identifier pi injects — pi runs a script as `(async () => { … })` with these defined on `globalThis`, so a script may shadow one with its own binding), `PI_SANDBOX_BUILTINS` and `JS_GLOBALS` (QuickJS builtins and ambient language globals verified present in the sandbox, so the translator never mistakes one for a provider namespace or a bare tool), and `PI_SANDBOX_HOST_GLOBALS` (the host/environment globals, each classified present-in-the-sandbox XOR absent-with-an-`UNSUPPORTED_GLOBALS`-row — never both, never neither — an invariant locked by table-driven tests in `dialect/signals.test.ts`, so the vocabulary cannot drift from the real sandbox). `JS_GLOBALS`/`PI_SANDBOX_BUILTINS`/`PI_SANDBOX_GLOBALS` are additionally reconciled against a **live sandbox probe** by `core/pi-globals.test.ts` (it runs `Object.getOwnPropertyNames(globalThis)` inside Pi's real QuickJS sandbox through `executeInSandbox` from `test-support.ts` and fails in both directions: an unclassified sandbox global, or a table entry the sandbox lacks)
- `shims.ts` — The inline runtime shims the translator splices in (`OPENCODE_SEARCH_SHIM`, `CLOUDFLARE_SEARCH_SHIM`/`DESCRIBE_SHIM`, `CODEMODE_KEYS_SHIM`, `namespaceKeysShim`) and the Cloudflare platform-method registry (`CLOUDFLARE_PLATFORM_SHIMS`/`_UNSUPPORTED`/`_METHODS`)
- `guards.ts` — `isRecord`
- `lexical.ts` — `stripComments` for the unparseable-TypeScript signal fallback

`passes/` — the compile passes, in pipeline order:
- `fences.ts` — Markdown fence stripping
- `options.ts` — `// @options:` / Codex `// @exec:` line normalization and field-alias mapping; also relocates a misplaced exact `// @options:` line (pi ≥ 1.2.0 fails the call when it is not the first line) and neutralizes duplicates
- `loose-json.ts` — tolerant JSON repair for the options body
- `program.ts` — JSON tool-call programs → `await tools.<id>({...})` JavaScript
- `typescript.ts` — TypeScript syntax stripping via sucrase (TanStack's `execute_typescript`, Vercel's `{ js }`, DeepSeek PTC's `run_code`, and any stray TypeScript)
- `repair-multiline-string.ts` — rescues a script that cannot parse because a quoted literal holds raw newlines (a heredoc in `"…"`), by decoding the literal and re-encoding it as a template literal; kept only when the whole script then parses
- `iife.ts` — Redundant async-IIFE unwrapping
- `await-inject.ts` — acorn-based missing-`await` repair (the pi #10555 bug)
- `rewrite.ts` — catalog-aware `tools["a-b"]` → `tools.a_b` identifier rewriting (`rewriteToolIdentifiers(code, tools?)`)

`dialect/` — detection and translation:
- `signals.ts` — Shared dialect vocabulary: the `CODEMODE_DIALECTS` list and `CodemodeDialect` type, `TANSTACK_BINDING_PREFIX`, and the `UNSUPPORTED_GLOBALS` table (globals pi's sandbox lacks — either a dialect row (`codex`/`ptc`) or a `runtime` row for a general-purpose API such as `fetch`/`crypto`/`Buffer` — with each row's warning message and distinctive-detection flag). The table is the single source of truth for both the detector's signals and the translator's warnings — add a dialect global or a `runtime` row there; every `runtime` row must also be classified in `PI_SANDBOX_HOST_GLOBALS` (`core/pi-globals.ts`), and no table name may appear in the translator's skip vocabulary — both enforced by `signals.test.ts`
- `detect.ts` — `detectCodemodeDialect(code, { hadOptionsLine, hadExecLine })` (pi/opencode/cloudflare/tanstack/vercel/ptc/codex/unknown); the context flags restore the pragma signals that pass 2's split removed
- `translate.ts` — The statement-based translator: one AST walk that applies every dialect's rewrite rules by construct shape (OpenCode namespace paths + the `search(...)` builtin/legacy `$codemode`, Cloudflare `codemode.*`/providers, TanStack `external_<tool>`, Vercel/PTC `tools["raw"]`, Codex-only helpers, bare tool calls, and the Pi-native blank-`searchTools` repair). It also exports the single-dialect entry points (`compileOpencodeDialect`, `compileCloudflareDialect`, `compileTanstackDialect`, `compileVercelDialect`, `compilePtcDialect`, `compileCodexDialect`) — thin `only`-scoped wrappers kept for the isolated dialect tests — and re-exports `cloudflareSanitize`/`cloudflareUnsanitize` from `cloudflare-names.ts`. There are no per-dialect compiler modules; the rules live only here. Its skip set (`RESERVED_GLOBALS`) is the present vocabulary only — `JS_GLOBALS` ∪ `PI_SANDBOX_GLOBALS` ∪ `PI_SANDBOX_BUILTINS` from `core/pi-globals.ts` — so an absent global can still be rewritten when the catalog confirms it, and is warned about only when nothing resolves

## Why a tool proxy instead of an override
`prepareArguments` runs **before** pi validates tool arguments, so it is the only
place that can rescue a raw string, an alias field, or a JSON program. The
built-in codemode tool is registered by a **replaceable** extension (in the CLI,
`builtin: true, replaceable: true`), and pi drops that extension when another
extension registers a tool named `codemode` during load. On pi ≥ 1.1.0 that drop
emits a startup warning (``built-in extension `codemode` was not loaded``); it is
cosmetic — the guard's own `codemode` tool is the registered one — but users can
silence it with `"extensions": ["-builtin:codemode"]`. Reimplementing the tool
would lose `models`, `store()` persistence, and `codemode.mode`, so the guard
instead runs the canonical `createCodemodeExtension()` factory through a small
proxy that augments the definition. Keep it that way: do not fork the codemode
implementation.

## Interop Contract
`details.piCodemodeGuard` (see `contract.ts`) is published on every codemode
result the guard compiled:

- `originalCode` — the source pi validated, before the compiler ran
- `compiledCode` — the source the sandbox received
- `passes` — applied pass ids in order, e.g. `["opencode-dialect(2)", "await-async-calls(2)"]`
- `parsed` — whether the compiler recognized the source
- `dialect` — `"pi"`, `"opencode"`, `"cloudflare"`, `"tanstack"`, `"vercel"`, `"ptc"`, `"codex"`, or `"unknown"`
- `warnings` — non-fatal problems (e.g. a dropped `@options` line or an unresolved OpenCode/Vercel tool path). `translate.ts` deduplicates repeated warnings by key: unresolved tool paths / providers are collapsed per identifier or path (so `tools["nope"]` twice yields one warning), each Codex/PTC helper warns once, and every missing-sandbox global warns once per identifier (`unsupported:<name>`, `runtime` rows included) — unless the reference resolves as a live tool (`resolvesAsTool`: the callee of a call the catalog resolves, or a member-chain root whose full path resolves), where it rewrites warning-free. Unresolved named providers warn only under the `cloudflare` dialect (key `cloudflare-provider:<path>`); any other dialect gets the `` `foo.read` is not a Pi tool path `` hint (key `provider-not-a-tool:<path>`) only when the trailing segment is a live catalog tool, and otherwise stays silent

Consumers must parse via `readPiCodemodeGuardDetails` and fall back to the inline
content for unknown versions. The shape is additive-only; `dialect` and unknown
fields are ignored by older readers.

## Compile passes
Passes run in this order and each may be skipped independently. The pipeline
targets **pi ≥ 1.8.0**, which runs a script as `(async () => { … })` with the
sandbox globals on `globalThis` (pi #11878): a top-level `const tools` is legal
there and merely shadows the global, so the former `rename-wrapper-params` pass
is gone. Every rewrite pass is scope-aware (`collectBoundNames`), so a script's
own `tools` object is never flattened, awaited or bracket-rewritten. `0.1.14` is
the last release that still supports pi 1.2.0–1.7.x — keep the README
compatibility table in sync when a release changes the peer floor:

1. `strip-code-fence`
2. `normalize-options-line`
3. `compile-json-program`
4. `tanstack-typescript` / `vercel-typescript` / `ptc-typescript` — when the detected dialect is `tanstack`, `vercel`, or `ptc`; strips TypeScript syntax via sucrase before `unwrap-iife` can parse it
5. `strip-typescript` — generic TypeScript fallback: only when the dialect is `unknown` and acorn cannot parse the script; best-effort sucrase strip, then the dialect is re-detected (never runs after a dialect TypeScript pass already ran)
5. `repair-multiline-string(N)` — only when the script still does not parse: acorn's own `Unterminated string constant` position marks a quoted literal that contains raw newlines (a shell/node heredoc pasted into `"…"`); its escapes are decoded and re-encoded as a template literal, and the change is kept only when the whole script parses afterwards. The bogus `<dialect>-typescript` strip warning is dropped (the repair proves the source was JavaScript) and the dialect is re-detected
6. `unwrap-iife`
7. `translate-statements` — one statement-based pass over every dialect construct, with a `<dialect>-dialect(N)` id per group that fired (`opencode`, `cloudflare`, `tanstack`, `vercel`, `ptc`, `codex`, `bare`, plus `pi-search-empty(N)` for the blank-`searchTools` rule)
8. `await-async-calls(N)` — insert missing `await` on `tools.*`/lookup helpers
9. `rewrite-tool-identifiers` — `tools["a-b"]` → `tools.a_b`; catalog-aware: with `options.tools` given, the written raw name resolves through `resolveToolPath` first, otherwise the naive `toCodemodeIdentifier` is used

A JSON program (pass 3) is compiler-generated JavaScript: it skips the TypeScript passes, the multiline repair and the statement translation, and runs only `await-async-calls` and `rewrite-tool-identifiers` on the generated script, so raw-JavaScript string steps still get awaited and rewritten.

## Script-failure excerpts (`diagnostics.ts`)
pi reports a failed evaluation as only `SyntaxError: … / at codemode.js:L:C`
(pi #12510: no source line, so models retry blind on shell-heavy scripts) — and a
runtime failure as only `TypeError: … / at <anonymous> (codemode.js:L:C)`.
`scriptFailureExcerpt` turns either into the offending line plus a caret, and
the `tool_result` hook appends it to the result content.

This is deliberately **not** a compile pass, and must not become one: the
position belongs to the code pi *ran* (`event.input.code`), so it can only be
mapped after execution, and a pass is a pure pre-sandbox string → string
transform (`compile.ts` has no result to annotate). The module is still pure —
`(code, resultText, { rewritten }) → excerpt | undefined` — so it is tested
without pi.

The mapping is the whole difficulty, and pi's own internals define it:

- `vm.js` evaluates `(async () => {${code}\n})` as `codemode.js`, sharing line
  1 with the script — reported **line** numbers already match, and only a
  line-1 **column** has the 14-character prefix subtracted
- QuickJS reports columns as 1-based **UTF-8 byte** offsets, so a column becomes
  a character index before slicing (and wide CJK characters take two caret
  columns)
- a compile error's frame is bare `at codemode.js:L:C`, and a runtime failure's
  innermost frame is `at <anonymous> (codemode.js:L:C)`. **Both are expanded**:
  the mapping is the same, and a runtime `TypeError` at `codemode.js:78:65` of a
  78-line script is as unfindable as a compile error. A frame for another file
  (`execute.js`, an inner `<input>`) is never used, and a stack that mentions a
  nested eval is quoted at the outermost `codemode.js` frame

`diagnostics.live.test.ts` runs the real `executeCodemode` (through
`executeInSandbox` in `test-support.ts`) and asserts the caret lands on the
character QuickJS named, so a pi change that moves the wrapper or the column
unit fails a test instead of mis-pointing every excerpt.

Behavioral rules: never block a call (the script already ran); skip entirely
when the result already carries an excerpt (`ALREADY_ANNOTATED` — pi fixed it
upstream, or another extension annotated it); label the position as the
compiled script when `originalCode !== compiledCode` (`rewritten`); clip long
lines around the caret with `…`; and wrap the whole thing in `try/catch` in
`index.ts` so a diagnostics bug can never replace a tool result. When appending
content in `tool_result`, carry `event.structuredContent` through — replacing
`content` otherwise drops it.

## Statement translation (`translate.ts`)

`compileCodemodeSource` no longer picks one dialect and runs that dialect's
compiler. After the preamble passes it calls
`translateCodemode(body, { tools, dialect })`, which parses once and applies
**every** rule to **every** construct, in one walk. A snippet may therefore mix
dialects, and each statement is translated by its shape:

- `tools.<ns>.<tool>` → `tools.<identifier>` (OpenCode) — always, when the live catalog confirms the path, otherwise only when the detected dialect is OpenCode (the tool-handle guard below keeps `tools.read.length` intact)
- tool-handle property access — when `chain.segments.length >= 2` and the first segment alone resolves to a live catalog tool, the chain is a property access on a tool handle (`tools.read.length`, `tools.bash.output`): no rewrite and no warning (`opencodeMember`); `tools.orders.lookup` (first segment not a tool) still flattens. Detection stays catalog-free, so such a source still reports `dialect: "opencode"` in the contract
- OpenCode's global `search({ query, namespace, limit, offset })` → `OPENCODE_SEARCH_SHIM`, awaited, and parenthesized when the result is dereferenced. The input shape must be exactly `SearchInput` (one object literal, keys within the four fields) and the call is rewritten when the detected dialect is OpenCode or no catalog tool is named `search`; a Pi tool named `search` keeps the bare-call rule below. `tools.$codemode.search(...)` maps to the same shim as a legacy spelling, and other `$codemode.*` warn
- `codemode.search`/`codemode.describe` → Cloudflare shims; `codemode.run`/`step` and deep `codemode.*` paths warn; `codemode.<tool>` and named providers (`state.writeJson`) → `tools.<identifier>` when the catalog confirms them, and an unresolved named provider warns only when the detected dialect is `cloudflare` (otherwise silent unless the trailing segment is a live catalog tool, which gets the `provider-not-a-tool:<path>` hint), so `performance.now()`/`foo.bar()` never warn; a chain root that is itself an absent global (`crypto.read()`) skips **both** provider messages, so the single `unsupported:crypto` warning stands while a catalog-confirmed rewrite still applies
- `external_<tool>` → `tools.<identifier>` (TanStack), scope-aware so a local/parameter binding is left alone
- `tools["raw-name"]` → `tools.<identifier>` (Vercel/PTC) — only for the vercel/ptc dialect (plain JavaScript brackets are handled by `rewrite-tool-identifiers`, warning-free)
- `Object.keys(tools)` → `ALL_TOOLS.map((t) => t.name)`; the spelling (`__cm_tool` vs `__ptc_tool`) and the `Object.keys(tools.<ns>)` behavior follow the detected dialect (OpenCode filters, PTC warns)
- `for...in tools.<ns>` → opencode warning
- Codex-only helpers (`audio`, `generatedImage`, `notify`, `yield_control`, `setTimeout`, `clearTimeout`) → warnings, guarded by local bindings
- globals the sandbox lacks (the `runtime` group in `UNSUPPORTED_GLOBALS`, 27 non-distinctive rows: timers `setInterval`/`clearInterval`, `Intl`, `structuredClone`, `TextEncoder`/`TextDecoder`, `URL`/`URLSearchParams`, `crypto`, `fetch`, `process`, `require`, `Buffer`, plus `Atomics`, `WebAssembly`, `AbortController`, `Blob`, `Headers`, `Request`, `Response`, `FormData`, `localStorage`, `window`, `document`, `navigator`, and the browser-automation fixtures `page`/`context`) → one warning per identifier, never a rewrite; the check is scope-precise (`isShadowedAt` — a parameter named `fetch` silences only its own scope, not a top-level reference) and catalog-aware: **warn about an absent global only when nothing resolves** — a call callee the catalog resolves (`fetch({q})` with a tool `fetch`) or a member chain whose full path resolves (`crypto.read` with a tool `crypto_read`) rewrites through its own rule and stays warning-free. `runtime` only ever warns, so it never becomes a pass id
- bare `search(...)` where `search` is a live catalog tool and is not shadowed → `tools.search(...)` (the `bare` group)
- `searchTools("")` / `searchTools("  ")` / `` searchTools(``) `` — an empty query has no BM25 terms, so Pi's `searchTools` resolves to `[]` and the model's "list every tool" intent is silently lost → `ALL_TOOLS` (same `{ name, description }[]` shape; the awaited `await searchTools("")` form collapses to the bare `ALL_TOOLS`). A literal `{ limit: N }` becomes `ALL_TOOLS.slice(0, N)`; anything the rewrite cannot reproduce is left alone — a `namespace` option (its entries carry only name/description), a `.then`/`.catch`/`.finally` chain (an array has none), a non-blank query, and a script-bound `searchTools` (or `ALL_TOOLS`). Pass id `pi-search-empty(N)` (the `pi` group)

The detected `dialect` is still passed in, but only to pick the TypeScript pass,
to disambiguate the two constructs OpenCode and PTC share (`Object.keys(tools)`
and unresolved bracket names), to let OpenCode's `search(...)` builtin outrank a
Pi tool named `search`, to pick the unresolved-provider warning policy,
and for the interop contract. `compile.ts`
reports `translate-statements` plus a `<dialect>-dialect(N)` pass id per group
that fired, so one compile can list several dialect passes.

Apply order and ownership: a single candidate list is collected, then the
outermost non-overlapping replacements win (an inner `tools.a.b` inside
`tools.a.b.c` is dropped), and replacements are spliced back to front. Every
rule is idempotent by shape, so `compile(compile(x)) === compile(x)`.

These rules are **shorthands for pi's own runtime resolution, not
requirements** on current pi: since 1.9.0 the sandbox resolves
`tools.mcp.docs.search` → `tools.mcp__docs__search`, raw names
(`tools["web-search"]`) and a member that differs from exactly one member only
in case and punctuation (`tools.Bash` for `tools.bash`) — the prelude's
`guard`/`namespaceOf` in pi-codemode `runtime/prelude-source.ts`, whose
`comparable` rule is the same lowercase-and-strip-punctuation the catalog's
`normalizeToolKey` uses. Keep the rewrites (they cover older pi and the
dialects that need an actual translation), but do not add a warning for a path
pi can resolve itself: an unresolved `tools.a.b.c` already flattens to the same
`a__b__c` spelling pi's namespace lookup would build, so both sides agree.

## OpenCode dialect (`@opencode-ai/codemode`, https://github.com/anomalyco/opencode/tree/dev/packages/codemode)
The `tools.<ns>.<tool>` → `tools.<identifier>` mapping needs Pi's live catalog,
so `compileCodemodeSource(input, { tools: pi.getAllTools().map((t) => t.name) })`
must be given it. Resolution order: exact separators (`.`, `__`, `_`, `/`, `-`),
each also tried with the MCP `mcp__` prefix, then a fuzzy `normalizeToolKey`
match (with and without `mcp_`), then a deterministic flatten with a warning —
unless the first segment alone is a live tool: `tools.read.length` is a property
access on the tool handle and is left alone (no rewrite, no warning).
`search({ query, namespace, limit, offset })` — OpenCode's global, synchronous
discovery builtin — becomes an awaited inline `searchTools(...)` shim echoing
OpenCode's `{ items, remaining, next }` shape. The input shape has to be exactly
`SearchInput` (one object literal with keys among the four fields), and the
rewrite runs when the snippet is detected as OpenCode or no Pi tool is named
`search`; a real `search` tool keeps the bare-call rewrite. The older
`tools.$codemode.search(...)` spelling is translated to the same shim — no
published `@opencode-ai/codemode` exposes it (1.18.4 and the current nightlies
all use the global `search`), so it is kept only for older transcripts — and
other `$codemode.*` members warn. `Object.keys(tools)` becomes
`ALL_TOOLS.map((t) => t.name)`; `Object.keys(tools.<ns>)` is rewritten to that
list filtered by the namespace's identifier prefix (both the plain and `mcp__`
spellings); `for...in tools.<ns>` is **not** rewritten — it warns and is left as
is. Keep the compiler pure: catalog names come in as data, not from pi inside
the module.

## Cloudflare dialect (`@cloudflare/codemode`, https://github.com/cloudflare/agents/tree/main/packages/codemode)
`@cloudflare/codemode` (in `cloudflare/agents`, packages/codemode) writes the
whole program as a bare `async () => { … }` wrapper, addresses tools through the
`codemode` platform namespace and named provider namespaces (`state.*`,
`github.*`), and uses `codemode.search`/`describe`. `unwrap-iife` removes the
wrapper before `compileCloudflareDialect` runs. `codemode.search` and
`codemode.describe` become inline `searchTools`/`describeTool` shims echoing
Cloudflare's shapes; `codemode.run`/`codemode.step` have no Pi equivalent and
warn. Named providers are only rewritten when the live catalog confirms them, so
JS globals and locally bound objects are never touched; an unresolved provider
path emits the `could not resolve Cloudflare provider …` diagnostic only when
the detected dialect is `cloudflare` — any other dialect stays silent unless
the trailing segment is a live catalog tool, which gets a
`` `foo.read` … call `tools.read(…)` `` hint. Cloudflare's
`sanitizeToolName` (digit-leading prefix, reserved-word suffix) differs from Pi's
`toCodemodeIdentifier`, so the catalog is also keyed by the Cloudflare spelling.
Two known limitations: detection is catalog-free, so a statement-form program
that uses only named providers (no `codemode.*` call, no async-arrow wrapper)
reports `dialect: unknown` — and, not being `cloudflare`, it gets no provider
diagnostic unless the trailing segment is a live catalog tool (the
`provider-not-a-tool:<path>` hint) — though the provider rewrite still runs,
because `translate.ts` applies the Cloudflare rule to every statement when the
catalog is present; and `unwrap-iife` only
unwraps a lone **expression** statement, so `export default async () => {}` is
left in place (it is not an `async-arrow-wrapper` signal either).

## TanStack AI code mode dialect (`@tanstack/ai-code-mode`, https://github.com/TanStack/ai/tree/main/packages/ai-code-mode)
`@tanstack/ai-code-mode` takes `{ typescriptCode }` (accepted as an `arguments.ts`
alias) and runs each tool as a global `external_<tool>` async function in a TS
sandbox. `compileTanstackDialect` rewrites `external_<tool>(...)` →
`tools.<identifier>` against the live catalog (the same `resolveToolPath` used by
OpenCode). The source is TypeScript, so `stripTypeScriptSyntax` (`typescript.ts`,
via sucrase) runs first — before `unwrap-iife`, so a wrapped TS program still
unwraps. `external_*` identifiers the script itself declares are left untouched.

## Vercel AI SDK code mode dialect (`@ai-sdk/code-mode`, https://github.com/vercel/ai/tree/main/packages/code-mode)
`@ai-sdk/code-mode` (vercel/ai, packages/code-mode) sends the program in a
`{ js: string }` envelope — Pi uses `{ code }`, and `js` is already accepted as
an argument alias — and runs it as the body of an async function, so top-level
`await`/`return` work. Tools are called as `tools.<name>(input)`; raw tool names
that are not valid JS identifiers keep bracket access
(`tools["web-search"]({ q })`), whereas Pi uses `tools.<identifier>` with every
invalid character replaced by `_` (`tools.web_search({ q })`). The source is
TypeScript (interfaces, type annotations, `satisfies`) while Pi's QuickJS
sandbox is plain JavaScript, so `vercel-typescript` strips the types via sucrase
before `unwrap-iife`, and `compileVercelDialect(code, { tools })` rewrites
`tools["raw-name"]` → `tools.<identifier>` against the live catalog — unresolved
names warn and are flattened deterministically (the same `resolveToolPath`
fallback as OpenCode). Known behavior: a plain-JavaScript Vercel program parses,
so the `vercel:tools.<name>` TypeScript signal never fires and `vercel-dialect`
does not run — its exotic bracket access is still resolved against the catalog
by the shared `rewrite-tool-identifiers` pass, but without the unresolved-name
warning; and a toolless TypeScript program with zero signals now detects as
`unknown` and is rescued by the generic `strip-typescript` pass instead of
reaching the sandbox unparseable. There are no `searchTools` / `ALL_TOOLS` /
`codemode.*` helpers in this dialect; tool discovery is embedded in the tool
description.
Detection signal: `vercel:tools.<name>` — TypeScript source (acorn cannot parse
it) that references `tools` and carries no OpenCode/TanStack/Cloudflare signal;
TanStack (`external_`) and OpenCode (legacy `$codemode` / nested
`tools.<ns>.<tool>`) take priority.

## DeepSeek Harness PTC dialect (`@deepseek-ai/dsh-ptc-runtime-node`, https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/ptc-runtime/ptc-runtime-node)
DeepSeek's PTC mode tool is `run_code({ description, code })`; Pi's codemode
tool takes `{ code }`, and `arguments.ts` reads only `code` (or an alias field),
so the extra `description` field is ignored rather than specially handled.
`code` is the body of an async TypeScript function
(erasable TypeScript only), so top-level `await`/`return` work. Host functions
are exposed as a global `tools` object; the seam restricts binding globals to
portable identifiers (`[A-Za-z_][A-Za-z0-9_]*`, so no `$` and no dashed names),
so the model writes `await tools.name(args)`, and `compilePtcDialect(code, { tools })`
rewrites it to Pi's `tools.<identifier>` against the live catalog (the same
`resolveToolPath` fallback as OpenCode/Vercel). Quoted access
`tools["my-tool"](args)` is still rewritten as a defensive fallback, though a
current runtime cannot declare such a binding. `Object.keys(tools)` lists tool
names and becomes `ALL_TOOLS.map((t) => t.name)`. The source is TypeScript, so
`ptc-typescript` strips the types via sucrase before `unwrap-iife`. A failed
tool call rejects with `ToolCallError` (a PTC-only global with `.toolName`) —
Pi has no equivalent (a failed call rejects with a plain `Error`), so it warns;
`await import(...)` reaches Node APIs Pi's QuickJS sandbox does not have, so that
warns too. Those two are PTC-specific; everything else the sandbox lacks —
`fetch`, `process`, `require`, `Buffer`, `setInterval`, `Intl`,
`structuredClone`, … — warns through the shared `runtime` rows of
`UNSUPPORTED_GLOBALS` instead (all `runtime` rows are non-distinctive, so
detection is unaffected). `console.log(...)` and `return` are PTC's output
channels and are Pi-compatible.

Detection signal: `ptc:ToolCallError`, `ptc:import()`, and
`ptc:Object.keys(tools)` — the last only when acorn cannot parse the
TypeScript. OpenCode's structural signals (legacy `$codemode`, nested
`tools.<ns>.<tool>`), TanStack, and Cloudflare take priority; PTC's own signals
outrank the generic `Object.keys(tools)` shape that OpenCode also uses. Vercel
remains the generic TypeScript fallback, so a PTC program with none of these
signals is still compiled correctly as `vercel`.

## OpenAI Codex code mode dialect (`codex-rs/code-mode-runtime`)
OpenAI Codex's `exec` tool runs raw JavaScript in a fresh V8 isolate and exposes
its tools on a global `tools` object. Its name rule,
`normalize_code_mode_identifier`, is byte-for-byte Pi's `toCodemodeIdentifier`,
and its `text`/`image`/`store`/`load`/`exit`/`ALL_TOOLS` helpers match Pi's, so
already-written tool calls need **no rewriting**:

| Codex | Pi |
|---|---|
| `exec({ code })` | `codemode({ code })` |
| `await tools.mcp__ologs__get_profile(…)` | unchanged (same identifier rule) |
| `// @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}` | `// @options: {"max_output_tokens": 1000}`; `yield_time_ms` is dropped with a warning (`options.ts`) |
| `audio` / `generatedImage` / `notify` / `yield_control` / `setTimeout` / `clearTimeout` | no Pi equivalent — `translate.ts` warns and leaves the call in place |

Codex's `max_output_tokens` maps to Pi's field; `yield_time_ms` is Codex's early
yield, not Pi's `timeout_ms`, so mapping it would be wrong. `generatedImage`'s
warning points at Pi's `image(block)`.

Detection signal: `codex:@exec` (from the `hadExecLine` context flag, like
Pi's `hadOptionsLine`) and `codex:<helper>` for `yield_control`, `notify`,
`generatedImage`, and `audio`. Codex is checked after OpenCode/TanStack/
Cloudflare/PTC/Vercel but before Pi's own helper signals, because a Codex script
also mentions `ALL_TOOLS`/`models`. A Codex script with none of these signals is
indistinguishable from Pi and is compiled as Pi (which is correct).

## Known limitations
- A script whose only OpenCode construct is `search(...)` still reports
  `dialect: "unknown"` (detection is catalog-free and a bare `search(...)`
  object call is not distinctive), and a Pi tool literally named `search` wins
  over the discovery rewrite when the snippet carries no other OpenCode signal —
  call `translateCodemode(code, { dialect: "opencode" })` (or `only: "opencode"`)
  or rename the tool to force discovery.
- Statement-form Cloudflare programs that use only named providers (no
  `codemode.*`, no async-arrow wrapper) still detect as `unknown`, so the
  interop `dialect` is inaccurate — and, because the detected dialect is not
  `cloudflare`, such a program gets **no** provider diagnostic at all unless
  the trailing segment happens to be a live catalog tool (the
  `provider-not-a-tool:<path>` hint). The provider rewrites still run anyway:
  `translate.ts` applies the Cloudflare rule to every statement, catalog
  permitting.
- A tool-handle property access (`tools.read.length`) is preserved only when
  the live catalog confirms the first segment, and detection is catalog-free —
  so the contract still reports `dialect: "opencode"` for such a source.
  The guard never validates the rest of the chain: an unresolved
  `tools.<tool>.<property>` (`tools.read.zzz`, first segment a live tool,
  trailing property not) is left exactly as written — no rewrite, no warning —
  and then fails at runtime inside pi's helpful tools proxy.
- Non-erasable TypeScript: sucrase compiles `enum`/`namespace` into running
  JavaScript, where DeepSeek's erasable-only PTC reference would reject the
  program.
- A script-failure excerpt describes the **compiled** script: after a fence strip,
  a relocated `@options:` line or a dialect translation, the line numbers belong
  to the code pi ran (the header says so). It is redundant once pi ships its own
  excerpt — the guard skips a result that already contains one.
- The multiline-string repair only takes the literal acorn pointed at, and only
  when the whole script parses afterwards: a genuinely ambiguous nested heredoc
  (shell single quotes ending the literal early, or a doubly-escaped `\\"`) is
  returned unchanged, and the model gets the parse-error excerpt instead.
- Identifier collisions: `web-search` / `web_search` both map to
  `tools.web_search`. Resolution is deterministic (the written raw name wins
  via the exact map; ambiguous fuzzy keys are dropped) and emits no warning.
- Dynamic bracket access (`tools[expr]`, a non-literal property) is never
  rewritten, silently — every pass only matches string-literal properties.
- `ALL_TOOLS` entries are `{ name, description }` objects; model code that
  treats them as strings (e.g. `ALL_TOOLS.filter(n => /x/.test(n))`) is not
  normalized (observed in real sessions).

## External References
| Need | File |
|------|------|
| Domain glossary | `CONTEXT.md` |
| Interop contract | `contract.ts` |
| Pi extension docs | `<pi package>/docs/extensions.md` |
| Pi codemode docs | `<pi package>/docs/codemode.md` |
| Pi packages docs | `<pi package>/docs/packages.md` |

## Commit Attribution
AI commits MUST include:
```
Co-Authored-By: MiMo <mimo@xiaomi.com>
```
