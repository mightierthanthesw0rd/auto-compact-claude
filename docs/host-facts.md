# Host facts

What build 2.1.332 does for each fact the plugin depends on (design item 16). Each row gives the fact, what was seen, the outcome (stop, adapt, record or not exercised), and when it was observed.

Stamp: `claude --version` printed `2.1.332 (Claude Code)`.

Sources for this first pass:

- The host's type definitions in `.claude-plugin/types/` (written by the host at the one `--plugin-dir` load; route: host-generated types in `.claude-plugin/types/`, so the fallback types file was not used). Line numbers below are in `.claude-plugin/types/claude-code/index.d.ts`.
- The author's host debug files from that load: `/private/tmp/ac-types/load.log` (interactive, nothing typed, then exit) and `/private/tmp/ac-types/p.log` (`claude -p ... "say ok"`, which printed `ok`).
- `tsc -p .`, `claude plugin validate . --strict`, `claude plugin test .` and `node tests/check-skill.mjs`, run on 2026-11-29.

"Pending — first run" means the row is recorded in the first live run (STOP B). "Pending — step 5" means the full end-to-end run. A row can be partly filled from the types now and still be pending for its live part.

## Static rows

| Fact | Seen on 2.1.332 | Outcome | When observed |
|---|---|---|---|
| `claude --version` | `2.1.332 (Claude Code)` | record | static check, 2026-11-29 |
| `plugin validate --strict` exists | Yes. Options `--json`, `--profile directory`, `--strict` ("treat warnings as errors"). Type errors in hook modules are reported as warnings, so `--strict` fails on them. | record | static check |
| `plugin test` exists; how tests are found | Yes: `claude plugin test [dir]` runs every `*.test.ts` and `*.test.tsx` under the folder, each file in a child of the `claude` binary, in an environment like the hooks' own. A test imports its kit from `claude-code/testing`. With no test files it prints `no *.test.ts or *.test.tsx under <dir>` and exits 1. | record | static check |
| What the test kit exports | See `## Test kit` below. | record | static check (types) |
| The host writes the type definitions | Yes. load.log L140: `type root of auto-compact at .../.claude-plugin/types: entries claude-code, claude-code-tools, claude-code-mcp; wrote .../claude-code/index.d.ts, .../claude-code-tools/index.d.ts, .../claude-code-mcp/index.d.ts, .../tsconfig.json, .../.gitignore`. The generated `tsconfig.json` sets `strict` and `noUncheckedIndexedAccess`. | record | the `--plugin-dir` load |
| The reference's platform table (ref L447-463) against the types | Compared row by row in `## Platform table against the types` below. Two type errors follow from it; see `## Type-check findings`. | see each row | static check |
| The manifest and `hooks.json` validate | Yes. `validate --strict` reports no finding on `.claude-plugin/plugin.json` or `hooks/hooks.json`; it lists the module, the SessionStart `compact` command hook, the skill `auto-compact:handoff` and the commands `auto-compact:now`, `auto-compact:pause`. It notes "gating hook without .catch" for `prompt.submit` and both `command.run` hooks, as information, not a warning. At the first check the overall result failed only on the six type errors (F1, F2). After the fixes it passes (`✔ Validation passed`, exit 0). | record | static check |
| A plugin at the repository root, in a folder whose name differs from the plugin's, validates | Yes, apart from the type errors: the folder is `auto-compact-claude`, the plugin is `auto-compact`, and load.log L24 shows `--plugin-dir ... is one plugin: .claude-plugin at its top marks it`. The plugin-directory checks (README and LICENSE missing, no icon, `.DS_Store` files) "do not change the result"; the `.DS_Store` files are git-ignored. | record | static check |

## Live rows

| # | Fact | Seen on 2.1.332 | Outcome | When observed |
|---|---|---|---|---|
| 1 | The module loads; `register(on, options)` shape; option numbers arrive as numbers under `auto-compact@inline` (first run) | Loads. load.log L116 and p.log L63: `hooks module auto-compact@inline loaded (worker, environment 1, tier user); events: turn.complete,turn.start,prompt.submit,session.end,command.run,ui.render`; L135: `plugin.register: auto-compact (user, auto-compact@inline), judged by core alone: admitted`. No load error for the plugin in either file. Shape from the types (L12948): `Register = (on: On, options: PluginOptions) => unknown`, with `PluginOptions` values `string \| number \| boolean \| readonly string[]`. Options: load.log L106 `no pluginConfigs["auto-compact" or "auto-compact@inline"].options in user, --settings or managed settings (project settings are not read); every option is its default`, so numbers set in settings were not exercised. | load and shape: record. Option numbers: pending — first run | `--plugin-dir` load; options at first run |
| 2 | Where the plugin does not load (`-p`, untrusted folder, `dontAsk`) | `-p`: **it does load**, unlike ref L406. p.log L63 shows the module loaded, L78 `admitted`, and its hooks ran: L257 `prompt.submit`, L258 `turn.start`, L285 `turn.complete`, L293 `session.end`. Untrusted folder: load.log L69 `hooks modules not loaded until workspace trust is accepted: ... auto-compact ...`; it loaded only after trust was accepted (L85 `post-trust`, L116). `dontAsk`: not tried. Types: `session.start` "fires once per process for each loaded plugin, before the first prompt, then once per fresh load"; the first is awaited. Its input `isInteractive` is "true under the REPL, false for a `-p` run or the SDK". p.log L196: `session.start: raised (surface none, not interactive)`, before the first `prompt.submit` (L257). | `-p`: **adapt** (a host change from ref L406). `register.ts` reads `isInteractive` on `session.start`, and when it is false every other hook passes straight through (`docs/deviations.md` entry 13). Untrusted folder: record. `dontAsk`: not exercised | `--plugin-dir` load and `-p` run |
| 3 | The command and skill names: `/auto-compact:now`, `/auto-compact:pause`, `auto-compact:handoff` | `validate` lists `commands: auto-compact:now`, `commands: auto-compact:pause`, `skills: auto-compact:handoff`; load.log L256 `Loaded 2 commands`, L284 `Loaded 1 skills` from plugin auto-compact. Live use not yet seen. | pending — step 5 | static check; live at step 5 |
| 4 | Turn end: the reason values; the reply text with its lines intact; what it is when a turn has no text; no agent id for the main agent (first run) | Types (L19623, L19682): `reason` is `'answer' \| 'aborted' \| 'refusal' \| 'error'`, as the reference says; `answer: string` (never absent in the type); `agentId?: string`; also `turnId`, `durationMs`, `isAborted`, and a `refusal` object when the reason is `refusal`. p.log L285 shows the hook ran once. Lines intact and the no-text case not yet seen. | pending — first run | types now; live at first run |
| 5 | Turn start: its text and turn id; the host's prefix on a message the plugin sent (first run) | Types (L19733): `{ text, turnId, agentId? }`, no origin field, as the reference says. The prefix, from the `PromptOrigin` docs: the model reads a plugin's prompt as "The <name> plugin sent a message: ..." unless it was sent `asUser`. What `turn.start` text carries not yet seen. | pending — first run | types now; live at first run |
| 6 | The prompt-submit hook: the origin kind, the turn id during a turn, the drop return, and whether the plugin's own message re-enters the hook | Types (L12673, L12751): input has `text`, `command?`, `isMeta?`, `attachments?`, `turnId?`, `wait`, `origin`; origin kind `composer` for typed text; result `{ drop: string }` drops it. A plugin's own `$.prompt.submit` runs through "the hooks that hear it (the plugin's others do)" with origin `{ kind: 'plugin', name, asUser? }`, so the plugin's own message does re-enter its `prompt.submit` hook; `register.ts` lets it pass because its kind is not `composer`. | pending — step 5 | types now; live at step 5 |
| 7 | Sending a message from the plugin: when the call resolves; what a drop looks like; refusal inside a command (first run) | Types: `$.prompt.submit(input: PromptSubmitArgs) => Promise<PromptSubmitResult>`, "a turn of its own, once the session is idle"; a drop resolves `{ drop: string }`. The types do not say whether it resolves at turn start or turn end, and do not mention a refusal inside `command.run`. | when it resolves, the drop: pending — first run. Refusal inside a command: not exercised | types now; live at first run |
| 8 | Reading the prompt box after a drop, and emptying it by filling it with empty text | Types: `$.prompt.read()` never rejects and resolves `{ text, cursor }` (`text` is `''` in a `-p` run or with no box). `$.prompt.fill({ text, mode? })` resolves `{ isFilled, refusal? }`, `isFilled: false` under a dialog or headless. | pending — step 5 | types now; live at step 5 |
| 9 | The token count: present after a response; its shape when absent after compaction (first run) | Types (L16495, L15413): `$.session.usage()` resolves `{ startedAt, context, rateLimits, cost? }`; `context` is `{ tokens?: number, window: number, percent?, breakdown? }`, so `tokens` may be absent, as the reference says. | pending — first run | types now; live at first run |
| 10 | The compact call: accepted from a 1-second timer after a turn end; rejected during a turn; the skip result; both token counts; the pointer line survives in the summary (first run) | Types: `$.session.compact({ instructions? })` is "the same call `/compact` makes, between turns ... Resolves `{ skip }` when a hook vetoed it; rejects while a turn runs". Success is `{ messages, tokensBefore?, tokensAfter?, usage? }`: both token counts are now optional, where the reference says success carries them. `register.ts` passes them on unchanged and type-checks. | accepted from the timer, token counts, pointer line: pending — first run. Rejected during a turn, the skip result: not exercised | types now; live at first run |
| 11 | The file check on a scratchpad path outside the project: kind, size, age; rejects on a missing file (first run) | Types (L7041): `$.fs.stat(path, options?)` resolves `{ kind: 'file' \| 'dir' \| 'other', size, mtimeMs, isLink }`; the docs' example treats a missing file as a rejection whose message ends `failed: ENOENT`. | pending — first run | types now; live at first run |
| 12 | Timers: now, after, cancel; 0 ms timers; what the callback gets; old timers after a reload | Types: `$.clock.now()` resolves a number; `$.clock.after: (ms, fn: () => void) => { cancel() }`, so the callback gets nothing. On a hot reload "`after` and `sleep` end once the old copy's in-flight hooks settle, so a loop built on `after` runs on until the old copy unloads". | now, after, cancel, 0 ms: pending — step 5. After a reload: not exercised | types now; live at step 5 |
| 13 | Toasts and log lines: where the default and debug outputs land; how the debug output is switched on | Types: `$.ui.log(text, { to? })` with `to` `'transcript'` (the default) or `'debug'` (the debug log alone); a `-p` or SDK host receives it as `ui_log`. `$.ui.toast(text, { timeoutMs? })`, default 4000 ms, no colour option. How the debug log is switched on: the debug file is written with `--debug-file`, as the author's two runs show. | pending — step 5 | types now; live at step 5 |
| 14 | Commands: the filter on a namespaced command; a text reply suppresses the stub; the args field | Types (L2349): `command.run` input `{ command, args: string, origin, presentation }`. `validate` shows the two hooks as `command.run{command=?}`: it cannot read the constant statically. | pending — step 5 | types now; live at step 5 |
| 15 | Session end reasons `clear` and `resume` | Types: `reason` is `ExitReason` = `'clear' \| 'resume' \| 'logout' \| 'prompt_input_exit' \| 'other'` (L6814). load.log L476 and p.log L293 show the hook ran at exit. | not exercised | types now |
| 16 | The SessionStart command hook with matcher `compact`: fires after a plugin-triggered compaction; its input fields; the output shape; the plugin root variable expands; `node` is on PATH (first run) | `validate` lists `hooks: SessionStart compact command "node \"${CLAUDE_PLUGIN_ROOT}/hooks/inject-hook.mjs\""`. Types: classic SessionStart input has `source` (`startup`, `resume`, `clear`, `compact`, `fork`), `session_id`, `transcript_path`, `cwd`, `agent_id?`; output is read from `hookSpecificOutput.additionalContext`, the A.7 shape. | pending — first run | types now; live at first run |
| 17 | The transcript still holds the pre-compaction assistant rows in the shape the hook scans | — | pending — step 5 | — |
| 18 | Whether the host re-attaches recently written files after compaction | — | pending — step 5 | — |
| 19 | The system prompt names a scratchpad folder; the model can write there without a prompt; which permission prompts the skill's steps raise | Types: the session info carries `scratchpadDir?` ("absent where the session has none"). | pending — step 5 | types now; live at step 5 |
| 20 | What "memory" is on this build and whether it is reloaded after compaction | — | pending — step 5 | — |
| 21 | The managed security plugin | Assumed absent; not checked for (see `docs/deviations.md`). Neither debug file has a `bypassed by` line; both show `cc-plugin-sec-default@builtin not seated: no managed settings and not a Team or Enterprise organization (pro)` (load.log L105, p.log L57). | record | `--plugin-dir` load and `-p` run |
| 22 | The memory band: atoms, the above-prompt render hook, colour names | Types: `atom`, `read`, `update` are exported from `claude-code`; `on('ui.render', { component: 'AbovePrompt' })` registers (load.log L259 `ui.render settled ... key=above-prompt`); `h` is a host global (L21820). The render hook's return type no longer fitted; fixed in register.ts (finding F2, deviation 12). Colour names not yet seen. | not exercised, unless the handoff reports a memory write | types and load |
| 23 | The context window, from the token counts in the log, and the host's own auto-compact point | `$.session.usage().context.window` gives the window directly (types). p.log L254: `autocompact: tokens=[REDACTED] level=ok effectiveWindow=980000`. | the window: pending — step 5. The host's own auto-compact point: not exercised | `-p` run; live at step 5 |
| 24 | The `session.start` event fires at start and after a reload, and its `surface` field says terminal or desktop | At start, yes: load.log L215 `session.start: raised (surface terminal, interactive)`; under `-p`, p.log L196 `session.start: raised (surface none, not interactive)`. Types: `SessionStartInput` is `{ cwd, surface: RenderSurface \| null, isInteractive }`. | at start: record. After a reload: not exercised. Desktop: pending | `--plugin-dir` load |
| 25 | At install, in step 7: whether a folder marketplace is read in place or copied, and which settings key the options are read from | For `--plugin-dir` the key is `pluginConfigs["auto-compact" or "auto-compact@inline"].options` in user, `--settings` or managed settings; project settings are not read (load.log L106). The install route is not yet seen. | pending — step 7 | `--plugin-dir` load; install at step 7 |
| 26 | Whether the drop return holds a message typed when no turn is running, and whether the prompt box is emptied then (the extended hold depends on it) | — | pending — the extra run with the 10-second delay; not exercised if that run is skipped | — |

## Rows whose outcome is always record

| Fact | Seen on 2.1.332 | Outcome | When observed |
|---|---|---|---|
| `scratchpad_dir` in the hook input | Not in the classic SessionStart input type (`BaseHookInput` has `session_id`, `transcript_path`, `cwd`, `prompt_id?`, `permission_mode?`, `agent_id?`). | record (live: pending — first run) | types now |
| An origin field on turn events | None on `turn.start` or `turn.complete` in the types. | record | types now |
| The host's 10-second time limit on a command hook | The types state 10-second limits for module hooks (for example `plugin.register`, a hook's budget); the command hook's own `timeout` is 30 in `hooks.json`. | record (live: pending — first run) | types now |

## Extended-hold rows

The extended hold rests on two host facts. Row 26 above is the one that decides it. The other is row 6's drop return, which the types state as `{ drop: string }`; whether the host honours it when no turn is running is row 26.

## Platform table against the types

Each row of ref L447-463 compared with the types.

| API (ref) | Matches? | Difference |
|---|---|---|
| `turn.complete` | Yes | Adds `turnId`, `durationMs`, `isAborted`, and a `refusal` object on reason `refusal`. |
| `turn.start` | Yes | — |
| `prompt.submit` hook | Yes | Origin is a closed set of kinds; a plugin's own submit has kind `plugin` and does reach the plugin's own `prompt.submit` hook (the reference marked this "unverified"). |
| `$.prompt.submit({ text, asUser? })` | Partly | The types do not state when it resolves or the refusal inside `command.run`; those stay live checks (row 7). |
| `$.prompt.read()`, `$.prompt.fill()` | Yes | `fill` resolves `{ isFilled, refusal? }`. |
| `$.session.usage()` | Yes | `context` also carries `window` and `percent?`. |
| `$.session.compact({ instructions })` | Partly | `tokensBefore` and `tokensAfter` are optional on success. `register.ts` type-checks with that. |
| `$.fs.stat(path)` | Yes | Adds `isLink`. |
| `$.clock.now()`, `$.clock.after(ms, fn)` | Yes | — |
| `$.ui.toast`, `$.ui.log` | Yes | `log` default output is `transcript`. |
| `atom`, `read`, `update`; `ui.render` `AbovePrompt` | Fixed (F2) | `h` is a declared host global, but returns `RenderNode \| null \| undefined`, while a `ui.render` hook must return `RenderElement`. Type error F2. |
| `command.run` with `{ command }` | Yes | — |
| `session.end` | Yes | — |
| SessionStart command hook, matcher `compact` | Yes | Output read from `hookSpecificOutput.additionalContext` (A.7 shape). |
| Hook time limit | Not checked from the types | — |

## Type-check findings

At the first check, `tsc -p .` and `validate --strict` reported the same six errors. After the fixes, both are clean. Classes as in task 3 step 3: (a) config, (b) transcription, (c) host change.

| # | Where | Error | Class | Outcome |
|---|---|---|---|---|
| F1 | `hooks/lib/markers.ts` L30 (×2), L37 (×2); `hooks/lib/reducer.ts` L455 | TS2322 / TS2345: `string \| undefined` not assignable to `string`. These are regex groups (`ready[1]`, `ready[2]`, `memory[1]`, `memory[2]`) and `trimmedLines(text)[0]`. They follow from `noUncheckedIndexedAccess: true` in the host-generated `tsconfig.json`. | (c). Not (b): `markers.ts` matches ref A.6 and `reducer.ts` L455 matches its photograph text. Not (a): turning the option off in the root `tsconfig.json` clears `tsc`, but `validate` ignores the root `tsconfig.json` and still reports all five, so the override was reverted. | First recorded as stop, because the fix touches `reducer.ts`. Under the author's 2026-11-29 rule it is now **adapt**: `?? ''` on each read, with no behaviour change (`docs/deviations.md` entry 11). |
| F2 | `hooks/register.ts` L345 (the `ui.render` `AbovePrompt` hook) | TS2345: the hook returns `Promise<RenderNode \| null \| undefined>`, but `ui.render` needs `RenderElement \| Promise<RenderElement>`, because the host's global `h` (L21820) returns `RenderNode \| null \| undefined`. The line matches its photograph text. | (c) | **adapt**: the tree is narrowed to `RenderElement`, with `next(e)` as the fallback (`docs/deviations.md` entry 12). |

There is no `Cannot find name 'h'` error under `tsc -p .`: the host types declare `h` and `Fragment` as globals, and their docs say a module never declares or imports `h`.

## Test kit

`claude-code/testing` (types L22042-23247) exports:

- `test(name, body)` or `test(name, options, body)`. The body is `($, on) => unknown`: `$` is the engine as the plugin sees it, and `on` registers the test's own hooks beneath every plugin. Options: `plugins` (inline plugins loaded beside the one under test), `timeoutMs` (default 5000), `options` (the plugin's `userConfig` values, given to `register(on, options)` as a load would, with defaults filled in).
- `describe(name, body)`, `expect` (matchers, asymmetric matchers, async matchers, `toThrow`), `tier(tier)`.
- `mock`: `mock.clock(on, { now? })`, `mock.store(on, entries?)`, `mock.env(on, variables)`, `mock.session(on)` (records `session.append` rows).
- The stand-in `$` adds `$.ui.mount`, `$.ui.press`, `$.ui.input`, `$.ui.select` and `$.classic.<Event>(...)`, for example `$.classic.SessionStart({ source: 'clear' })`.
- Types: `Engine`, `MockClock`, `MockSession`, `Mounted`, `Plugin`, `TestOptions` and the matcher types.

Beneath the test's own hooks "the bottom hook throws, naming its event". Host calls the plugin makes, such as `$.session.compact`, `$.session.usage`, `$.prompt.submit` or `$.fs.stat`, must be answered by a hook the test registers with `on`. The kit itself answers only `$.state`, `ui.render`, `$.ui.invalidate` and `session.append`.

- **Can the stand-in `$` keep `session.compact` pending?** Yes, by the types: the test's `on('session.compact', ...)` hook answers the call and can return a promise that the test settles later. Caveat: the kit's docs say a clock wait held past a hook's ten-second budget of real time is let go; they do not say whether that applies to a pending hook answer. The test's own limit (5 seconds by default) is shorter anyway. This is not yet tried in a running test.
- **Can it move timers forward?** Yes: `mock.clock(on)` answers `$.clock` from a clock in memory that moves only when the test moves it. `advance(ms)` resolves each `after`, `sleep` and `every` wait due on the way, in order; `set(ms)` moves to a time; `settle()` (the same as `advance(0)`) runs 0 ms timers and lets the event loop settle; `now()` reads the time.
