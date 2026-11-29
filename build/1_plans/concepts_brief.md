# Auto-compact plugin rebuild

* **Author:** Alden Penn
* **Date:** 2026-11-28

## Overview

The auto-compact plugin watches a Claude Code session's context size. At a threshold it asks the model to run a handoff skill, checks that the handoff file was written, compacts the session, and adds pointer lines to the handoff after compaction. The target user is the author, in daily CLI use on build 2.1.332.

This project rebuilds the plugin as its own repository from a written reference, because the original repository is not available. The reference is `build/0_xfer_photos/BEHAVIOR-AND-IMPLEMENTATION.md` (1,369 lines, transcribed from photographs) plus `build/0_xfer_photos/handoff-SKILL.md`. After the review round, the two main source files, `reducer.ts` and `register.ts`, were also recovered from photographs into `build/0_xfer_photos/ts files/` (see "Status after round one").

The design stays as the reference describes it: a pure reducer, a thin adapter, and the post-compaction SessionStart pointer hook. Four changes are allowed:

1. A probe that re-checks the host facts (reference section 2.2) on 2.1.332 before anything is built.
2. Test-first for the pure parts, plus a committed end-to-end script.
3. A debug log so the Claude Desktop failure (handoff written twice, session never compacted) can be diagnosed later.
4. An audit of the handoff skill for instructions that cause important content to be left out.

The value is a plugin that works on the current build, with tests and a host re-check that the original never committed, and a handoff that loses less.

Seven review lenses read both source files in full. None ran anything, so every statement about host behavior below comes from the reference and is unverified on 2.1.332. Citations are "ref L<n>" for reference lines and "skill L<n>" for skill-file lines.

## Status after round one

Added by the main session on 2026-11-28, after the review round. The Analysis section below is the reviewers' record and was written before any of this; where the two disagree, this section is current.

### The two main source files were recovered

- `build/0_xfer_photos/ts files/reducer.ts` (632 lines) and `register.ts` (353 lines) were transcribed from 22 photographs of the original. The gutter line numbers run from line 1 to the end of each file with no gap.
- `reducer.ts` carries three `// UNSURE:` comment lines. Each marks a code comment cut off at the edge of a photo. None affects behavior. They are why the file is three lines longer than the original's 629.
- Checks done: Node's syntax check passes on both; braces and template strings balance; two of the 22 photos (94 lines) were compared against the files by the main session and match word for word; both files were read in full against the reference and no disagreement was found.
- Checks not done: no type check (the host's type definitions are not generated yet); the other 20 photos were not re-compared.
- Still missing: the roughly 241 tests, the spec, the plan, README and INSTALL.html. The author decided the tests are not worth photographing.

### Status of the six blockers

| Blocker | Status | Why |
|---|---|---|
| B1 Nothing to check "unchanged" against | Mostly resolved | The recovered code is the authority for the reducer and the adapter. Tests are written from the reference's Part 1 and run against that code, so a failure means a reference error or a transcription error. |
| B2 Undefined reducer cases | Resolved by reading the code | See "What the recovered code settles". |
| B3 Missing host signatures | Partly resolved | `register.ts` shows the names in use: types `EngineInterface`, `Register` and `Timer` from `claude-code`; `register: Register = (on, options)`; `$.ui.resolve(e)` returning `Box` and `Text`; `e.args` on `command.run`; `$.ui.log(text, { to: 'debug' })`. The type definitions must still be generated on 2.1.332. |
| B4 End-to-end mechanism | Resolved by decision | Fixtures plus a manual run (see decisions). |
| B5 Where the debug sink lands | Open | A probe item. It matters more now: the author reports that Desktop shows no banner and no toasts, so the log is the only evidence there. |
| B6 Probe failure rule | Proposed | Stop, adapt or record per fact (see decisions; pending author review). |

### What the recovered code settles

- A bad-path HANDOFF-READY during COUNTDOWN settles to BACKOFF with the path toast, and cancels the timer. The case table's "nothing" (ref L364) was loose.
- The ask tag matches by "starts with" on any of the first three lines, and the ask's turn id is recorded in any phase.
- Third compaction rejection in a run: the message defaults to `no reason given`. If that makes three failed runs, the "compaction failed in 3 runs in a row" pause wins and `failures` also increments; otherwise it is a handler error.
- A handler error while PAUSED increments `failures` and stays PAUSED.
- `settle` leaves `guard` and `dropNoticed` alone (the guard is set only on a successful compaction) and releases held prompts.
- A HANDOFF-READY with a bad path still resets `failures`, because the reset happens on parsing.
- The memory prefix glyph is `▸`.

Three reviewer concerns are confirmed as real behavior of the original. They stay, and are recorded as known limits:
- A paused plugin keeps `lastGoodHandoff` across `/clear`, so a later forced fallback could compact using the previous session's snapshot.
- A background task's turn start clears the memory band, which is meant to last until the user's next message.
- A turn end whose `answer` is undefined throws in the parser and counts as a handler error; three pause the plugin (M13).

One new probe item: `register.ts` calls `h(...)` to build the banner and never imports it, so the host must supply it as a global. The editor in the photos showed one problem in each file.

### Desktop evidence

The author supplied one photo of the Desktop failure, taken on another machine and account, and answered follow-up questions.

- Observed: normal mode, 305,371 tokens, thresholds 275,000 and 400,000. The ask was delivered. The reply was a single line, `HANDOFF-READY: <valid scratchpad path>/auto-compact/handoff.md (45 lines)`. No banner. The author typed `/compact` by hand. The author reports that Desktop never shows the countdown banner or any toast.
- Ruled out: H1 (two failed forced attempts) and the numbered-list part of H2 (M16). Timers work, because the ask is sent from one, which makes the timer half of H7 unlikely.
- Remaining: the plugin never sees the reply text (H2, H6); the `stat` check cannot see the file (H3); the compact call fails or does nothing (H4, H5, H7). One caveat: a path written as a Markdown link would fail the path check, and a photo cannot show that.

### Handoff skill trial

The main session ran the skill by hand on its own session (about 250,000 tokens) on 2026-11-28, following the text literally, and a subagent with no context then answered 25 prepared questions from the resulting files.

- Result: 20 answered in full, 5 in part, none missing.
- `handoff.md` came to 54 lines and 4,107 characters. It was the main source for 12 of the 25 answers. The rest came from two overflow files (`decisions.md`, `research.md`) and from memory.
- What the limits pushed out of `handoff.md`: the reasons for every decision, what the recovered code settled, the Desktop evidence, the audit leads, and everything tried or rejected.
- That content survived only because the writer added a pointer line to the overflow files, which the skill does not require (M18), and because the reader was told to follow pointers.
- The line target bound first: 54 lines used about half of the 8,000-character cap (M17).
- No block fit three things: options tried or rejected, the user's working preferences, and the files the session created. The first two were put in overflow and in `session-rules.md` by stretching their stated purpose; the third was not captured.
- The user's rule about skill edits went to memory and, as the skill instructs, stayed out of the handoff (M23). It came back only because the reader opened the memory files.
- The header's "mode normal" confused the cold reader.
- One error: the first snapshot listed three of the main session's own proposals (debug log, probe, source precedence) under Decisions Locked, and the cold reader reported them as decisions. The second snapshot moved them to Open Questions. The skill's rule for this (skill L54) did not prevent it.
- A second snapshot was written after this brief was updated. Rotation and the Retired block worked as described; the Retired block is where the error above was corrected.
- Limits of this trial: one sample; the writer had just read the audit findings and so compensated; the reader was handed the questions, which a resumed session is not; no real compaction was run.

## Analysis

Written by the synthesizer before the source files were recovered. See "Status after round one" for what has since been resolved.

The reviewers agree the concept is the right size and the four changes are the right four. They also agree it cannot go to a build plan yet. Six points block it, and all six are things the author can settle by ruling or by running the probe.

Counts after deduplication: 6 Blockers, 26 Majors, 16 Nits.

### Blockers

**B1. "Behavior unchanged" has nothing to be checked against.** (design, codebase-details, comprehension, structural, implementation-readiness, inventive-catalyst; zoom-out rated it Major)
- The reference says "the code wins" where it and the code disagree (ref L7). The code is gone. Its author ran neither the tests nor the plugin when writing it (ref L9).
- `reducer.ts` and `register.ts` are not in Appendix A. They exist only as prose (ref 2.4-2.6, L476-609). The roughly 241 tests survive only as counts and topics (ref L680-695).
- Tests and code would both come from the same prose, so a misreading passes its own test.
- Needed: the brief names the reference as the sole authority, sets a precedence order for when its parts disagree, and records every ruling in a separate deviations file while the reference stays frozen. Derive the test tables from Part 1 (1.6, 1.7, 1.9, 1.13, 1.18) and the code from Part 2 (2.4-2.6) in separate passes, so disagreements show up as failing tests.
- The reviewers proposed two different precedence orders (see open question 2).

**B2. The reducer prose leaves cases undefined or contradictory.** (codebase-details as Blocker; comprehension, structural, implementation-readiness, zoom-out, inventive-catalyst as Major)

Table-driven tests cannot be written for these without a ruling:
- A bad-path HANDOFF-READY in COUNTDOWN: the catalogue says "nothing" (ref L364); ref L107 and L582 say it settles to BACKOFF with a toast. The catalogue has no BACKOFF bad-path row.
- Reset while PAUSED (ref L299): "nothing else is reset" conflicts with the same paragraph discarding held prompts, and with `lastGoodHandoff` being cleared by a reset (ref L232). The adapter clears `handoffDir` regardless (ref L551). If `lastGoodHandoff` survives, a later forced fallback can compact on the previous session's snapshot.
- `settle` (ref L602-606) does not say what happens to `guard`, `dropNoticed` or `held`.
- Third compaction rejection (ref L285-287): whether `failures` also increments, which toast wins when both counters reach 3, and what `<message>` is when the rejection carries none (ref L512).
- `handler.error` while already PAUSED (ref L283, L289).
- The match rule for the ask tag: equals, starts with, or contains, on the first three lines (ref L240, L641), and whether recording `askTurnId` depends on phase (ref L386).
- The memory band on a background-task turn start (ref L254 against L387-388).
- The 1.18 catalogue is incomplete: no rows for NOT-NOW in BACKOFF and COUNTDOWN (ref L109), BACKOFF with no token count (ref L193), `handoff.check` by mode, `compact.result` outcomes, or the forced-failure steps. Treat it as a cross-check, not the only source.

**B3. The adapter needs host signatures the reference never gives.** (codebase-details, comprehension, implementation-readiness)
- Missing: the export shape of `register(on, options)` (ref L545); the shape of `options` (ref L547); `atom`, `read`, `update`, and where `h`, `Box` and `Text` come from (ref L459, L553); the `$.ui.toast` and `$.ui.log` signatures (ref L458); what a `$.clock.after` callback receives under the rule that `$` goes only to top-level functions (ref L474, L526); the `command.run` argument field (ref L552); how `isCommand`, `hasAttachments` and `fromComposer` derive from the `prompt.submit` fields (ref L451, L516).
- All of these come from `.claude-plugin/types/`, "generated by the host" (ref L423). The reference does not say what generates it.
- Needed: the probe's first step is to generate the type definitions on 2.1.332 and compare them with every row of ref 2.2 (L447-463).

**B4. The committed end-to-end script has no mechanism.** (design, comprehension, implementation-readiness, inventive-catalyst as Blocker; zoom-out, structural, codebase-details as Major)
- "The driving script is not in the repo" (ref L697). Its procedure was in plan Task 12 and spec 9.3, both unavailable. `make-fixtures.sh` is described but not listed. Sessions A to E are named but only A, D and E are described (ref L238, L647, L649).
- The plugin does not load in `claude -p`, in untrusted folders, or in `dontAsk` mode (ref L406). A headless driver is ruled out unless the probe finds otherwise.
- The e2e settings (ref A.12, L1251) carry no permission rules, so the skill's rotate and write steps (skill L40-44) could stall an unattended run on prompts.
- This is new design work. The author must choose between a scripted terminal driver (pty or tmux) and a script that builds fixtures and checks results around a short human-run session.

**B5. Nobody knows where the debug sink lands.** (implementation-readiness as Blocker; design, comprehension, structural, zoom-out, inventive-catalyst, codebase-details as Major)
- The reference says only that `log` takes `{ to: 'debug' }` (ref L458). It does not say where the output goes, whether a flag switches it on, whether lines enter the transcript, or whether Desktop keeps it.
- If it cannot be read in Desktop, change 3 cannot do its one job. If it needs a flag that is off by default, the next Desktop failure leaves no trace.

**B6. There is no rule for what happens when the probe finds a changed host fact.** (inventive-catalyst as Blocker; zoom-out, structural, design, implementation-readiness as Major)
- "Design unchanged" and "works on 2.1.332" conflict the moment a fact fails. The host moved at least 22 builds since verification (ref L445).
- Suggested rule, from three lenses: each probe row ends in STOP (no production code until the author rules), ADAPT (the change is contained in `register.ts` or the manifest; record it and continue) or RECORD (not load-bearing). A semantic change to `$.session.compact`, `$.prompt.submit`, `turn.complete` or the SessionStart input is a STOP.

### Majors: build and reference

**M1. "A log line per state change" will miss the Desktop failure.** (all seven lenses)
- Several candidate causes change no state: a turn end filtered at step 1 (ref L97), the first marker-less turn end (ref L157), an ignored `handoff.check` or `compact.result` (ref L392-393), an event that never arrives, a timer that never fires.
- Some evidence never reaches the reducer: the stat error text (the `handoff.check` event carries only `path, ok, nowMs`, ref L511, L567) and the submit result.
- Needed: one line per dispatched event, including ignored ones, plus adapter-side lines. Fields are listed under "Debug log content" below.

**M2. Where the log is produced, and what happens if it throws.** (design, comprehension, structural, implementation-readiness, inventive-catalyst, zoom-out, codebase-details)
- As a reducer effect it changes every effect-order assertion (ref L472, L606) and needs a new variant, because the `log` effect has no `to` field (ref L531).
- Recommended: a pure formatter, written test-first, called unconditionally from the adapter's single `dispatch` point (ref L541). The reducer and its tests stay as the reference states them. The plan rule "any `if` on state in the adapter belongs in the reducer" (ref L467) needs a stated exception or an unconditional call.
- A throw in a handler goes to `fail`, counts toward `failures`, and pauses at 3 (ref L283, L289, L543). The log call needs its own try/catch and must never call `fail`, as `clearHeld` does (ref L563).

**M3. The runtime text still describes an injection that was removed.** (all seven lenses; the strongest input to change 4)
- The compact instructions say the handoff and rules "will be re-injected after compaction, so keep the summary short" (ref L860, L1282).
- The skill says `session-rules.md` is "injected first and in full" within a 10,000-character budget (skill L66).
- Since decision 37 the hook adds pointer lines only, never file content (ref L303, L324, L648).
- Result: the summary is kept short because the handoff exists, and the handoff is kept short for a budget that no longer applies. Each assumes the other carries the content.
- It cannot be told whether the original shipped this text or the transcription mixed versions. A ruling is needed: copy verbatim or correct.

**M4. The audit's scope and timing collide with test-first.** (zoom-out, comprehension, design, implementation-readiness, structural, inventive-catalyst)
- The ask tests pin B.1 and B.2 (ref L690), which include "keep the summary short". If the read-through comes later, those tests are written twice.
- The brief does not say whether the audit only reports or changes text in this build.
- If it changes text, name the contract the code depends on and test that `SKILL.md` still contains it: the Step 6 reply grammar and path rule (skill L72-83), the folder name `auto-compact`, and the file names `handoff.md`, `session-rules.md` and `handoff.prev1.md` (ref L1087, L1117). Everything else in the skill can change without touching code.
- Suggested sequence: a verbatim baseline commit, then one commit per audit finding.

**M5. The repository-root layout breaks the documented install route.** (all seven lenses; the layout itself is settled)
- Ref L624-625, L703 and A.11 (L1237-1247) assume a marketplace wrapper with source `./auto-compact`. The daily-use install route and the config key are undefined without it. The installed key was already unverified (ref L722); with `--plugin-dir` it is `auto-compact@inline` (ref L625, L1251).
- The name `auto-compact` is hardcoded in the skill id in the ask (ref L842), the command filter (ref L460), the atom keys (ref L459, L1323) and the host prefix match (ref L240). The repo folder is `auto-compact-claude`. The probe must confirm the namespace comes from the manifest, not the folder.
- With the repo root as plugin root, `build/` (36 photos and the reference), tests, plans and any probe sit inside the plugin. Whether install copies or links is unverified (ref L722).

**M6. The original plugin may still be installed.** (comprehension, implementation-readiness, zoom-out, codebase-details)
- Two plugins named `auto-compact` would share commands, atom keys and the ask tag, and both would react to the same markers.
- If a copy survives in a plugin cache or on another machine, it would also recover `reducer.ts`, `register.ts` and the tests, which removes most of B1 and B2.

**M7. `inject-format.mjs` is missing from the test-first list.** (structural, implementation-readiness, codebase-details, zoom-out, inventive-catalyst)
- It is pure, had 33 tests (ref L691), and duplicates the marker and path rules from `markers.ts`. The two copies drifted once already (ref L220, L643). A.8 carries an UNSURE on that code (ref L1131).
- Needed: one shared table of marker cases run against both `parseMarkers` and `findHandoffPath`, plus the budget-constant equality check.

**M8. The test runner for the pure parts is supplied by the host.** (comprehension, inventive-catalyst, design, zoom-out)
- `claude plugin test`, the `claude-code/testing` kit and `claude plugin validate --strict` (ref L680, L699) are unverified on 2.1.332. The kit's `world` stub is not documented in the reference.
- Choice for the author: keep the host kit (one runner, as the original) or run the pure tests under plain node (decoupled from the host, a second runner).

**M9. Transcription risk in the "verbatim" appendices.** (codebase-details, design, structural, implementation-readiness)
- The appendix was "copied by script" (ref L736), then photographed and transcribed. Errors with no UNSURE flag are possible, and test-first would lock them in. The UNSURE note at ref L930 refers to "line 875" for code that sits at L888, so the transcription is not line-faithful.
- Highest stakes: the three marker regexes (ref L874-876, L1026), which carry invariant 7 (ref L29).
- Cross-checks by reading found the duplicated passages consistent: regexes (L214-216 against L874-876), ask text (A.5 against B.1), compact instructions (A.5 against B.2), constants (A.4 against B.3). The standalone skill file matches A.10, so it is a copy, not an independent check. `inject-format.mjs` and the toast strings have no duplicate to compare against.
- The fence check is UNSURE in both copies (ref L930, L1131): three backticks or four. Every lens that looked ruled three, on ref L208, L879, L1058 and skill L81. Four would let a marker inside an ordinary code block compact a live session. Pin it with test rows for both fence lengths. The 36 photos can confirm; no reviewer opened them.

**M10. The thresholds assume a 1M-context model, and the cost per cycle is unmeasured.** (design and structural as Major; zoom-out, comprehension, implementation-readiness as Nit)
- Defaults of 150,000 and 300,000 (ref L80) only make sense on a 1M window; the host's own compaction sits at about 967k (ref L405). On a smaller window the hard threshold cannot be reached.
- The design lens estimates, without measurement, about 1-3M cache-read tokens per handoff cycle at 150k-300k, doubled on a forced second attempt. Logging `tokensAtAsk` and the before and after counts would measure it.
- No change to defaults is proposed. The brief should name the target model and window, and the probe should record the host's own auto-compact point.

**M11. "Unchanged" reproduces behavior that was never confirmed live.** (zoom-out, implementation-readiness, design, codebase-details; the decision stands)
- Never verified, even on the old builds (ref L719-728, L89, L451): the plugin's own submit not re-entering its own `prompt.submit` hook, numeric-string coercion, timers surviving a reload, `countdownSeconds: 0`, SessionStart for a subagent compaction, the memory band colour.
- Suggested: build in slices so the end-to-end run works after the first one. Core cycle, markers and hook; then backoff and forced mode; then hold and replay; then commands and counters; the memory band last. A probe failure on a peripheral API then delays one slice.

**M12. Build sessions and Desktop sessions are exposed to the plugin.** (design)
- A valid marker is honored from WATCH (ref L163), and verification is only "file exists and is non-empty" (ref L167). A build or end-to-end session with any auto-compact loaded will compact if an answer carries a real handoff path on a column-0 marker line. The reference's rule is "never a working session" (ref L697).
- On Desktop, a failed run sits in BACKOFF and re-asks every 3 turns or 5 minutes (ref L188-196). Each re-ask is a full handoff write. Pause is in memory only (ref L275). This is a settled limit; the brief should say how the plugin is kept away from Desktop until diagnosed.

**M13. Absent values can auto-pause the plugin.** (implementation-readiness, comprehension)
- The adapter passes `e.answer` straight to `parseMarkers`, which calls `answer.split` (ref L548, L886). If a turn ends with no text and `answer` is undefined, that is a handler error.
- The reference says tokens are `undefined` after compaction (ref L36) and reads `usage.context.tokens` (ref L548). If `context` itself is absent, every turn end throws.
- Three handler errors pause the plugin (ref L283, L289). Both need a probe check, a ruling and a test.

**M14. "The managed security plugin" is never defined.** (comprehension, structural, zoom-out, inventive-catalyst, codebase-details)
- It is the whole reason the injection is a command hook (ref L628, L674). The reader cannot tell whether it is present on the target machine or whether it now skips other mod hooks.

### Majors: handoff skill and compact instructions

These are the targets for change 4. M3 above is the first.

**M15. Part two of the audit has no corpus and no rubric.** (comprehension, implementation-readiness, design, structural, inventive-catalyst, zoom-out, codebase-details)
- Handoff files live in a temp scratchpad that a reboot clears (ref L409), and rotation keeps few generations (skill L40).
- The lenses disagree on the fix. Zoom-out and codebase-details say the transcript holds the write call that produced each handoff, so nothing needs archiving if transcripts are kept. The others say copy handoffs and transcripts out at the time; the end-to-end script can do it.
- Needed either way: a sample size, a category checklist, and a definition of "important content left out". Suggested per-item verdicts: in the handoff; in an overflow file with a pointer; in the summary only; lost. Two cheap signals: whether the model read `handoff.md` before its first action after compaction, and whether the user had to repeat anything. Real session content must stay out of the repo.

**M16. The ask and the skill disagree on the reply format.** (comprehension; a candidate for the Desktop symptom)
- Skill L76-77 shows the reply as a numbered list with the markers in inline code. Skill L81 forbids fences and quotes but not inline code or list numbers. A model that mirrors the example fails the column-0 regex (ref L874): the handoff is written and nothing compacts.
- The ask lists each marker with a trailing description on the same line (ref L844). An echoed tail fails the `$` anchor.
- Memory lines: the ask says one line per memory file (ref L852, L1271); the skill says one per memory write (skill L77, L83).
- Step 6 is the contract in M4, so any change here touches the parser's inputs and needs care.

**M17. The size limits push the model to drop content.** (all seven lenses)
- A 40-60 line target and a cap of 80 lines or 8k characters (skill L62) across eleven blocks is about five lines per block. The same target applies at 150k and at 300k tokens.
- Task State is capped at 3-5 sentences (skill L50). "No padding" is undefined (skill L25); rationale and failed attempts can be read as padding. "Never truncate" in the same passage pulls the other way.
- The mod checks only that the file exists and is not empty (ref L167, L655), so nothing detects an underfilled handoff.
- The reasons for the limits lived in spec 4.5, 4.10 and 4.18 (ref L1336), which are lost.

**M18. Overflow files are written and never read.** (all seven lenses)
- Overflow goes to `decisions.md`, `done.md` or `research.md`, which "are never injected" (skill L62). The hook names only two files (ref L1087). Nothing requires `handoff.md` to point at the overflow, and skill L59 discourages pointers.
- Suggested: require one pointer line per overflow file touched.

**M19. Pointers may name things that compaction destroys.** (all seven lenses)
- "Use pointers, not copies" (skill L62) and "one line each plus a pointer" for decisions (skill L54) do not require the target to exist on disk. A pointer to a conversation turn, pasted log or tool output is dead after compaction. The decision's rationale is dropped as well.
- Suggested: a pointer may name only what exists on disk or in git now; otherwise copy the item or write it to an overflow file and point there.

**M20. The wording favours omission.** (all seven lenses)
- "Omit it or mark it `[unverified]`" lists omission first (skill L23).
- "Omit empty blocks" (skill L25) makes an omitted block look the same as a forgotten one.
- "Leave out evidence pointers unless the next step needs them" (skill L59) asks the model to predict one step ahead. After compaction it cannot tell verified from assumed.

**M21. Forced mode has no place for what the safety step protects.** (all seven lenses)
- Normal mode declines when there is in-flight reasoning or unsynthesized results (skill L29-32). Forced mode skips that step (skill L27) and compacts anyway. No block holds a working hypothesis or a half-finished edit, and the reply may contain only marker lines (skill L74).

**M22. Categories with no block.** (all seven lenses; the first two are the author's known suspects)
- What was tried and failed. Gotchas is "symptom plus guard" (skill L56), which is not a dead end.
- Preferences and corrections the user stated in the session. The session-rules examples are operational: ports, spend caps, standing authority, stop rules (skill L66).
- The user's original request and acceptance criteria.
- Uncommitted, untracked or mid-edit files. Git/Head says only "live-checked" (skill L51).
- Exact strings: working commands, error text, identifiers.
- Findings and established facts (`research.md` is overflow only).
- Work started and finished between snapshots. Retired covers only items already in `handoff.prev1.md` (skill L60).

**M23. The memory step can lose a rule entirely.** (comprehension, structural, design, codebase-details, inventive-catalyst, implementation-readiness)
- A durable rule goes to memory and is "kept out of the handoff" (skill L70). "Memory" is undefined, and there is no fallback if the write fails, no memory store exists, or memory is not reloaded after compaction. A session preference misjudged as durable ends up nowhere.

**M24. Rotation hazards.** (structural, design, codebase-details, comprehension, zoom-out)
- Rotation runs before the write on every skill run, not on every successful compaction (skill L40). After two failed forced attempts the last good snapshot is at `prev2`. The hook checks only `prev1` (ref L1117), and `lastGoodHandoff` still names `handoff.md` without re-verifying (ref L232, L234).
- "Retired since last snapshot" compares against `prev1` (skill L60), but no step tells the model to read it, and after a double write `prev1` is a near-copy. The no-silent-drops check (ref L340) then comes out empty.
- This is original behavior and stays. It feeds the audit: check second and third generation handoffs for decay.

**M25. The forced fallback compacts on a stale snapshot under "keep it short".** (zoom-out, comprehension, structural, design, implementation-readiness, codebase-details)
- When both forced attempts fail and an earlier snapshot exists, the plugin compacts with it (ref L229). The same compact instructions apply (ref L565, L860). The latest work is then recorded nowhere. This is the one path where the summary should be long.

**M26. `focus` is an input with no stated effect.** (comprehension and codebase-details as Major; zoom-out, structural, design, inventive-catalyst as Nit)
- It is listed at skill L15 and never used again. A focus given to `/auto-compact:now` (ref L265) may shape nothing, or a model may treat it as a filter and drop everything else.

### Nits

- **N1. Memory glyph.** The glyph in `[auto-compact ▸ memory]` is UNSURE (ref L256; used at L254, L532, L1312, L1315). Nothing parses it. Pick one and pin it. (all lenses)
- **N2. Other UNSURE passages are harmless.** The phase diagram (ref L67), layout rows (L441), commit hashes (L657) and clipped text (L717, L730) carry no behavior. The diagram's "or straight on" (L62) conflicts with L89 and 1.7.5; the tables govern. (all lenses)
- **N3. Cross-reference errors.** Ref L279 cites "2.13, item 5" for the counters; the right item is 3 (L639). Ref L462 omits the `hookSpecificOutput` wrapper that A.7 uses (L953); build from A.7. Appendix C assigns decision 12 to two rows (L1338-1339). B.1 shows the forced-only attempt-2 line under "Mode: normal" (L1260-1265). Ref L341 adds "never re-summarize", which the skill does not say. (codebase-details, structural, comprehension, design)
- **N4. The rebuild checklist cannot be followed.** Step 1 creates the marketplace file; step 3 writes the reducer before `markers.ts`, which it needs (ref L703-706). It also has none of the four changes. Do not use it as the plan skeleton. (comprehension, structural)
- **N5. Effect-order gaps.** Step-0 release relative to memory effects (ref L95, L99, L606); `submitAsk` then `submitUser` on the first forced failure (L228, L609); `holdPrompt` and its toast (L244); `reply` in `/now` and `/pause` (L265, L272-273); reset and a dropped ask (L299, L330). Choose and record. (design, comprehension, zoom-out, implementation-readiness, codebase-details, inventive-catalyst)
- **N6. Vestigial items.** The unused `cfg` parameter (ref L588), the parsed-but-unused `lines` field (L165, L655), and `INJECT_BUDGET_CHARS` (L979). Keep or drop each; the grammar requires `lines`. (zoom-out, codebase-details)
- **N7. Vocabulary from the original project in the skill.** "See spec 4.15" (skill L56), "the rule against quoting agent IDs" (skill L52), "your role" (skill L44). A model may drop a gotcha as "already in the spec". Three lenses rated the spec reference Major. (comprehension, structural, implementation-readiness, design, zoom-out, codebase-details, inventive-catalyst)
- **N8. Smaller skill gaps.** "The pending question" is singular (skill L53). Open Questions has no guidance (skill L57). A manual run has no ask, so its mode is undefined (skill L3, L14, L27; ref L163). The ask's NOT-NOW is broader than the skill's (ref L847, skill L29-34). Forced mode with an unwritable file asks for "plain prose" (skill L36) while the ask says marker lines only (ref L843). `<N> lines` is required but unused, so "~52 lines" loses the marker. (comprehension, structural, zoom-out, design)
- **N9. The pointer's escape clause.** "Unless its full content is already in your context" (ref L306) lets the model skip the read on a paraphrase. The pointer text is settled; audit part two should measure whether the file was read. (zoom-out, structural, design, codebase-details)
- **N10. The fallback line can point at a missing file.** When the hook prints "handoff missing" or "no auto-compact handoff" (ref L314-316), the summary's fallback line (L862) still sends the model there. Settled; flagged only. (comprehension)
- **N11. MIT attribution.** Keep the block (skill L6-8). It loads about 250 tokens on every handoff; moving it to a NOTICE file is the author's call. (structural, zoom-out, inventive-catalyst, design)
- **N12. Timers are not cancelled on plugin reload.** A stale countdown or compaction timer may fire during development (ref L726, L565). The limit stays; document "do not reload during a run". (zoom-out, implementation-readiness, design)
- **N13. `.gitignore`.** Ref L703 lists only `tsconfig.json`; ref L423 also marks `.claude-plugin/types/` as ignored. Add `.DS_Store`. Decide whether `build/` is ignored or moved before the first commit. (implementation-readiness, structural, zoom-out)
- **N14. Verification ignores freshness, and the hook reads the whole transcript.** `$.fs.stat` returns `mtimeMs` but nothing uses it (ref L163, L232, L456). The hook does `readFileSync` plus a parse per row on every compaction (ref L942, L1099). Keep both; log mtime age at verify and record hook duration once in the end-to-end run. (design)
- **N15. The probe goes stale with each host update.** Stamp its results with `claude --version` and re-run when the version differs. (comprehension, inventive-catalyst, implementation-readiness)
- **N16. Lost documents.** `README.md` and `INSTALL.html` (ref L438) have no text in the reference. The spec, plan and R-rulings (ref L1363) are cited throughout and can be treated as labels only. (all lenses)

### What the probe must check

Consolidated from all seven lenses. Each row should record: fact, reference section, observed result, PASS / CHANGED / FAIL, and action (STOP / ADAPT / RECORD).

Static, no session:
- `claude --version`; `claude plugin validate --strict` and `claude plugin test` exist; test discovery; the test kit's exports (ref L680, L699).
- Type generation works. Diff every row of ref 2.2 (L447-463) against the generated definitions (B3).
- The manifest (`types`, numeric `userConfig`) and `hooks.json` (`modules`, `shell`, `async`, `timeout`) validate (ref A.1, A.3).
- A root-level plugin whose folder name differs from its manifest name, with extra folders present, validates.

Live, in a throwaway interactive session:

| # | Fact | Reference |
|---|---|---|
| 1 | The TypeScript mod loads from `"modules"`; `register(on, options)` shape; config numbers reach `options` as numbers under `auto-compact@inline` | L84, L547, L622, L725, L1251 |
| 2 | Load exclusions (`-p`, untrusted folder, `dontAsk`); whether an interactive session can be script-driven | L406 |
| 3 | The namespace comes from the manifest: `/auto-compact:now`, `/auto-compact:pause`, skill `auto-compact:handoff` | L460, L842 |
| 4 | `turn.complete`: `reason` values; `answer` is the final text with column-0 lines intact, including after a tool call; what `answer` is when the turn has no text; `agentId` absent for the main agent | L449, 1.2, 1.6, 1.8 |
| 5 | `turn.start`: `text`, `turnId`; the exact prefix `The auto-compact plugin sent a message:` plus a newline | L240, L450, L641 |
| 6 | `prompt.submit` hook: `origin.kind` `composer`; `turnId` only during a turn; `command`, `attachments`, `isMeta`; the `{drop}` return; whether the plugin's own submit re-enters its hook | L242, L451 |
| 7 | `$.prompt.submit`: resolves at start or queue; `{drop}` is a resolve; refused inside `command.run`; `asUser` gives bare text | L452, L555-561 |
| 8 | `$.prompt.read` and `fill` after a drop | L453, L563, L647 |
| 9 | `$.session.usage().context.tokens`: present after a response; exact shape when absent after compaction | L36, L454 |
| 10 | `$.session.compact({instructions})`: accepted from a 1-second timer after a turn end; rejects during a turn; `{skip}`; both token counts; the pointer line survives in the summary | L172, L455, L565, L652 |
| 11 | `$.fs.stat` on a scratchpad path outside the project: `kind`, `size`, `mtimeMs`; rejects on a missing file | L167, L456 |
| 12 | `$.clock.now`, `after`, `cancel`; 0 ms timers; what the callback receives; old timers after a reload | L457, L474, L726 |
| 13 | `$.ui.toast` and `$.ui.log`: signatures; where the default and debug sinks land; how the debug sink is switched on; whether lines enter the transcript | L254, L458 |
| 14 | `command.run`: filter on a namespaced command; `{text}` without `next` suppresses the stub; the args field | L260, L460, L552 |
| 15 | `session.end` reasons `clear` and `resume` | L299, L461 |
| 16 | SessionStart command hook, matcher `compact`: fires for a mod-triggered compaction; `source`, `agent_id`, `transcript_path`; the `hookSpecificOutput` shape; `${CLAUDE_PLUGIN_ROOT}` expands; `node` on PATH | L462, L807, L953 |
| 17 | The transcript at `transcript_path` still holds the pre-compaction assistant rows in the shape A.8 scans | L310, L1053-1057 |
| 18 | The host re-attaches recently written files after compaction, and when; whether an unchanged `session-rules.md` is re-attached | L324, L648 |
| 19 | The system prompt names a scratchpad directory; the model can write there without a prompt; which permission prompts the skill's rotate and git steps raise | L337, L668, skill L17 |
| 20 | What "memory" is on this build and whether it is reloaded after compaction | skill L70 |
| 21 | With the managed security plugin present, all mod hooks still fire | L628, L674 |
| 22 | Atoms, `ui.render` on `AbovePrompt`, `hasSurvey`, colour names | L459, L553 |
| 23 | Context window and the host's own auto-compact point | L405 |

Record only, no design change: `scratchpad_dir` in the hook input (ref L668), an origin field on turn events (ref L450), the 10-second hook limit (ref L463).

Probe shape. The lenses split on this:
- Zoom-out and design: build the probe as the logging-only adapter skeleton, which grows into the real adapter. One artifact; the end-to-end script takes over as the recurring host check.
- Structural, inventive-catalyst, implementation-readiness, comprehension: a separate plugin under `probe/` with a different plugin name, loaded only by `--plugin-dir`, committed with a dated results file, kept for the next host update. Its driver becomes the end-to-end driver, and its assertions become stage 0 of the end-to-end run.

One cheap extra: run the probe once in Desktop to learn whether the debug sink can be read there. That is a diagnostic, not Desktop support.

### Debug log content

One line per dispatched event, single line, greppable prefix, never any message text:
- An instance id on every line, and one line at `register` with plugin version and normalized config. A reload silently makes a fresh machine (ref L28).
- Event type; `changed` flag; phase before and after; `mode`; the `compact` sub-state (ref L492); `askAttempts`, `noMarkerTurns`, `failures`, `compactFailures`; whether `askTurnId` is set; held count; tokens; effect kinds in order.
- On `turn.complete`: `reason`; whether `agentId` is present; answer length; which marker kinds parsed; the parsed path and the `isHandoffPath` result; a near-miss flag when a line contains `HANDOFF-READY` or `NOT-NOW` but does not match.
- Adapter-side lines: stat result (`kind`, `size`, mtime age) or the rejection message; "compact called" and its result (counts, skip reason or thrown message); submit result (started, queued, drop); timer scheduled and fired, with its purpose.

Acceptance, on CLI: the formatter has table tests; removing the log call changes no reducer test; a throwing log call changes no state and no counter; an adapter table test shows each hypothesis below gives a different log signature.

### Desktop failure hypotheses the log must separate

All are inferences from the reference's state rules, not observations.

| # | Hypothesis | Reference |
|---|---|---|
| H1 | Forced run: attempt 1 fails, attempt 2 fails, no earlier snapshot, backs off. Gives exactly two writes from one trigger | L228-230 |
| H2 | The marker is never recognized: `answer` is empty or differs on Desktop, or the reply mirrors the skill's numbered inline-code example (M16). In normal mode this is silent | L157, L874; skill L76-77 |
| H3 | `$.fs.stat` cannot see the model's file (sandbox or path mapping), or the path fails `isHandoffPath` | L153, L167-169 |
| H4 | `$.session.compact` rejects or resolves `{skip}` every time; the next run writes again | L179-180, L287 |
| H5 | Compaction reports success but does nothing; the guard re-asks after 50,000 tokens of growth | L125-126, L178 |
| H6 | The ask turn's end never arrives or is filtered (wrong `reason`, `agentId` set, skill ran in a subagent) | L95-97 |
| H7 | The 1-second timer never fires, or `compact` never returns. No timeout exists | L107, L172 |
| H8 | Two instances, or a reload between the check and the timer | L28, L726 |

Check before writing any code: if the Desktop session's transcript still exists, the two asks in it show `Mode:` and any "Attempt 2 of 2" line (ref L1264-1265) and the exact reply text. That separates H1, H2 and H3 at no cost.

### Contradictions and suggested patterns

From the inventive-catalyst lens, with trade-offs:

| Contradiction | Resolution inside the four changes | Trade-off |
|---|---|---|
| Faithful to a doubtful source | Tests from Part 1, code from Part 2, in separate passes; duplicated passages used as transcription checks; each gap becomes a recorded ruling | Two passes cost time; "faithful" becomes "matches the reference plus recorded rulings" |
| The probe runs before the build but needs plugin plumbing | A small probe plugin in three stages (static, runtime events, compaction round trip); reused as stage 0 of the end-to-end run | A second plugin folder to keep out of the shipped plugin |
| The log must diagnose Desktop but is exercised on CLI | Log in `dispatch` with enough fields to replay an event through the pure reducer; accept with the hypothesis-signature test | More adapter tests than "a small number"; more log volume |
| Short handoff, complete handoff | Every item goes to one of four places: `handoff.md`, a durable file it points at, the summary, or the Retired block | More overflow files; a few more lines per handoff |
| "Unchanged" against changes 3 and 4 | Log as an interceptor in `dispatch`; verbatim baseline commit, then one commit per audit edit | Two baselines; the end-to-end run repeats after skill edits |

### Ideal final result

- Host facts are re-checked whenever the build number changes, by one committed script.
- The reference's case catalogue, plus recorded rulings, is the test table; each row cites its reference line.
- A Desktop log pasted into a reducer test reproduces the failure.
- Every handoff item is written, pointed at on disk, or explicitly retired.
- None of this adds runtime behavior beyond log lines.

## Goals vs. Non-Goals

* **In-Scope Goals:**
  * Rebuild the plugin at the repository root for the Claude Code CLI on build 2.1.332, with the reducer, adapter and SessionStart pointer hook as the reference describes them.
  * A probe that re-checks the reference's host facts (section 2.2 and the facts stated outside it) on 2.1.332, with a recorded result and action per fact.
  * Table-driven tests written first for the reducer, the marker parser and the ask text; a small number of adapter tests written after the code; an end-to-end script committed to the repo.
  * Debug logging sufficient to tell the Desktop failure hypotheses apart, with no change to the reducer's effects.
  * An audit of the handoff skill and compact instructions in two parts: a read-through during the build, and a later comparison of real handoffs against their transcripts.
  * A recorded ruling for each UNSURE passage, contradiction and gap in the reference.
* **Out-of-Scope Non-Goals:**
  * Desktop support. Diagnosis comes later; the log only makes it possible.
  * Fixing the known limits in reference section 1.19.
  * Removing or changing the SessionStart hook or the pointer line in the compact instructions.
  * A marketplace wrapper folder.
  * Reproducing the original test count of about 241, or the lost README, INSTALL.html, spec and plan.
  * New options, commands or runtime behavior beyond log lines (unless the author rules a debug option in; see open question 9).

## Alternatives Weighed

* **An exact rebuild with no changes.** Rejected by author: the reference is a photo transcription with doubtful passages and the original repo is unavailable, and the handoff skill needs an audit.
* **Removing the SessionStart pointer hook and relying only on the compact-instruction line.** Rejected by author: the hook costs about 100 tokens per compaction, also covers manual and host-triggered compactions, and is not causing a problem.
* **Fixing the section 1.19 limits.** Rejected by author: none blocks daily use, and several are decided by the host.

Options the reviewers weighed and set aside. These are not author decisions:

* **Debug log lines as reducer effects.** Set aside by six lenses: it changes every effect-order assertion the reference states (ref L472, L606) and the `log` effect has no `to` field (ref L531).
* **A startup self-check inside the plugin.** Set aside by inventive-catalyst: it adds runtime behavior and toasts, which breaks "behavior unchanged". One `register`-time debug line fits inside change 3.
* **A headless end-to-end driver using `claude -p`.** Set aside by all lenses: the plugin does not load in print mode (ref L406), unless the probe finds this has changed.
* **Using the reference's rebuild checklist (ref L701-711) as the plan skeleton.** Set aside by comprehension and structural: wrong order, assumes the wrapper, and has none of the four changes.

## Key Decisions & Staging for Next Steps

### Decisions settled by the author

- The repository held only `build/` at the start. The recovered `reducer.ts` and `register.ts` are now the code to reuse.
- Target: this machine, Claude Code CLI 2.1.332. Desktop is a later bonus.
- The plugin lives at the repository root, with no marketplace wrapper folder.
- Scope: keep the original behavior and design; four changes only (probe, tests, debug log, skill audit). The section 1.19 limits stay.
- The SessionStart hook and the pointer line in the compact instructions stay as in the reference. Their cost of about 100 tokens per compaction is accepted.
- Tests: the original tests are not needed. A few adapter tests are written after the code.
- End-to-end check: fixtures plus a manual run. A setup script builds a throwaway folder and settings; the author follows a printed checklist for 5 to 10 minutes; a checker script reads the debug log, the handoff file and the transcript and reports pass or fail. A scripted terminal driver can be added later on the same fixtures.
- Skill audit: it may change the skill text and the compact instructions in this build. Every change is first proposed to the author as current text, new text and reason, and nothing is edited before approval. The skill is copied in verbatim first, so each change is a separate step. Part two (real handoffs against their transcripts) comes after the build.
- Process: no second brainstorm round; next is `/egm:egm-draft`. Goldfish reviewers run on Opus 5.5 at high effort from now on; the main session stays on Fable.

### Proposed by the main session, pending the author's review

- **Which source wins.** Recovered code first, then the reference's prose, then its 1.18 case table. Appendix A is the source for the files that were not photographed again. Probe results override anything about the host. Rulings go in a short deviations file; the reference stays frozen.
- **What "test-first" means now.** For the reducer, the marker parser, the ask text and `inject-format.mjs`, tests are written from the reference's Part 1 before the recovered code is run against them. A failure is then a reference error or a transcription error, and each one gets a ruling. The marker cases are one shared table run against both the mod's parser and the hook's (M7). The debug-line formatter is new code and is written test-first in the ordinary sense. The pure tests use the host's runner but stay free of its `world` stubs, so they could move to plain Node if the kit changes (M8).
- **Probe shape.** No separate probe plugin. Assemble the plugin from the recovered files and Appendix A, generate the types on 2.1.332, and type-check: a changed host API shows as a type error. Then the first manual end-to-end run, with logging on, is the live probe. The checklist under "What the probe must check" stays as the list of facts to record.
- **Probe failure rule.** Each fact ends in stop (no production code until the author rules; any change in the meaning of `$.session.compact`, `$.prompt.submit`, `turn.complete` or the SessionStart input), adapt (contained in `register.ts` or the manifest; recorded, then continue) or record (not load-bearing).
- **Debug log.** One line per dispatched event, including ignored ones, plus adapter-side lines for the stat, compact and submit results. Produced by a pure formatter called from the adapter's `dispatch`, so the reducer and its effect order are untouched. Always on at debug level, with no new option. Lengths and flags only, never message text. In its own try/catch, so a logging error is never counted as a handler error. Fields as listed under "Debug log content".
- **Fences.** Three backticks, pinned by test rows for three-backtick and four-backtick fences in both parsers. The marker files were not among the new photos, so this is a ruling, not a confirmed reading (M9).
- **Thresholds.** Defaults stay 150,000 and 300,000. The author runs 275,000 and 400,000 through config.
- **Install route.** In the probe, try a marketplace file at the repository root with source `./`. If that does not install, use `--plugin-dir`, with config key `auto-compact@inline`.
- **Keeping `build/` out of the plugin.** `build/` holds the photos, the reference and the plans and sits inside the plugin root. Proposal: leave it in place and untracked for now, and decide between ignoring and moving it once the probe shows whether an install copies or links files.
- **Docs.** One short README: what it does, install, the five options, the two commands, known limits.

### Open questions for the author

1. Is the "managed security plugin" named in the reference (ref L628, L674) present on this machine? It is the reason the injection is a command hook. The design keeps the command hook either way; the answer decides whether probe row 21 applies.
2. Do the proposals above stand?
3. Audit part two: sample size, checklist and pass criteria. Not needed before drafting.

### Skill change candidates

For the draft to turn into a proposal list. None is approved, and each needs the author's sign-off with current text, new text and reason.

- Correct the stale sentences: "will be re-injected after compaction, so keep the summary short" (ref L860, L1282) and "injected first and in full" (skill L66) (M3).
- Require one pointer line in `handoff.md` for each overflow file written (M18; the trial depended on this).
- Allow a pointer only to something that exists on disk or in git; otherwise copy the item or write it to an overflow file (M19).
- Give tried-and-rejected options and the user's session preferences a stated home (M22; the trial had to improvise both).
- Revisit the 40-60 line target, which bound at half the character cap in the trial (M17).
- State that a rule sent to memory also gets one line in `session-rules.md` or the handoff, so it does not depend on memory being read (M23).
- List "[unverified]" before "omit" (M20).
- Give forced mode a block for in-flight work (M21).
- Label the header's mode as the handoff mode (trial).
- Show the Step 6 reply lines without list numbers or inline code (M16). The Desktop photo shows this was not the cause there, so this is tidying.
- Remove vocabulary from the original project: "see spec 4.15", "the rule against quoting agent IDs" (N7).

### Staging

1. Freeze the reference. Open the deviations file with the rulings above.
2. Scaffold at the repository root from the recovered files and Appendix A: manifest, `hooks.json`, types file, command stubs, `.gitignore`, the skill copied verbatim. Generate the host types on 2.1.332, type-check, and run `validate --strict`. This is the static probe.
3. In parallel with step 2: the skill audit read-through, ending in a proposal list for the author. Approved wording is settled before any test pins the ask or compact-instruction text.
4. The debug-line formatter, test-first, and its call in `dispatch`.
5. Tests from the reference's Part 1, run against the recovered pure parts: the marker parser and `inject-format.mjs` on the shared table, then the reducer, then the ask text. Each failure gets a ruling.
6. End-to-end fixtures, checklist and checker. The first manual run on the CLI is the live probe: record each host fact as stop, adapt or record.
7. Adapter tests and the README.
8. Later, outside the build: audit part two, then one Desktop run with the debug log to diagnose the failure there.

## Reviewer Status

| Reviewer | Status |
| --- | --- |
| `egm-design` | completed |
| `egm-codebase-details` | completed |
| `egm-zoom-out` | completed |
| `egm-comprehension` | completed |
| `egm-implementation-readiness` | completed |
| `egm-structural` | completed |
| `egm-inventive-catalyst` | completed |

No reviewer was retried. No reviewer ran anything or checked host behavior on 2.1.332, and none opened the 36 source photos.
