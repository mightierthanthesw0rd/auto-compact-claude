# Stage 5: Initial Zoom Out Review

* **Target:** `build/1_plans/auto-compact-rebuild-design.md`, full file
* **Date:** 2026-11-29
* **Reviewers:** `egm-zoom-out` (completed), `egm-inventive-catalyst` (completed). Both ran on Opus 5.5 at high effort, each in a fresh context.
* **Context given:** the reference (`BEHAVIOR-AND-IMPLEMENTATION.md`), `handoff-SKILL.md`, `reducer.ts`, `register.ts`. The brief was not given.
* **Usage reported:** 80,391 and 81,642 tokens.
* **Line numbers** are the reviewers', from before the four text corrections listed at the end. Lines after 94 have since moved down by one.

## Result

No blockers. Four majors, which come to three distinct issues because both reviewers raised the build order. Eight nits.

Neither reviewer read all of `reducer.ts` or the reference's appendices. Neither had the brief.

## Summary table

"Proposed disposition" is the main session's proposal. Nothing in that column is applied until the author says so.

| Id | Severity | Finding | Proposed disposition |
| :--- | :--- | :--- | :--- |
| Z1, C2 | Major | The live host check comes last, after the work it can invalidate | Accept, in Z1's form |
| Z2 | Major | The load line adds unconfirmed host dependencies for a version string | Contest the main point; accept the missing-facts part (already applied) |
| C1 | Major | The debug log may not be reachable on Desktop, the one surface it was built for | Accept the cheap parts |
| Z3 | Nit | The per-event line carries more fields than the diagnosis needs | Decline |
| Z4 | Nit | `register.ts` already logs compaction rejection to the debug log | Accept |
| Z5, C3 | Nit | The random id has no stated reason; orphan timers | Accept the timer id; contest the lazy load line |
| Z6 | Nit | Field list and signature sit in the Technical Plan | Accept |
| Z7 | Nit | `tests/check-skill.mjs` guards a change that review already controls | Decline |
| Z8 | Nit | Two self-contradictions | Applied |
| Z9 | Nit | The probe checklist and the eleven candidates exist only in the brief | Accept |

## Findings from the zoom-out reviewer

### Z1 (Major): The live host check comes last

*Scope: Build order steps 1 to 5 (L354-362); The host re-check (L194-205).*

The riskiest unknown is host drift: 22 or more builds, and several facts never confirmed live. The facts that trigger "Stop" (the compact call, message sending, the turn-end event, the SessionStart input) can only be seen in a live run, and that run is step 5. The skill audit, the debug log and the whole test suite come before it.

The plugin is complete and loadable after step 1, because every file is copied. A Stop at step 5 could change `register.ts` and the meaning of events after the debug lines and tests were written against them.

Reviewer's proposal: right after step 1, do one bare live run with the fixtures from item 25, using the banner, the toasts and the host's own debug log. The full end-to-end check stays at step 5. Cost: one manual run of 5 to 10 minutes.

### Z2 (Major): The load line adds unconfirmed host dependencies

*Scope: The debug log (L217); item 10 (L417); item 23 (L525).*

The load line needs a new `session.start` hook, `$.fs.read`, `$.plugin.root` and a way to tell terminal from desktop. None is in the recovered code or the reference's platform table, and none was in the design's list of facts confirmed on 2.1.332. This exists to stop a second copy of "0.1.0" drifting. It adds a hook to a plugin that is meant to add no behavior.

Reviewer's proposals: put the version in a constant or leave it out; keep the surface field only if the types expose it; write the load fields onto the first event line instead of adding a hook.

### Z3 (Nit): The per-event line carries more than the diagnosis needs

*Scope: L211, L221, L223-229; item 11 (L437-450).*

The cause table and the checker read the turn-end reason, main agent, reply length, markers found, the path-rule result, the near-miss flag and the adapter lines. Phase before and after, mode, compact step, the four counters, `asked` and `held` on every event are general state tracing that no listed cause consumes. Each extra field is pinned by test rows. The reviewer also asks whether the host's debug log already records each hook dispatch.

### Z4 (Nit): Reuse the compact log line that exists

*Scope: Adapter lines (L212-216); item 10 (L420).*

`compactNow` in `register.ts` already writes a debug line on rejection (line 79). The new "called" and result lines should replace or extend it. Otherwise a rejection logs twice in two formats and the checker parses both.

### Z5 (Nit): The random id has no stated reason

*Scope: L217; item 11 (L442).*

A reload already shows as a new load line, so an id on every line is redundant for the reason given. It is useful if timers created before a reload can still fire after it. If that is the reason, say so; if not, drop the id.

### Z6 (Nit): Implementation detail in the Technical Plan

*Scope: L221, L209; item 10 pseudocode (L425-432); item 11 (L437-450).*

The full field list is an implementation spec inside the architecture section. Move it to item 11. The pseudocode and the sample line in the implementation plan repeat each other; one is enough.

### Z7 (Nit): `tests/check-skill.mjs`

*Scope: L273; item 24 (L527-530); Verification (L555).*

The skill changes only through approved audit entries that the author reviews one at a time. A separate script with its own command guards a drift that review already catches, and it adds a second way to run tests. Fold it into `tests/e2e/check.mjs` or drop it.

### Z8 (Nit): Two self-contradictions

* L128 said "`reducer.ts` is not edited", but item 9 removes its three `// UNSURE:` lines.
* L251 said "Three files under `tests/e2e/`", but the build order and item 25 list four.

### Z9 (Nit): Scope depends on a file the design does not include

*Scope: Goal 4 (L59); L199; L269; item 17 (L488); Verification (L558).*

The probe checklist sets the scope and pass bar of the host re-check. The eleven skill-audit candidates set the scope of step 2. Both exist only in the brief. A new reader cannot see what "every row of host-facts.md" means. List the checklist rows by name, one line each.

## Findings from the inventive catalyst reviewer

### C1 (Major): Desktop diagnosis rests on a sink that may not exist there

*Scope: Overview item 3 (L27); The Problem (L46); Goal 6 (L61); Open Questions (L85); The debug log (L219, L223-229); Build order closing line (L364).*

False compromise: the design settles "diagnose Desktop" against "add no option" by sending all diagnosis to the host debug log, which exists only under CLI flags. Whether Desktop has a reachable debug log is left as an open question "needed only for the later Desktop diagnosis", yet that diagnosis is the reason for the debug log. The design also drops evidence: the reference says the Desktop handoff was "written twice", which means the plugin received turn ends and sent a second ask.

Proposed resolution:

* The plugin's asks sit in the session transcript, which survives on Desktop. Point `tests/e2e/check.mjs` at the recorded Desktop session once: count the asks, look for "Attempt 2 of 2", check the reply marker lines, and stat the handoff path from the CLI. That separates causes 1 and 2 with no Desktop logging. Only cause 3 then needs logs from inside the plugin.
* Answer the Desktop sink question before build step 3, not after the build. The one helper that every log write goes through is the place another sink could go; name it as the fallback.

Secondary liabilities: a transcript cannot show the stat error, the compact result or timers. The Desktop transcript may differ in format or location, so the checker may need a second input mode.

### C2 (Major): Late host detection is self-inflicted

*Scope: The host re-check (L192-205); Alternative E (L301-305); Build order steps 2 to 5; Verification Plan (L558).*

Same issue as Z1. The type-check in step 1 catches changes in shape only. The facts that matter are about meaning: the host's "The auto-compact plugin sent a message:" prefix, `prompt.submit` resolving when the turn starts, `compact` rejecting while a turn runs.

Proposed resolution: reorder to 1, 3, 5, then 2, 4, 6, 7. Running before the audit also gives a baseline with the original skill and ask text.

Secondary liabilities: if step 4 or the audit changes the reducer or the ask text, the manual run is repeated before install, so plan two live runs. The checker is then written before the reducer tests.

### C3 (Nit): The load line and the reload case

*Scope: The debug log (L216, L217); item 10 (L417, L422).*

False compromise: `register` gets no `$`, so the load line is tied to a new `session.start` hook. If a reload does not fire `session.start`, the load line is missing in the case it exists for. A timer from before a reload that fires afterwards would log under the current id, hiding that it is an orphan.

Proposed resolution: write the load line from the first `dispatch` after `register`. Capture the id when each timer is set and log the captured id on the timer-fired line.

Secondary liabilities: the load line appears at the first event, not at load. One more flag of module state.

"No false compromise detected" does not apply: the reviewer found three.

## Main session notes

These are the main session's checks and proposals. They are not reviewer output.

### Claims checked against the files

* **Z8:** both contradictions confirmed in the design.
* **Z4:** confirmed. `register.ts` line 79 logs `auto-compact: compaction rejected: ...` to the debug log.
* **C1, "written twice":** confirmed at reference line 407. The one photo of that session shows a single `HANDOFF-READY` reply. The transcript is on the other machine and was not available here.
* **Z2, "not confirmed on 2.1.332":** the design's list omitted these facts, but they were looked up. `session.start`, its `surface` field, `$.plugin.root` and `$.fs.read` are in this build's type definitions. None has been seen in a live session.
* **C3, "if a reload does not fire `session.start`":** the authoring notes that ship with this build say a reload runs `register` and `session.start` again. That is documentation, not a live observation.

### Text corrections already applied to the design

These correct facts or internal contradictions. None changes a decision.

1. The "what is reused" bullet now says no statement in `reducer.ts` changes and only the three marker lines are removed (Z8).
2. "Three files under `tests/e2e/`" is now "Four" (Z8).
3. The Problem now says the handoff was written twice, according to the reference (C1).
4. The answered-questions list gains one bullet: the four host facts the load line depends on, found in the type definitions, not yet seen live (Z2).

`design_draft.md` was not changed and is now behind the design.

### Proposed dispositions, with reasons

**Z1 and C2: accept, in Z1's form.** Add a bare live run straight after step 1, using the two fixture files, and record the Stop facts then. Step 5 keeps the full check. This is the smaller change: C2's reorder also moves the debug log work ahead of the audit, and the Stop facts (compaction happens, the ask is sent, the turn end is seen) are visible on the CLI through the banner and toasts without it. Cost to the author: one extra manual run of 5 to 10 minutes.

**Z2: contest the main point.** The author asked for the version in the load line (decision D17). A constant would be a second copy of the version, and whether a test can read `plugin.json` to pin the two together is not known. The load line sits in its own error guard, so a failed read costs one log line and nothing else. The four facts go into `docs/host-facts.md` as rows to confirm in the first live run.

**C1: accept the cheap parts.**

* Name the log helper as the place a second sink would go if Desktop has no debug file.
* Move "how does Desktop turn the debug log on" from after the build to a documentation lookup before step 3. A lookup needs no Desktop session.
* Add to the after-the-build line: before a new Desktop run, read the old Desktop session's transcript with the checker if it is still on the other machine.
* Not accepted: a second input mode for the checker now. It waits until the Desktop transcript has been seen.

**Z3: decline.** The three listed causes are the known ones. The Desktop failure may be none of them, and the state before and after each event is what would show an unknown cause. The cost is test rows for a pure formatter.

**Z4: accept.** The new compact result line replaces the existing rejection line, and `docs/deviations.md` records it.

**Z5 and C3: accept the timer id, contest the lazy load line.** State the id's reason: a timer set before a reload may fire after it. Capture the id when a timer is set and log it when the timer fires. Keep the `session.start` hook, because the authoring notes say a reload fires it.

**Z6: accept.** Replace the field list in the Technical Plan with one sentence pointing to item 11, and keep the sample line there in place of the duplicate pseudocode.

**Z7: decline.** Step 2 of the build is where the skill gets edited, entry by entry. This script is about ten lines and checks after each edit that the reply lines and file names the code depends on are still there. Folding it into the end-to-end checker would tie a quick check to a manual run.

**Z9: accept.** Copy the probe checklist rows and the eleven candidates into the design by name, one line each.

## Applied after the author's decision

The author chose to apply the proposed dispositions, with one change: Z2 is accepted in the reviewer's form. The version is a constant in `constants.ts`, and `tests/check-skill.mjs` fails if it differs from `plugin.json`. The plugin no longer reads its manifest at start, so `$.plugin.root` and `$.fs.read` are not used. The reason for the change: one suspected Desktop cause is that the plugin cannot see files there, and the load line should not depend on the same file access.

Applied to the design:

* **Z1, C2:** build step 1 now ends with a first live run; the checklist rows it must record are marked "first run". Step 5 keeps the full run.
* **Z2:** version constant, as above.
* **C1:** the Desktop debug-log question is looked up before step 3; the log helper is named as the place for a second output; the Desktop diagnosis starts with the old session's transcript.
* **Z4:** the compact result line replaces the existing rejection line.
* **Z5, C3:** the id's reason is stated, and a timer's fired line carries the id captured when it was set. The `session.start` hook stays.
* **Z6:** the field list moved from the Technical Plan to item 11; the `dispatch` pseudocode was removed.
* **Z9:** the host checklist is now in item 16 and the eleven skill candidates in item 17.

Declined, recorded as accepted trade-offs: Z3 and Z7.

The design is now 604 lines. The implementation plan starts at line 349.
