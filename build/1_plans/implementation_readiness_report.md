# Stage 9: Implementation Readiness Test

* **Target:** `build/1_plans/auto-compact-rebuild-design.md`, the Detailed Implementation Plan, lines 404 to 667 as the file stood before this stage
* **Date:** 2026-11-29
* **Reviewers:** `egm-implementation-readiness`, `egm-codebase-details` and `egm-style`, all completed, on Opus 5.5 at high effort, each in a fresh context. Direct dispatch, no synthesizer.
* **Context given:** the reference, the skill and the two recovered source files to the first two reviewers. The style reviewer read the design only.
* **Standard:** `implementation-readiness-standard` for the first two reviewers; none for style.
* **Usage reported:** 139,604 tokens (readiness), 138,514 (codebase details), 51,046 (style).

## Result

No blockers. The readiness reviewer's verdict was "not ready": the plan left real decisions to the implementer in the extended hold, the debug-line format and the end-to-end checker.

| Reviewer | Major | Nit |
|---|---|---|
| Implementation readiness (R) | 10 | 10 |
| Codebase details (C) | 12 | 10 |
| Style (S) | 13 | 12 |

The 67 raw findings overlap heavily. They are grouped below into 31 issues. Of these, 28 are fixed in the design, one was escalated to the author and is resolved, one is contested in part, and one is declined.

This was the first review of the narrowed hold. Neither code reviewer found a state in which the change traps a message. Both found that the plan did not say enough to build it safely.

The codebase details reviewer confirmed most citations: ref L424, L447-463, L462, L695, L697, L860, L1282, A.1 to A.12, B.1 and B.2, sections 1.15, 2.5 and 2.15, skill L59 and L66, `register.ts` L79, the three `UNSURE` lines and the three cut-off comments, and the count of 58 photographs.

## Findings

Source ids: R1 to R20 are the readiness reviewer's numbers; C-A1 to C-D3 the codebase reviewer's; S-M1 to S-N12 the style reviewer's.

### The extended hold

**H1 (Major): the `compact.called` dispatch arrived two build steps late.** *R1, C-A1, S-M1.*
Step 1 created the reducer with the new step value, but the adapter as a "plain copy". The dispatch was listed among the debug calls of step 3. Until then nothing would move the step to `calling`, so the first live run would hold messages through the compaction itself, the opposite of the ruling. The type-check cannot catch this.

**H2 (Major): the plan did not name every place that changes.** *R4, C-A2.*
Missing: the event's shape, the case in the `reduce` switch, the new handler and its guard, the exact hold expression, and whether the new case needs a turn id. The `reduce` switch has a default that returns the state unchanged, so a missing case compiles and fails silently.

**H3 (Major): the hold after a refused call is ambiguous.** *R3, C-A4.*
After a refusal the step is `rejected` and nothing is held. At the next main-agent `answer` turn end the reducer sets the step back to `scheduled` for a 1-second retry wait. Under the rule as coded, messages are held again in that wait. The author's ruling says nothing is held "while a refused call waits to be retried", which can be read either way.

**H4 (Major): messages can arrive out of order.** *R2.*
Message A is held in the wait. Message B, typed after the call is made, is not held; the host queues it. A is replayed only when the compact result arrives, so B can reach the model before A. The reviewer says the original never had this, because A was never held, and proposes holding in `calling` and `rejected` whenever something is already held.

**H5 (Nit): an instruction with no target.** *R5, C-A3.*
"Wherever the recovered code treats `scheduled` as a compaction on its way" sends the implementer to look for code that does not exist. Nothing reads `scheduled`.

**H6 (Major): the hold tests were not specified.** *R6, R7, C-C4, S-M11, S-M12.*
The reducer hold rows cited ref 1.10, which describes the original. The adapter test list could be counted as 10, 12 or 13 tests, and four of them cannot take their expected result from ref 2.5. The last test needs a compact call that is still pending when the message is submitted.

**H7 (Nit): the hold now also covers a handoff run by hand.** *C-A5.*

**H8 (Nit): a plugin reload throws held messages away with no toast.** *R8.* Pre-existing; the extension widens the window.

### The debug log

**D1 (Major): the example line contradicted the reducer.** *C-B1, R10, S-M9.*
Three fields were wrong (effects, step, ask outstanding), and it was unclear whether a field shows the state before or after the event. The tests are written from this line.

**D2 (Major): the line format was undecided.** *R9, C-B3, C-B7, S-M7, S-M8.*
No keys for the load line or the six adapter kinds, no quoting rule for values with spaces, no value for an absent field, six state fields missing, and no statement of which function reads the markers.

**D3 (Major): the near-miss flag was not defined.** *C-B6, R9.*

**D4 (Major): the handoff path was logged nowhere**, though the design says it is the one path logged. *C-B2.*

**D5 (Major): the prompt-box line could report a false pass.** *C-B5.*
The recovered code ignores the host's `isFilled` result, so "emptied" could be logged when the box was not emptied.

**D6 (Major): the timer-fired lines were placed where the captured id is not available.** *C-B4, R15.*

**D7 (Nit): the "called" adapter line duplicated the `compact.called` event line.** *C-D1, R16.*

**D8 (Major): the debug-line tests covered one of three functions.** *S-M10.*

**D9 (Nit): small undecided details.** *C-B8, R15, R17, S-N5, S-N6.* The id generator, the name of the version constant, two names for the id, and an unexplained `fail`.

### Build order and host facts

**B1 (Major): two files were in no build step.** *R12, S-M2.* `tests/check-skill.mjs` and the marketplace file.

**B2 (Major): step 5 did not finish the live checks, and the extra run was planned in one place and optional in another.** *S-M3, S-M5.*

**B3 (Major): the "not exercised" list was wrong.** *R13, C-C1, S-M4.*
It named forced-run parts of rows 4 and 10, which have none. It left out `/auto-compact:now`, "refusal inside a command", the args field, "rejected during a turn", "the skip result", the host's own auto-compact point and row 26. Rows 18 and 20 had no stated way to be observed.

**B4 (Nit): steps 2 and 6 named no check.** *S-N2.*

### Other files

**F1 (Major): `check.mjs` had no inputs and no pass rule per condition.** *R11.*

**F2 (Nit): wrong counts.** *R18, C-C2, C-C3.* "Four Markdown files" under `build/` is nine. "Two constants" in A.8 is four.

**F3 (Nit): the deviations list was incomplete and two entries used undefined terms.** *C-C6, S-N7.*

**F4 (Nit): a job `check.mjs` was not given.** *C-C5, S-N3.* The Desktop diagnosis note relied on it counting asks in an old transcript.

**F5 (Nit): test helpers and cases from the original were not named.** *C-D2, C-D3, R20.* The four helpers, the "colons in rules" marker case, and two cancel cases.

**F6 (Nit): the skill check did not name the exact text it looks for.** *R19.*

**F7 (Nit): the recovered files under `build/` may be picked up by the type-check.** *C, unverified.*

### Wording

**W1 (Major): "pointer line" was used with a second meaning in audit candidates 2 and 3.** *S-M13.*

**W2 (Major): three sets of words for the send results.** *S-M6.*

**W3 (Nit): terms and paths.** *S-N1, S-N4, S-N8, S-N9, S-N10, S-N11, S-N12.* "Checklist" meaning two files, "cut-off comments", "record" with two meanings, audit candidates 7 and 9 not actionable as written, an undefined constant name, short paths in headings, two citation forms, a wrong statement in the Verification Plan, and the README list.

**W4 (Nit): the footer "Drafted with EGM" carries no information.** *S-N12.*

## Main session notes

These are the main session's checks and actions. They are not reviewer output.

The main session read the code behind H1 to H5, D1, D5 and D6 (`reducer.ts` L16, L26-39, L108-135, L160-207, L236-252, L318-358, L384-394, L416-432, L476-492, L514-548; `register.ts` L35-112, L152-170, L203-222, L283-320). Each of those findings is correct as to the code.

### Fixed in the design

Every issue except H3, H4 in part, and W4. The larger changes:

* **H1:** the dispatch is a behavior change made in step 1, separate from the debug calls. Step 1, item 10 and the list of what changes in `register.ts` say so.
* **H2, H5:** item 9 lists every place that changes, with the recovered line numbers, the hold expression as code, the handler `onCompactCalled` with its guard, and the statement that no existing read of the step changes. Item 10 says the compact call is made whatever the reducer did with the event.
* **H6:** item 20 lists the reducer rows for the extended hold, each citing the deviations entry. Item 23 is a numbered list of fourteen tests with the source of each. These are the same tests as the earlier "ten", counted one per entry (three Desktop causes, two commands, and two hold cases were each one item). Test 14 says how the pending compact call is set up.
* **H7, H8:** stated in the terms section; H8 is also a row in the risks table and a known limit in the README.
* **D1 to D9:** item 11 now has the format and quoting rule, a key table for the event line, the extra keys of a turn-end line, a corrected example, a key and an example for each adapter kind, and a definition of the near-miss flag. The "called" line is gone; the event line for `compact.called` takes its place in the cause table. The stat line carries the path. The box line carries the host's `isFilled` value. The fired lines are written inside the timer callbacks. The version constant is `PLUGIN_VERSION`.
* **B1 to B4:** item 24 is created in step 1 and item 27 in step 7. The extra run is part of step 5 and is not a pass condition. The "not exercised" list is rewritten. Rows 18 and 20 are observed by a question the checklist has the author ask after the compaction.
* **F1:** `check.mjs` takes three paths and has eight numbered conditions, each with its pass rule, and the fixed test message is given.
* **A risk added:** a missing `compact.called` case fails silently; a reducer row and adapter test 14 guard it.

Choices the main session made while fixing, which the author may want to reverse:

* **The near-miss rule (D3).** The flag is 1 when the reply contains a marker word, in any letter case and anywhere in the text, and the parser found no marker of that kind. A `NOT-NOW` beside a found `HANDOFF-READY` is not counted, because the parser drops it on purpose (ref L880).
* **Free-text values (D2)** are written with `JSON.stringify`.
* **`/auto-compact:now` (B3)** was first left out of the manual run, to keep the run short. The author questioned that on 2026-11-29 and the main session reversed it: the command needs no refill of the session, so it adds a few minutes, and without it the command's first live use would be in a working session. The checklist now runs it once with a focus text, and `check.mjs` has a ninth condition for it.
* **The 0 ms timers (D6)** are not logged. The design text that said "each timer" now says the countdown timer and the compact timer.

### H3: escalated to the author, resolved

The ruling could be read two ways, and the two readings differ in behavior, so the author decided.

* **Hold in the retry wait too.** No extra code: the step is `scheduled`, so the rule already applies. The exit is the same 1-second timer as the first wait. A message typed there is kept out of the session until after the compaction.
* **Do not hold after a refusal.** One more clause in the condition (`rejections === 0`). A message typed in the retry wait starts a turn, the retried call is refused again, and that uses up one of the three refusals a run is allowed.

The author chose the first on 2026-11-29: the retry wait holds like the first wait. Applied to Goal 2, the "Held messages" term, item 9 and the hold rows of item 20.

### H4: contested in part

The reviewer's sequence is real. Its claim that the original did not have it is wrong. In the original a message held over the ask turn was also replayed only after the compact result, while a message typed during the compaction was queued by the host. The two could already arrive in either order. The extension adds about one second to the time in which a message can be held; it does not add the property.

The reviewer's proposed fix is declined. Holding in `calling` and `rejected` whenever something is held brings back the case stage 8 found: a compact call that never returns would hold every later message until a pause. The author ruled that out when narrowing the hold.

Applied: the property is stated in the terms section, is a row in the risks table, and is a known limit in the README. What the host does with the two messages has not been observed on 2.1.332.

### W4: declined

The footer comes from the EGM template and is one line.

## Not checked

* Host behavior of any kind. No reviewer could run a command.
* Whether the test runner's stand-in host can keep a promise pending or move timers forward. Tests 13 and 14 depend on it; the plan says the author rules if it cannot.
* Whether the host's type-check configuration includes the recovered files under `build/` (F7). The plan now has a fallback.
* The photographs against the transcribed code.
* The names of the internal constants in ref A.8; item 13 now says "its constants" without a count.

The design is now 811 lines. The implementation plan starts at line 407.
