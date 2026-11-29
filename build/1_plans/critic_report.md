# Stage 7: Critic Review, round 1

* **Target:** `build/1_plans/auto-compact-rebuild-design.md`, lines 1 to 369 (the feature specification), as the file stood after the stage 6 changes
* **Date:** 2026-11-29
* **Reviewers:** `egm-design` (completed), `egm-structural` (completed), `egm-style` (completed). All on Opus 5.5 at high effort, each in a fresh context.
* **Standard:** `feature-spec-standard` for the design and structural reviewers. The style reviewer had no standard.
* **Context given:** the reference, the skill and the two recovered source files to the design and structural reviewers. The style reviewer had the design only.
* **Usage reported:** 137,296 (design), 57,440 (structural) and 30,456 (style) tokens.
* **Status:** resolved. The author's decisions and the applied fixes are listed at the end.

## Result

One blocker, 26 majors and 27 nits as the reviewers reported them. Many overlap. Merged, they come to 40 issues: 1 blocker, 14 majors and 25 nits. Four more rows at the end record findings folded into other issues.

The round is not clean. Both reviewers who had a standard said the design does not pass yet.

The reviewers found no fault in the architecture. The findings fall in four groups:

* the acceptance tests do not match the behavior they test;
* the debug log misses the case it was built for;
* the risks are scattered and some have no mitigation;
* claims in the text say more than the evidence supports.

Ids: `D` is the design critic (`D-M` major, `D-N` nit), `S` the structural reviewer, `Y` the style reviewer. Line numbers are the reviewers', from the 625-line file.

Each issue has one category:

* **PROPOSE FIX**: the finding is valid, and the change is described.
* **CONTEST**: the finding is wrong, with evidence the reviewer could read.
* **ESCALATE**: the answer depends on something only the author knows.
* **DECLINE**: a nit that is recorded and not fixed.

## Three issues that need the author's decision

### 1. The hold window is narrower than Goal 2 says (Major; D-M1, S4)

*Scope: Goal 2 (L53), Overview (L17), Terms (L198).*

Goal 2 says a message typed "after the countdown ends and before compaction" is held. The recovered code holds a message only while the ask turn is running, meaning while the model is writing the handoff (`reducer.ts` L482-489). Two gaps are outside that rule:

* between the countdown ending and the ask turn starting, which is brief;
* between the handoff reply and the compact call, which is the file check plus a 1-second timer.

The main session confirmed this in the code. A message typed in the second gap is not lost. It starts a normal turn, the host refuses the compact call while that turn runs, and the plugin compacts when the turn ends (`reducer.ts` L145-146). So that message is answered before compaction, not after.

Also, only plain typed messages are held. Slash commands, messages with attachments and meta prompts pass through. Held messages are released when the ask turn ends without a handoff, and Terms leaves that out.

**Category: ESCALATE.** The author asked for this feature in these words: messages typed "after the 30 second timer runs out" and before compaction, "I believe this is when the session is writing the hand-off".

* **Option A, proposed:** keep the original behavior and correct the wording. Goal 2, the Overview and Terms say "while the model is writing the handoff", name the two gaps, and say what happens to a message typed in them. No code changes.
* **Option B:** extend the hold to cover the second gap. This changes the recovered reducer and the hold tests, and it is new behavior that the Non-Goals rule out.

### 2. The adapter gets weaker checks than the reducer (Major; D-M7, and S1 in part)

*Scope: Tests (L265, L269), Alternative F (L333).*

Alternative F rejects tests derived from the code because they cannot catch a transcription mistake. Yet `register.ts`, also typed up from photographs, gets a few tests "written after the code". Those cannot catch its transcription mistakes either. `register.ts` holds the error handling that the end-to-end run never reaches: the hold drop, the check that empties the prompt box only on an exact match, and the handling of a refused compact call.

**Category: PROPOSE FIX.** Apply the existing decision (test expectations come from the reference) to the adapter too. The adapter tests take their expected results from the reference's section 2.5, and three are added for the error paths above. Cost: more test writing in build step 6. The author should confirm, because it adds work.

### 3. A marker line can compact the author's own sessions in this repository (Major; D-M8, S1 in part)

*Scope: End-to-end check (L279), Loading and install (L284), Non-Functional Requirements (L365).*

After the install, the plugin loads in every session. Sessions that work on this repository print real `HANDOFF-READY` lines with real paths, as this review's own session has done. One such line at the left margin would compact the session. The design's safety line covers only the build.

**Category: PROPOSE FIX.** Add to the safety requirement: a session that works on this repository runs `/auto-compact:pause` first, because a paused plugin ignores marker lines. At build step 7, look up whether the host can switch a plugin off for one project, and use that if it can.

## Proposed fixes: blocker and majors

### 4. No Risks and Mitigations section (Blocker; S1, D-M11)

The standard requires one. Risks are scattered across four sections and some have no mitigation.

**PROPOSE FIX.** Add `## Risks and Mitigations` after the Non-Functional Requirements: a table with one row per risk. Rows:

* a stray marker line (issue 3);
* a transcription error in `register.ts` (issue 2);
* a lost log line when the reducer throws (issue 6);
* a host change that needs a reducer change (issue 8);
* an install that copies files (issue 10);
* a Desktop run that does not reproduce the failure (issue 11);
* held messages thrown away on a reset;
* a scratchpad cleared by a reboot;
* memory entries that outlast the plugin;
* held text replayed as the user's own words;
* the hook running whichever `node` is first on PATH;
* debug lines carrying a path that includes the username;
* the global TypeScript install;
* marker lines inside `~~~` fences (D-N13).

### 5. The checker cannot judge some pass conditions (Major; D-M2)

The checker reads the debug log, the handoff file and the transcript. "The toast appears" is seen only on screen. "The prompt box is emptied" is not logged at all. Whether the pointer lines are recorded in the transcript is not known.

**PROPOSE FIX.**

* Mark the toast as a checklist item the author ticks.
* Add one adapter log line for the prompt-box result: emptied or left alone.
* Have the checklist use one fixed test message that the checker searches for.
* Have the checker look for the pointer lines in the transcript; if the transcript does not record them, the checklist step is to ask the model to quote them.

### 6. The log loses the line that matters when the reducer throws (Major; D-M3)

The event line is written after the reducer returns. A turn end with no reply text makes the reducer throw, so no line is written. That is one of the cases behind the first Desktop cause.

**PROPOSE FIX.**

* Write a short line at the top of the turn-end hook, before anything else runs: the reason, whether an agent id is present, and the type and length of the reply.
* Make the formatter accept a reply that is not text.
* State that an error line carries the error's text, which is not message text.

### 7. The source order pushes every test failure toward keeping the typed-up code (Major; D-M4)

"The recovered code beats the reference" comes from the reference, where "the code" meant the original repository. Here the code is itself a transcription.

**PROPOSE FIX.** Add to "Which source wins": when a reference-derived test fails, the code is first compared with its photograph. A confirmed transcription error is corrected and recorded in `docs/deviations.md`. Qualify "no statement in `reducer.ts` is changed" to allow this one case.

### 8. No outcome covers a host change that needs a reducer change (Major; D-M5)

**PROPOSE FIX.** One sentence: any fact whose fix would touch `reducer.ts` is a stop.

### 9. The two live runs do not observe most of the host checklist (Major; D-M6)

Goal 4 promises every fact is re-checked. The runs are one normal pass and one held message. They do not exercise `/clear`, a reload, the commands' arguments, the memory band or a forced run.

**PROPOSE FIX.**

* Narrow Goal 4: every row gets an outcome, or the words "not exercised"; the rows the daily cycle depends on must be observed.
* Give each checklist row a note of where it is observed: static, first run, full run or not exercised.
* Add `/auto-compact:pause` to the full run's checklist, which costs one minute.
* Reword Alternative E's reason to claim only what the runs cover.

### 10. The install rests on unverified host facts, and the rollback line is wrong (Major; D-M9, D-M13, S3, Y2)

* "A folder marketplace is read in place" comes from the authoring notes shipped with this build and has not been seen live.
* The settings key for an installed plugin is not named.
* "The plugin stores nothing outside the session's scratchpad" ignores the memory entries the skill writes, the debug files and the marketplace registration.

**PROPOSE FIX.**

* Say where the claim comes from.
* Add a checklist row for build step 7: whether files are read in place or copied, and which settings key the options are read from. The load line shows the options in effect, so it is the check.
* Rewrite the rollback line to list what stays behind after a disable.

### 11. The Desktop problem statement has no source and ignores the change of machine (Major; D-M10, Y7 in part)

The claims "replied in the right format" and "Desktop shows no banner and no toast" are not in the reference.

**PROPOSE FIX.** The source is one photograph of that session and the author's account. Say so. Change "three remaining causes" to "three candidate causes". Add that the failure happened on another machine with an older build and the managed security plugin. If the Desktop run on this machine compacts normally, the result is recorded as not reproduced and the diagnosis stops there.

### 12. Four alternatives give no technical reason for rejection (Major; S2, D-M12, Y8)

**PROPOSE FIX** for C, H, I and J: state the technical reason first, and drop "six of the seven brainstorm reviewers" and "set aside by the brainstorm review".

**CONTEST** for A, B, D, E, F and G. The standard forbids attributing a rejection to a *maintainer* without a link (`feature-spec-standard.md`, line 20). These six say "Rejected by author" and then give the reason. The author is not a maintainer, and the reason is there.

### 13. Three Non-Goals repeat their alternatives almost word for word (Major; Y9, S7)

**PROPOSE FIX.** Cut each to one line that points to its alternative (B, C and D).

### 14. Six claims say more than the document supports (Major; Y1, Y3, Y5, Y6, Y7, Y10, D-N8, D-N9)

**PROPOSE FIX** for each:

* **Y1:** replace the list of what lines carry with the rule: no message text, and the handoff path is the only file path.
* **Y3:** "the only check" becomes "the only check of behavior".
* **Y5:** "cost nothing" becomes "are written nowhere and are not sent to the model".
* **Y6:** "token counts barely differ" becomes "the count after is more than 90 percent of the count before".
* **Y7:** the heading "used as they are" becomes "kept as recovered except where noted"; "several of the Desktop causes" names which ones.
* **Y10, D-N9:** the managed security plugin's absence is an assumption. Point to the host's "bypassed by" log line as the sign that it is wrong, and say that line is described in the authoring notes and has not been seen.

### 15. Counts and lists disagree (Major; Y4, S9, D-N7)

"Four files" is followed by three bullets, and four adapter tests are listed where the plan has six.

**PROPOSE FIX.** Add the settings file as its own bullet. Point the adapter test row to the plan's list.

## Proposed fixes: nits worth making

Each is a one-line change.

| # | Finding | Change |
| :--- | :--- | :--- |
| 16 | S5: answered items sit under "Open Questions" | Move them under a new heading, "Host Facts Looked Up" |
| 17 | S6: terms are defined after first use | One sentence in the Overview pointing to the terms section |
| 18 | S8, D-N7: the file tree misses four files | Add `.gitignore`, the marketplace file, `docs/skill-audit.md` and `tests/check-skill.mjs` |
| 19 | D-N1: the three limits are cited to reference section 1.19, which does not list them | Cite the recovered code |
| 20 | D-N2: the new `session.start` hook | State that it passes the event on and never throws |
| 21 | D-N3: "the four counters" leaves out the rejection count | The event line carries every state field except message text |
| 22 | D-N4, Y16: "two pointer lines" | "Up to two, one per file that exists" |
| 23 | D-N5: five loose definitions in Terms | Tighten each: the drop return; forced mode from `/auto-compact:now`; a forced decline; a paused plugin on reset; a bad path in a forced run |
| 24 | D-N6: one marker table for two parsers that differ on purpose | A separate expected column for each parser |
| 25 | D-N10: the skill check misses the skill's name | Add it to the check |
| 26 | D-N11: "no new runtime behavior" against approved skill edits | State the exception |
| 27 | D-N12, in part: no types if the plugin fails to load | Fall back to the type definitions shipped with the host's authoring notes |
| 28 | Y11: seven vague phrases | Replace each with the exact term already used elsewhere |
| 29 | Y12: "roughly 241", "roughly ... (an estimate)", "about half" | Fix the first two; drop the third |
| 30 | Y14: "if the host's changes" | "If the host's runner changes" |
| 31 | Y15: filler and a judgment word | Remove both |
| 32 | Y16: "actions" and "outcomes" name one thing | Use "outcomes" |
| 33 | Y17: "token cost unchanged" | Limit the claim to the plugin's own text |
| 34 | Y18: the sentence on the line target | Rewrite it plainly |
| 35 | S10, in part: mixed bullet marks; citation forms not defined | One bullet mark throughout; define the three citation forms near the top |
| 36 | Y13, in part: "drifted apart once in the original" has no citation | Cite reference L220 |

## Declined

| # | Finding | Reason |
| :--- | :--- | :--- |
| 37 | S10, in part: spacing after list numbers; horizontal rules | No reader is affected |
| 38 | D-N12, in part: pin the TypeScript version | It is a machine tool used for one check, not a dependency of the plugin |
| 39 | Y13, in part: cite where the reference is unsure about fences | The line is already cited in the plan's item for the marker rules |
| 40 | D-N8, in part: estimate the handoff's size after the audit | Not knowable until the audit entries are approved |

## Folded into other issues

| # | Finding | Covered by |
| :--- | :--- | :--- |
| 41 | D-N13: `~~~` fences | Issue 4, as a known limit |
| 42 | Y2, S3: the rollback claim | Issue 10 |
| 43 | Y9 and S7 are the same finding | Issue 13 |
| 44 | D-M13: the fallback install's settings key | Issue 10 |

## Main session notes

* **Checked in the code:** the hold rule (issue 1), the single existing debug line at `register.ts` L79, and the standard's wording on attribution (issue 12).
* **Not checked:** the five definition corrections in issue 23 are taken from the design critic's reading of the reference and will be checked against it line by line when they are applied.
* **Scope:** a few fixes reach into the implementation plan (items 10, 11, 16, 18, 23, 24 and 25), because the feature text and the plan must agree. Stage 9 reviews the plan.

## Resolution

The author decided on 2026-11-29:

* **Issue 1:** option B, folded into the main build. The hold is extended to cover a plain message typed while the plugin is compacting. This is the one change to the recovered reducer's behavior. Goal 2, the Overview, CUJ 2, the terms section, item 9, item 16 (a deviation ruling and checklist row 26), item 23 and item 25 now say so. The instant between the countdown ending and the ask turn starting stays as a stated gap.
* **Issue 2:** approved. The adapter tests take their expected results from the reference's section 2.5, and item 23 grows from six tests to ten.
* **Issue 3:** approved as a README note and a row in the risks table. No guard is built.
* **All other proposed fixes:** applied.

Counts: 36 issues fixed (issue 12 in part), 1 contested in part (issue 12, for alternatives A, B, D, E, F and G), 4 declined, 0 escalations left open.

Changes that go beyond wording:

* a new `## Risks and Mitigations` section with 15 rows;
* a new `## Host Facts Looked Up` heading for the answered questions;
* the debug log gains a raw turn line and a prompt-box line, and the event line carries every state field except message text;
* "Which source wins" gains the rule that a failing test is compared with the photograph first;
* the host checklist gains rows 25 and 26 and a list of the rows the planned runs do not exercise.

The five definition corrections in issue 23 were checked against the reference (lines 109, 226, 244, 265 and 299) before they were applied.

No second round of this stage has been run, so these fixes have not been reviewed. Stage 8 reads the whole file.

The design is now 662 lines. The implementation plan starts at line 402.
