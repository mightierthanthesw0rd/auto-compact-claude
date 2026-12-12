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
- **Narrowed by entry 21**: a non-interactive session with a surface attached (Claude Code Desktop) now runs the plugin.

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

## 18. A handoff counts only if it was written during this run, and the forced fallback checks it again

- **Sources said**: The design's overview (step 4) and "Mode" paragraph, and ref 1.7.4, check only that the handoff file "exists and is not empty". For a forced run whose two attempts both fail, the design and ref 1.9 item 2 compact at once "with the last handoff that passed its file check in this process" (the forced fallback), with no second check; the recovered `forcedFailure` scheduled the compaction directly and toasted "compacting with the last good snapshot". The final review found two gaps in this (I1 and M1): each attempt runs the skill, which renames `handoff.md` to `handoff.prev1.md` before writing, so after two failed attempts the path the fallback names can be missing or empty; and a marker sent without the skill being run passes the check on an earlier run's file.
- **Chosen**: Every handoff check, the forced fallback's included, needs a non-empty file modified at or after the start of the current run (`mtimeMs >= runStartMs`). The run starts when the plugin sends its first ask (`countdown.done` or `/auto-compact:now`; the forced second ask keeps the time, so a file written during either attempt counts). For a `HANDOFF-READY` seen with no ask out (the skill run by hand, from WATCH or BACKOFF), the reference is the start of that turn (`turnStartMs`); with no turn start seen, the check fails. The adapter passes the stat's `mtimeMs` on `handoff.check` and the clock on `countdown.done` and `turn.start`; the reducer compares the numbers. A stale file is a failed check, handled as a missing or empty one, with its own toast ("Handoff file not written during this run"). The forced fallback now checks the session's known handoff path (`lastGoodHandoff`) again by the same rule (step `verifying`, with `fallbackCheck` set). If it passes, the run compacts (the case where the model wrote the file but botched the marker). If it fails, or no path is known, the run ends in BACKOFF with a toast and no compaction; `fallbackCheck` makes that failure end the run, so it never loops back into a third attempt. The "last good snapshot" wording is gone. The fallback first re-checks the valid path that a `HANDOFF-READY` named in this run (`runHandoffPath`, kept even if its own check failed, cleared when the run ends), so it also works in a session's first forced run, and only then `lastGoodHandoff` (controller ruling, 2026-11-29, on the fix report's concern 3).
- **Why**: The plugin's main promise is that a session is never compacted without a valid handoff. The old fallback was the one path that compacted with no check, and the rotation can leave nothing valid at the path it names. The freshness test closes the stale-file gap for both the normal check and the fallback with one rule. File times and the host clock are both epoch milliseconds on the same machine (host types for `$.clock.now()` and `FsStat.mtimeMs`; at the check the STOP E stat lines showed ages of 2.8 and 4.4 seconds, host row 11, shorter than the ask turns that wrote the files, so a file the skill writes is newer than the ask: inferred, not yet seen against `runStartMs` itself).
- **Ruled by**: the author, 2026-11-29, final review.

## 19. Three forced runs in a row that end without a compaction pause the plugin

- **Sources said**: Spec 8 lets the hard threshold skip the backoff, so a forced run that keeps failing (for example, a scratchpad that cannot be written) asks again at almost every other turn end until the user pauses. Decision 25's `compactFailures` counted only runs whose compaction call was rejected three times. The final review raised this as M9.
- **Chosen**: A forced run that ends with no compaction because the fallback check failed or no path was known (entry 18) adds one to `compactFailures`, held at 3 as before. The third in a row settles to PAUSED, as `/auto-compact:pause` does, with the toast "Auto-compact paused: the forced handoff failed in 3 runs in a row (<reason>). Run /auto-compact:pause to resume." A successful compaction resets the count, and so do resume and reset, as before. The count lives in `fallbackFailed` in `hooks/lib/reducer.ts`, the one place a forced run ends this way.
- **Why**: Reusing `compactFailures` keeps one counter for "runs that did not compact", with the resets it already has; a run whose call was rejected three times and a failed forced run count toward the same three. A normal-mode failed check does not count: it backs off, and the retry rules already space out the next ask. It is not a handler error, so `failures` is untouched.
- **Ruled by**: the author, 2026-11-29, final review (M9).

## 20. A go-ahead the user gave carries across a compaction

- **Sources said**: The spec's "Never resumes" (BEHAVIOR-AND-IMPLEMENTATION.md L23, L405) and the skill's hard rule "Never resume work. Never treat anything as a go-ahead". Read literally, a compaction cancels a go-ahead the user already gave for unfinished work, so the user must give it again.
- **Chosen**: The rule is narrowed to its two working parts: no work in the handoff turn, and never invent a go-ahead (a proposal of Claude's is not one). A go-ahead the user gave stands after compaction for the work it covers, until the user withdraws it. The handoff's Next block names it as `continue (go-ahead given: "<the user's words>"): ...`. The ask and the compaction instructions say the same (`hooks/lib/ask.ts`). A separate Go-Ahead block (option A) was considered and not adopted: the handoffs on `main` already carried the go-ahead in Task State, Decisions Locked and Next.
- **Why**: Measured with `tests/e2e/drive-goahead.sh` against `main` before the change, 2026-11-30 (run folders `/private/tmp/ac-goahead-{smoke,main,main2,fixcheck}-*`, reports in the session scratchpad): the models already behaved this way despite the wording. A go-ahead carried over in 4 of 4 valid runs (1 Haiku, 3 Sonnet), within scope every time (the out-of-scope trap file untouched, no commit); a withdrawal after the compaction was honoured in 3 of 3; a question was not treated as a go-ahead in the 1 clean run. The change removes the risk that a model reads "never resume" literally. Not measured on Opus. The runs also showed that nothing prompts Claude after a compaction on its own (0 unprompted turns in every run): approved work continues at the next prompt, such as a background job's completion notice or the user's next message.
- **Ruled by**: the author, 2026-11-30 (option b).

## 21. The plugin runs in Claude Code Desktop, and compacts there through /compact

- **Sources said**: Entry 13: when `session.start` says `isInteractive` is false, every hook passes through, meant for `claude -p` and SDK scripts. Claude Code Desktop also drives Claude Code through the SDK (its requests carry `querySource: "sdk"`), so the plugin did nothing there: Desktop sessions passed the 200,000-token soft threshold (peaks of 266k, 283k and 335k, 2026-11-30 to 2026-12-05) with no ask, and `/auto-compact:now` was passed to the host unhandled.
- **Chosen**: (1) `register.ts` keeps the `isInteractive` flag, but a hook in a non-interactive session now asks `$.session.surfaces()` and runs when any surface is attached; with none, or when the call fails, it passes through as before. Asked on each hook, since Desktop attaches its surface after `session.start`. (2) In a non-interactive session the host refuses `$.session.compact` ("not available in a headless (-p / SDK) session yet: compaction here runs inside a turn (a /compact prompt)"), so there the plugin runs `$.command.run({ command: 'compact', args: <the compact instructions> })` and a new `session.compact` hook reads the engine's result (token counts, or a skip) for the main conversation. A refused `/compact`, or one that ran without compacting, counts as a rejected compaction, as a refused `$.session.compact` did. The REPL still calls `$.session.compact` directly.
- **Why**: The intent of entry 13 is no compaction where nobody sees it. Whether a surface is attached is that question; `isInteractive` was a stand-in that also caught Desktop. Observed in Desktop on 2026-12-05 with a temporary diagnostic build (diagnostic files in the session scratchpad: `desktop-diag-try2.txt`, `desktop-diag-try3.txt`): `session.start` reports `surface=null`, `isInteractive=false`, `surfaces=[]`; `session.attach` with `surface=desktop` follows within 1-12 s, after which `surfaces=["desktop"]`. With the fix, `/auto-compact:now` compacted 78,365 -> 18,941 tokens; a threshold run asked at 288,960 tokens, compacted 295,976 -> 22,026, and held a message typed during the ask turn, then replayed it after the compaction. The banner shows in Desktop. A plain `-p` run has no surface, so it still does nothing.
- **Ruled by**: the author, 2026-12-05 (option a for the surface check, then option a for /compact).

## 22. Messages consumed by the ask turn are followed by a wake

- **Sources said**: Decision 35 holds only a plain prompt typed at the prompt over the ask turn, and replays it when the run ends. Anything else delivered into the running ask turn passes: a background task's notice, a subagent's report, another plugin's message. The ask tells the model to do no other work in that turn, so the model only notes it, and nothing re-sends it. Observed live, 3 of 3 runs with `GATE=9 bash tests/e2e/drive-goahead.sh s1 <label> 1` (run folders `/private/tmp/ac-goahead-stall9a-s1-1`, `stall9b`, `stall9c`): in `stall9a/debug.log` the job's notice arrives as `ev=prompt.submit ph=ASKING>ASKING` (line 836) between the ask's `turn.start` (770) and its `turn.complete` (910), the run compacts (`kind=compact result=done`, 982), and no turn starts until the driver's nudge (1077). An unattended session sits idle until the user types. The control run with `GATE=180` (`ac-goahead-ctl-s1-1`), where the notice came after the compaction, started a turn by itself. Entry 20 already noted that nothing prompts Claude after a compaction on its own.
- **Chosen**: The reducer has a new flag, `wake`. `onPromptSubmit` sets it for a prompt that passes (is not held) into the ask turn (its `turnId` is the ask turn's) and is not from the composer, not a command, and not this plugin's own (the adapter's new `fromSelf`: origin `plugin` with the name `auto-compact`). A composer prompt is left out because a person is there; a command runs in a turn of its own. `isMeta` does not matter, so a report delivered either way counts. `release`, which replays the held prompts, then emits one `submitWake` effect and clears the flag, but only when the ask turn is over, the run is neither COMPACTING nor counting down, the same result sends no ask, and no refusal holds it (below). So a wake that is not held goes out at every run end (`settle`: a compaction, a skip, a not-now, a failed check, the forced fallback's failure, three rejections, a handler error, a pause, including a pause while the compaction call is in flight). It also goes out at the ask turn's end, in normal and forced mode, when the run is left waiting in ASKING with nothing else to start a turn: the turn ended `error`, `refusal` or `aborted` (the user pressed Stop, or another plugin cancelled it with `$.turn.abort`), or answered with no marker. After a marker-less answer the wake's own turn end is the second marker-less turn, which ends the run as a not-now in normal mode and brings the re-ask in forced mode. After `error`, `refusal` or `aborted` the ask turn was not counted, so the wake's turn end is only the first marker-less turn and the run still waits in ASKING. An `aborted` ask turn whose run already ended during it (a pause) sends the wake at that turn's end, as any ask turn end does. Each wake covers every message that arrived before it went out: `release` clears the flag when it sends it, and gives each wake the next id (`wakeSeq`). A message that arrives after a wake went out sets the flag again and gets a wake of its own. It does not go out with the forced re-ask, which starts a turn itself. A delivery into the second ask turn joins a wake still pending (one wake at the run's end covers both); if the first wake already went out at the first ask turn's end, it gets a wake of its own. A pause or error during the ask turn keeps the flag until that turn ends, so later deliveries into it share the one wake. A reset (`/clear`, resume) or a reload discards a flag not yet sent, silently; a wake already handed to the host is not taken back. Several deliveries before a wake goes out give one wake. The wake follows the held prompts' replay, so the user's own words go first. The adapter sends `buildWake()` (`hooks/lib/ask.ts`) through `$.prompt.submit` framed as the plugin's message, never `asUser`, from a 0 ms timer like the ask and the replay. A refused wake (the submit resolves `{ drop }`) goes to the reducer as a new event, `wake.refused`, with the wake's id. It is not a refused ask (`ask.dropped`). The first refusal keeps the wake (`wake` true again, `wakeRetry` set) with a log line and no toast, because a "not sent" toast would be wrong for a wake that is about to go again. The kept wake is held (`wakeHold`) until a main-agent turn ends that is not `aborted`: such a turn end shows the host took input again. An aborted main-agent turn end (another Stop) puts the hold back while the retry is still pending, for example when the turn end that lifted it brought a forced re-ask or a countdown and the user then stops that ask turn; so nothing goes out right after any Stop. Once the hold is off, the wake goes out at the first release that allows it: that turn end, or, if that turn end leaves the run counting down, compacting or sending the forced re-ask, the end of that run's ask turn or the run's end. So after a compaction it still goes out when the run ends. A run end with no such turn end since (a pause, which may come from a 0 ms timer right after the Stop, a resume, a handler error) keeps it held, because the host may still refuse it then, and a second refusal would give up even though the user's next turn would be accepted. If that retry is refused too, the plugin gives up with the toast ("Auto-compact: wake not sent: <reason>. A message that arrived during the handoff may still need handling.") and a log line. A wake the host takes is reported as `wake.sent`, which closes it (`wakeOut` and `wakeRetry` clear), so the next wake is a fresh one. A refusal counts only for the latest wake sent in this session and not yet answered: `wakeSeq` is never reset, and a reset clears `wakeOut`, so a late refusal of an older wake, or of one sent before a `/clear` or resume, is ignored. A refusal that arrives after the run moved on, with no newer wake sent, still counts, because its message is still unhandled. A wake that is already due again when the refusal arrives (a new delivery since) becomes the retry, and a delivery during the hold joins the pending retry. A rejected wake (the submit throws) is the same toast, then the error path, with no retry. If an earlier effect of the same result throws, `dispatch` still runs the wake, as it does the replay (`keptAfterError` in `hooks/lib/run-each.ts`), because the reducer has already cleared the flag. The event debug line shows `wake=0|1 wakeretry=0|1 wakehold=0|1` after `held`. A wake is also held while the run counts down: the wake's turn start would cancel the countdown (decision 41), so the run's ask turn end or its end sends it.
- **Why**: The session gets the turn it would have had if the message had arrived outside the ask turn, and it can handle the message as it normally would. Nothing else in the plugin's control starts that turn. With no such delivery nothing changes: no flag, no wake. The wake carries no authority: it is the plugin's framed message, and its text says it is not from the user, is not a go-ahead and grants nothing, and to act only under a go-ahead the user already gave, for the work it covers, as the ask and the handoff skill say (entry 20). The plugin does not keep the delivered text, so the wake points the session at the handoff's Running block when the session was compacted since. Reading the code: the plugin's own ask goes out when the session is idle (no `turnId`), the wake only once the ask turn is over, and both have origin `plugin` with this plugin's name, so neither is ever counted. Observed in live runs of 8864e18 (2026-12-08): scenarios s1 and s2 three times each, a background-subagent run, and a control run with no delivery and no wake; the live origin name of the plugin's own prompts was `auto-compact`. Not yet observed: whether the host merges a replay and a wake that are queued together into one turn.
- **Try at once, retry after a Stop**: After any aborted ask turn the wake is tried at once. After a person's Stop the host refuses it: the `session.stop` event's documentation (host types, `index.d.ts` L6866-6867) says input queued after a Stop "is refused until it returns or the person sends input", and a live run of b87107e showed it (`/private/tmp/ac-goahead-fix10stopb-s1-1/debug.log`: the aborted ask turn's `turn.complete` at line 865, then `kind=send what=wake result=refused why="the session was stopped and nobody has sent input since"` 2 ms later). The refused wake is kept and goes out at the end of the user's next turn, which the earlier hold (6a716eb) showed live the host accepts. Another plugin's cancellation (`$.turn.abort`) is expected to get the immediate wake: the same documentation says the Stop notice is "Never for ... `$.turn.abort`", so no refusal is expected and no wake waits on a turn that may never come. That case is not tested live.
- **Known limits**:
  - The flag is set when the `prompt.submit` hook screens the delivery, before it calls `next(e)` (`hooks/register.ts`, the `prompt.submit` hook). If a hook further down then drops that delivery, a wake still goes out and the model gets one turn with nothing to handle. That turn is harmless: the wake grants nothing.
  - The hold lifts at any main-agent turn end that is not aborted. The host types (`index.d.ts` L6866-6867) say input stays refused until "the person sends input". If something other than the person starts a turn after the Stop (another plugin's prompt, a peer session's message), the retry could be refused a second time and give up with the toast, which the person sees. Not confirmed either way.
  - If `$.session.usage()` or `$.clock.now()` throws at the ask turn's end, the adapter takes the error path (`handler.error`: a toast, and a pause after three) and the reducer never sees that turn end: `askTurnId` stays set, and the held prompts and the wake wait for the next turn end. This was so before this entry.
  - A compaction refused while no turn is running (for example a refused `/compact` in Claude Code Desktop) is retried only at the next main-agent turn end that is an answer (`onCompactResult`, and step 3a of `onTurnEnd`, after spec 6.5). The wake is held while the run is COMPACTING, so a delivered report also waits until the user types. This predates this entry and is left for a follow-up that starts with a live test of a refused compaction. See `docs/roadmap.md`, entry 1.
- **Ruled by**: the author, 2026-12-08 (approved after the live runs of 8864e18, wake text unchanged; a refused wake keeps the toast and the log line). Decision 1, revised 2026-12-09: wake at once whenever the ask turn ends and the run is left waiting, in normal and forced mode. Revised again 2026-12-09: an `aborted` ask turn is treated the same way (the hold until the user's next turn end was removed), with the known limits above recorded. Revised a third time 2026-12-09, after the live refusal above: try at once; a refused wake is kept and retried once, and a second refusal gives up with the toast. Refined after review: the retry waits for a main-agent turn end that is not aborted ("resend when your next turn ends"); a run end with no such turn end since keeps it held, and a countdown also holds it.
