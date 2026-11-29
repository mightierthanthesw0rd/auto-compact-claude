# Stage 8: Intermediate Zoom Out Review

* **Target:** `build/1_plans/auto-compact-rebuild-design.md`, full file, 662 lines, as it stood after the stage 7 fixes
* **Date:** 2026-11-29
* **Reviewer:** `egm-zoom-out` (completed), Opus 5.5 at high effort, fresh context
* **Context given:** the reference, the skill, the two recovered source files, and the stage 5 report
* **Usage reported:** 83,894 tokens
* **Task:** audit what was added since stage 5, and confirm the stage 5 fixes are in the document

## Result

No blockers, two majors and four nits. Both majors come from changes made in stage 7.

Every fix the stage 5 report says was applied is in the document (Z1, C2, Z2, C1, Z4, Z5, C3, Z6, Z8 and Z9).

The reviewer passed most of the additions: each extra debug line feeds a cause in the table or a pass condition, the new adapter tests answer a real risk, and the checklist rows were already accepted.

## Findings

### 1 (Major): The extended hold can trap every typed message

*Scope: Goal 2 (L55-61); Terms, Held messages (L203); Risks and Mitigations (L380-398); items 9, 16, 23; Non-Goals (L77); Alternatives D and I.*

**There is no way out of the compacting phase if nothing happens.** Two exits from that phase wait for something outside the plugin:

* A refused compact call waits for the next main-agent turn end with the reason `answer` (`reducer.ts` L196-201). A turn end with any other reason is filtered out first (L177).
* A compact call that never returns waits forever. That is the third Desktop cause.

In the original, the user's next message started a turn, and that turn's end retried the compaction. With the extension, that message is held, so no turn starts. Every later plain message is held too. The session is stuck until `/auto-compact:pause`, or until `/clear`, which throws the held text away. The risks table does not mention this.

**It rests on a host fact the plan will probably never observe.** The hold needs the host to honour a drop when no turn is running (checklist row 26). The original never dropped a message outside a turn. Goal 2 itself says the window is too short to hit by hand, yet row 26 is not on the not-exercised list. An adapter test against a stand-in host cannot show a host fact, so "is shown by an adapter test" overstates it.

**It does not meet the design's own bar for changes.** Alternative D turns down reducer fixes because none blocks daily use, and Alternative I rejects new runtime behavior. The extension is justified only by the author's ruling.

**Its premise has no source.** Nothing cited shows that a message typed in the gap was answered as a normal turn. The reference says "During COMPACTING the host queues messages Alden types" (ref L184), and the original's banner reads "messages will queue".

Reviewer's proposals, in order of preference:

1. Drop the extension and record the gap as a known limit.
2. If it is kept, hold only until the compact call is made, release held messages on a refusal, add the trapped case to the risks table, and put row 26 on the not-exercised list.

### 2 (Major): "Pause first" stops working after every reload

*Scope: Risks and Mitigations row 1 (L384); Safety of other sessions (L377); README (L644); step 7 (L416).*

A pause lives only in the plugin's memory. Every load resets the state (`register.ts` L285), and the daily route reloads the plugin after each edit. A pause also does not carry into a new session. So the manual step is undone in exactly the sessions it is meant to protect. The step 7 lookup has no stated consequence, though switching the plugin off for the project is the real fix.

### 3 (Nit): The terms section restates reducer behavior in detail

*Scope: L191-203.*

The bullets on mode, the compaction step, the counters and the release list are a second description of behavior the design keeps. The tests are written from the reference, not from this section, so it can drift. `h` is defined twice. L240-242 name call sites, which is the kind of detail finding Z6 removed.

### 4 (Nit): "Host Facts Looked Up" mostly repeats facts stated elsewhere

*Scope: L87-97.*

Five of its bullets appear again in the Technical Plan or the checklist. The "bypassed by" line now appears four times. The reviewer proposes marking the checklist rows as "documentation only" and deleting the section.

### 5 (Nit): Several rows in the risks table are not risks of this design

*Scope: L391, L392, L395, L397, L398.*

Held messages lost on `/clear`, the scratchpad cleared by a reboot, `node` on PATH, the TypeScript install and the `~~~` fence are limits kept from the original or accepted trade-offs. They lengthen the table without changing a decision, while the trapped-message risk is missing.

### 6 (Nit): Turn-end data is logged twice

*Scope: L242, L475, L491.*

The new line at the top of the turn-end hook and the event line both carry the reason, the agent id and the reply's length.

## Main session notes

These are the main session's checks and proposals. They are not reviewer output.

### Finding 1: confirmed, and it corrects something the main session told the author

The main session checked the code and the reference.

* **The trap is real.** `reducer.ts` retries a refused compaction only at a main-agent `answer` turn end (step 3a). With every plain message held during the compacting phase, the user cannot start that turn. If the turn that caused the refusal ends as aborted or with an error, or the compact call never returns, the session holds every typed message until `/auto-compact:pause` or `/clear`.
* **The premise was stated with more confidence than the evidence allows.** When the author chose the extension, the main session said a message typed in the gap "is answered as a normal turn, and compaction happens right after that turn". That was inferred from the code path for a refused compact call. The reference says the host itself queues messages during the compacting phase (ref L184). Neither has been seen on build 2.1.332. If the host queues the message, the gap the extension closes may not exist.
* **The estimate of "about three lines" was too low.** A safe version must not hold while a refusal is waiting for a turn end, and must have an exit when the compact call does not return. The reducer cannot tell "timer pending" from "call in flight" without a new state value.

**Category: ESCALATE.** The extension is the author's ruling, so only the author can change it. Proposal:

1. Take the extension out of the main build and state the gap as a known limit.
2. In the full manual run, observe the gap once. The 1-second delay is a constant, so it can be raised to about 10 seconds for that one run in the throwaway folder. Type a message in the gap and record what the host does with it.
3. Decide on the extension from that evidence. If it is still wanted, it is its own change after the build passes, limited so that a waiting refusal never holds messages.

### Finding 2: fixed

The CLI on this machine has the flag: `claude plugin disable [plugin] --scope user|project|local`. The design now makes switching the plugin off for this repository the main mitigation, with the pause as the fallback, and says a pause must be repeated after each reload and each new session. Changed: risks row 1, the safety requirement, build step 7 and the README item. Whether a local-scope disable overrides a user-level install has not been tried; step 7 confirms it.

### Findings 3 to 6: declined, recorded as accepted trade-offs

* **3:** the comprehension reviewer in stage 6 could not follow the design without these definitions. The two reviewers pull in opposite directions, and a design a fresh reader cannot follow is the worse outcome.
* **4:** the structural reviewer in stage 7 asked for answered questions to have their own heading. The repetition is real and small.
* **5:** the feature-spec standard asks for security and failure risks to be named with their mitigations, and the design critic listed these rows as missing. The trapped-message row is added if the extension is kept.
* **6:** the first line exists for the case where the event line is never written. Removing the three fields from the event line would save a few characters per line.

## Resolution

The author decided on 2026-11-29 to keep the hold extension in the main build in a narrowed form:

* A plain message is held only from the handoff reply until the plugin makes the compact call. That covers the file check and the 1-second timer.
* Once the call is made, or while a refused call waits to be retried, nothing is held. Both stuck cases in finding 1 are gone, because in each the user's next message goes through as in the original.
* If the host does not honour a drop when no turn is running, the message goes through as in the original.
* One stuck case remains and is in the risks table: the host never answers the file check or never fires the timer. `/auto-compact:pause` ends it and releases the held messages. The author chose not to add a time limit for it.
* Cost: about ten lines in the reducer (a new step value `calling`, a new event `compact.called`, one more case in the hold condition) and one line in the adapter.
* One extra manual run with the delay raised to 10 seconds observes the wait. It is not a pass condition.

Applied to the design: the Overview, Goal 2, CUJ 2, the terms section, the Tests section, three rows of the risks table, and items 9, 10, 16, 23, 25 and 26.

This design has not been reviewed. Stage 9 is the first review of it.
