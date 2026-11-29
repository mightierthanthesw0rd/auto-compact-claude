# Deviations

One entry per ruling where the sources disagree, or where this build departs from them. The order of the sources is in the design's "Which source wins": what build 2.1.332 does for anything about the host, then the recovered code, then the reference's prose, then the reference's case table (section 1.18). The reference is never edited.

Each entry gives what the sources said, what was chosen, why, and who ruled. The first ten are the rulings in the approved design (item 16), made before the build started.

## 1. Code fences: three backticks; `~~~` not recognised (known limit)

- **Sources said**: The reference is unsure whether a fence is three or four backticks. Ref A.6 and the recovered parsers toggle a fence on a line starting with three backticks. Neither recognises `~~~`.
- **Chosen**: A fence is three backticks, in both parsers (`markers.ts` and `inject-format.mjs`). A `~~~` fence is not recognised. That is a known limit.
- **Why**: Four would let a marker inside an ordinary three-backtick code block compact a live session, the worst failure (ref L29). Adding `~~~` would be new parser behaviour that neither source has.
- **Ruled by**: the author, in the approved design.

## 2. Root layout, no wrapper folder

- **Sources said**: The reference places the plugin one folder down, inside a marketplace wrapper (ref section 2.1, L416; A.11 names a source of `./auto-compact`).
- **Chosen**: The plugin sits at the repository root, with no wrapper folder.
- **Why**: There is one plugin in the repository. A plugin at the root, in a folder whose name differs from the plugin's, validates on 2.1.332 (`docs/host-facts.md`, static rows).
- **Ruled by**: the author, in the approved design.

## 3. Managed security plugin assumed absent, not checked for

- **Sources said**: On the original machine, an organization's managed security plugin skipped SessionStart hooks inside a plugin's module. That is why the original used a separate command hook (ref L628).
- **Chosen**: The plugin is assumed absent on this machine and the plugin does not check for it (host row 21). The command hook is kept as recovered.
- **Why**: This machine has no managed settings. If the plugin were present, the host's debug log would show a `bypassed by` line for each hook it skipped. Neither debug file from the first load has one (`docs/host-facts.md`, row 21).
- **Ruled by**: the author, in the approved design.

## 4. Bad handoff path during the countdown backs off with a toast

- **Sources said**: The case table (ref section 1.18) gives "COUNTDOWN | other | nothing", which covers a bad-path `HANDOFF-READY` during the countdown. The recovered reducer, and ref L582, send any bad path outside a forced ask to `settle(BACKOFF)` with the path toast.
- **Chosen**: Back off with the toast, as the code does.
- **Why**: The recovered code ranks above the case table, which is known to be incomplete.
- **Ruled by**: the author, in the approved design.

## 5. The memory-notice prefix mark is `▸`

- **Sources said**: Ref section 1.11 gives the prefix `[auto-compact ▸ memory]`. An UNSURE note there (ref L256) says the mark is hard to read in the photograph.
- **Chosen**: `▸`, as transcribed.
- **Why**: It is the best reading of the photograph, and the mark carries no behaviour.
- **Ruled by**: the author, in the approved design.

## 6. Extended hold: messages typed in the wait before the compact call are held

- **Sources said**: The original held a plain message only while the ask turn was running (decision 35, ref section 1.10). A message typed between the handoff reply and the compact call went through.
- **Chosen**: The hold also covers a plain message typed in that wait: compact steps `verifying` and `scheduled`, including the wait after a handoff run by hand is accepted. `compactNow` dispatches a new `compact.called` event just before the call, which moves `scheduled` to the new step `calling`, where nothing more is held. The changes in `reducer.ts` and `register.ts` are marked `extended hold (docs/deviations.md)`.
- **Why**: By the logic of the code, a message typed in that wait starts a normal turn that the handoff knows nothing about (design Goal 2; not observed on 2.1.332). If the host refuses the call because a turn is running, nothing is held until that turn ends, so every failure of the extension falls back to what the original did. It depends on host row 26: whether the host honours a drop when no turn is running.
- **Ruled by**: the author.

## 7. The SessionStart hook output shape follows A.7

- **Sources said**: Ref A.7 prints `{ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }`. The platform table's prose (ref L462) leaves the `hookSpecificOutput` wrapper out.
- **Chosen**: The A.7 shape, with the wrapper.
- **Why**: A.7 is the recovered code, which ranks above the prose. The 2.1.332 types read `hookSpecificOutput.additionalContext`.
- **Ruled by**: the author, in the approved design.

## 8. `PLUGIN_VERSION` added to `constants.ts`

- **Sources said**: Ref A.4's `constants.ts` has no version constant.
- **Chosen**: One line is added, `export const PLUGIN_VERSION = '0.1.0'`, the same value as in `plugin.json`. `tests/check-skill.mjs` fails if the two differ.
- **Why**: The debug log's load line carries the version, so a log can be matched to the code that wrote it.
- **Ruled by**: the author, in the approved design.

## 9. The rejected-compaction debug line (recovered `register.ts` L79) is replaced

- **Sources said**: Recovered `register.ts` L79 writes `auto-compact: compaction rejected: <message>` to the debug log when the compact call throws.
- **Chosen**: That line is replaced by the compact result line that `compactNow` writes after the call returns or throws.
- **Why**: The result line covers every outcome, so a rejection is logged once, not twice.
- **Ruled by**: the author, in the approved design.

## 10. The marketplace file is adapted from A.11

- **Sources said**: Ref A.11 names the marketplace `claude-mods` and the plugin's source `./auto-compact`, inside a wrapper folder.
- **Chosen**: Marketplace name `auto-compact-claude`, one plugin `auto-compact` with source `./`, at the repository root.
- **Why**: It follows from the root layout (entry 2). This form passes validation on 2.1.332. If the install in build step 7 refuses it, the file is removed and the repository is named in `CLAUDE_CODE_PLUGIN_DIRS` instead.
- **Ruled by**: the author, in the approved design.

## 11. Index reads made safe for `noUncheckedIndexedAccess`

- **Sources said**: Ref A.6 (`markers.ts` L30, L37) reads the regex groups `ready[1]`, `ready[2]`, `memory[1]` and `memory[2]` directly. Recovered `reducer.ts` L455 (`isPluginMessage`) passes `trimmedLines(text)[0]` straight to the regex test. The tsconfig that 2.1.332 generates sets `noUncheckedIndexedAccess`, so `tsc` and `validate --strict` report all five reads as `string | undefined` (host-facts finding F1).
- **Chosen**: Each read gets `?? ''`.
- **Why**: Behaviour does not change. A regex that matched has every one of these groups set, because `(.+)` and `(\d+)` cannot match empty. `split` always returns at least one item. An empty or missing first line fails `/^The .+ plugin sent a message:$/` either way: `test('')` is false, as `test(undefined)` was. The copy of the marker rule in `inject-format.mjs` is plain JavaScript, is not type-checked, and is unchanged.
- **Ruled by**: controller, under the author's 2026-11-29 rule.

## 12. The band hook narrows the result of `h`

- **Sources said**: Recovered `register.ts` (the `ui.render` `AbovePrompt` hook) returns `h(Box, { flexDirection: 'column' }, ...rows)` directly. On 2.1.332 the host's global `h` is typed to return `RenderNode | null | undefined`, where `RenderNode` is `RenderElement | string`, and a `ui.render` hook must return `RenderElement` (host-facts finding F2).
- **Chosen**: The tree is kept in `band`. The hook returns `band` when it is a non-null object, which narrows it to `RenderElement` with no cast. Otherwise it returns `next(e)`, which draws the host's own band.
- **Why**: This is the smallest change that gives the host the type it asks for. If `h` ever returns nothing or a bare string, the plugin draws nothing of its own instead of handing the host an invalid tree.
- **Ruled by**: controller, under the author's 2026-11-29 rule.

## 13. The plugin does nothing in a non-interactive session

- **Sources said**: Ref L406 says the plugin does not load in `claude -p`, and the design assumes it. On 2.1.332 it does load under `-p`, and its hooks run (`docs/host-facts.md` row 2).
- **Chosen**: `register.ts` adds a `session.start` hook that stores `e.isInteractive`. When that is false, every other hook in the module returns `next(e)` at once: `turn.complete`, `turn.start`, `prompt.submit`, `session.end`, both `command.run` hooks and `ui.render`. So there are no reducer events, state writes, banner, ask or compaction. Until a `session.start` is seen the plugin is active, and `register` resets it to active on each load. No option was added.
- **Why**: The intended outcome is the original's: no auto-compaction in `-p` or SDK sessions, where no one sees the banner and `$.prompt.read()` returns `''`. By the host types, `session.start` fires before the first prompt, and the first one is awaited. It fires again on each fresh load of the module, so a reload sets the flag again. `isInteractive` is "false for a `-p` run or the SDK". The SessionStart command hook (`inject-hook.mjs`) is outside the module and is not gated. It only acts if the transcript holds a `HANDOFF-READY` line, which the gated plugin never asks for.
- **Ruled by**: controller, under the author's 2026-11-29 rule.

## 14. The compaction instruction says the session reads the handoff from disk

- **Sources said**: Ref L860 and L1282 say the handoff snapshot and the session rules are re-injected after compaction. The current text in `hooks/lib/ask.ts` L34 repeats that.
- **Chosen**: The instruction says the session is given the paths of both files and reads them from disk, and keeps the instruction to keep the summary short.
- **Why**: The plugin adds one line per file that names the file and its write time, not its content (`hooks/lib/inject-format.mjs` L28-29; observed in the first run, host row 16). The text is changed to match what the session receives.
- **Ruled by**: the author, 2026-11-29 (skill audit entry 1a).

## 15. The ask puts each marker's explanation on the line before it

- **Sources said**: Ref A.5 and B.1 give the ask text with each marker and its explanation on one line, after " - ". The current text in `hooks/lib/ask.ts` L17-26 repeats that form.
- **Chosen**: Each explanation goes on the line before its marker, so each template line stands alone and is exactly the line to send. In forced mode the NOT-NOW lines are replaced by the existing single line, as before.
- **Why**: A model that copied the explanation into its reply would send a `HANDOFF-READY` line that does not end in `lines)`, and the parser would ignore it (`hooks/lib/markers.ts` L7). Only the form of the text changes; the markers and their meaning stay.
- **Ruled by**: the author, 2026-11-29 (skill audit entry 15).

## 16. Two choices in the debug calls that item 10 leaves open

- **Sources said**: Design item 10 (step 3) lists the debug calls but does not say how the file-check line gets `age`, or whether the load line is written in a non-interactive session (entry 13 came later).
- **Chosen**: In `verifyHandoff` the clock read moved into a local, `nowMs`, shared by `age` (from `mtimeMs`) and the `handoff.check` dispatch. The load line is written in every session, interactive or not; the gated hooks write no lines when the session is not interactive.
- **Why**: `age` needs a current time. One shared read keeps the original order (stat, clock, dispatch) and the same number of host calls. A load line in a `-p` run shows that the plugin loaded and passed everything through.
- **Ruled by**: controller, under the author's 2026-11-29 rule.

## 17. Default thresholds and countdown

- **Sources said**: Ref 1.5 and the design set the defaults to `softThreshold` 150000, `hardThreshold` 300000, `countdownSeconds` 5.
- **Chosen**: 200000, 350000 and 20, in `hooks/lib/reducer.ts` (`DEFAULTS`), `.claude-plugin/plugin.json` and the README. `retryTurns` 3 and `retryMinutes` 5 are unchanged.
- **Why**: The window on this build is about 980k tokens (`docs/host-facts.md` row 23), and a session after compaction already sits at about 45–52k (row 9), so 150k left little working room. A 20-second countdown gives time to see the banner and type to cancel.
- **Ruled by**: the author, 2026-11-29 (STOP F decisions).
