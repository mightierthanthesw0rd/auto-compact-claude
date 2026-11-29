# Auto-compact Rebuild Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the auto-compact Claude Code plugin at this repository's root from the recovered sources. Add the host re-check, tests written from the reference, a debug log and the skill audit. Extend the hold on typed messages to cover the wait before the compact call.

**Architecture:** A pure reducer (`hooks/lib/reducer.ts`) makes every decision. A thin adapter (`hooks/register.ts`) turns host events into reducer events and runs the effects the reducer returns. A separate Node command hook prints the pointer lines after a compaction. The handoff skill writes the handoff file. Debug lines are built by a new pure module, `hooks/lib/debug-line.ts`, and written by the adapter.

**Tech Stack:** TypeScript loaded directly by the Claude Code host (build 2.1.332). The test runner is `claude plugin test` with `test` and `expect` from `claude-code/testing`. `tsc` is installed globally, for the type-check only. Node 24 runs the `.mjs` scripts. No npm dependencies.

**Spec:** `build/1_plans/auto-compact-rebuild-design.md` (called "the design" here; "item N" means its Detailed Implementation Plan item N). The design cites the reference as "ref": `build/0_xfer_photos/BEHAVIOR-AND-IMPLEMENTATION.md`.

---

## Global Constraints

- **Do not read these files, and do not point any subagent at them:** `build/1_plans/design_draft.md`, `build/1_plans/concepts_brief.md`, and the five `build/1_plans/*_report.md` files. They are stale or superseded.
- **Never load the plugin in the building session or in any subagent.** No `/reload-plugins`, no `--plugin-dir` and no install from this session. The author does every manual run in a separate terminal, in a throwaway folder under `/private/tmp/`. A real `HANDOFF-READY` line in a session that has the plugin loaded will compact that session.
- **Nothing under `build/` is edited or moved.** The only new file there is this plan.
- **Source precedence (design, "Which source wins"):** host 2.1.332 > the recovered code > the reference's prose > the reference's case table (ref 1.18). The rule for the recovered code has one condition: a failing test is first compared with the photograph in `build/0_xfer_photos/ts files/`. If the photograph shows a transcription error, the code is corrected to match it and the correction is recorded.
- **The recovered code is a guide, not a fixed text (the author's ruling, 2026-11-29).** The goal is a working auto-compaction mechanism with the right outcomes. `reducer.ts`, `register.ts` and the other recovered files are changed wherever that makes the mechanism work correctly: transcription slips, fixes the host's types require, and bugs a test exposes. Each change is its own commit with a `docs/deviations.md` entry. A change to behavior the design specifies on purpose (for example the extended hold) goes to the author first.
- **Rulings belong to the author.** This plan overrides SDD's "rulings, not stalls" rule. Each checkpoint marked **STOP** below is a hard stop: the controller does not continue until the author answers in chat. Also stop on a host-facts *stop* that changes what the compact call, the plugin's own message sending, the turn-end event or the SessionStart hook input means. A failing test from the reference is resolved by the controller (see below); only a genuine behavior choice goes to the author. Design questions go to the peer session `ac-plan-sesh`, which wrote the design. Questions the author must rule on go to the author.
- **Questions to the author are asked in plain chat text, not in pop-up dialogs.** Each question explains the choice and gives the controller's pick.
- **Branch and workspace:** all work is on branch `rebuild`, created from `main`, in the main checkout. No git worktree is used, because the photographs are gitignored and a worktree would not have them. Daily use reads this folder in place, so `rebuild` stays checked out until the author merges it.
- **Commit messages:** no `Co-Authored-By` line and no other attribution line (the author's ruling, 2026-11-29). This applies to every subagent's commits.
- **Debug lines never contain user-message or model-reply text.** The handoff path is the only file path they contain.
- **Fence rule:** a marker is ignored inside a fence of three backticks. A `~~~` fence is not recognised; this is a known limit.
- **Plugin name** `auto-compact`, **version** `0.1.0`. Defaults: soft 150000, hard 300000, retryTurns 3, retryMinutes 5, countdownSeconds 5. End-to-end thresholds: 30000 and 60000, under the key `auto-compact@inline`.
- **Verification commands** (run from the repository root): `tsc -p .` must give no errors. `claude plugin validate . --strict` must give no errors and no warnings. `claude plugin test .` must pass. `node tests/check-skill.mjs` must exit 0.

## Rules for the tests written from the reference (Tasks 9 to 13)

- Every expected value comes from the reference. Each test row cites the reference line or section it was written from, in a comment such as `// ref L208` or `// ref 1.10`.
- The test writer gets `hooks/lib/reducer.ts` **L1-54** (the types Mode, Phase, Config, State, Event and Effect), plus the exported signatures: `reduce(state, event, cfg) → { state, effects }`, `initialState()`, `normalizeConfig(raw)` and `first60(text)`. It gets nothing past L54 and is told not to open the rest of the file. A writer who has seen the function bodies tends to copy expected values from them. The same rule applies to `markers.ts` and `inject-format.mjs`: the writer gets their exports and signatures, never their bodies.
- **Exception: the extended-hold rows.** The reference describes the original, so these rows cite the extended-hold entry in `docs/deviations.md`, and their expected values come from item 9.
- **A failing row is not fixed by the implementer.** The implementer commits the test as written and reports the failure. The controller decides whether the code or the test is wrong by the outcome the design wants, sending a photo check (see "Model assignment") when a transcription slip is likely. The fix is its own commit, with a `docs/deviations.md` entry. Only a failure where the sources disagree on intended behavior goes to the author.

## Model assignment

The design has three kinds of work, and each gets a different model:

- **Copying.** The Appendix A files are copied word for word. The runtime text is pinned in Appendix B.
- **Small, fully specified edits to recovered code.** These are the extended hold and the debug calls.
- **Writing tests from prose.** The expected values come from 1,369 lines of reference, with no code to lean on.

Haiku 5.5 does the copying and the exact-text work. Opus 5.5 does the work where a plausible-looking mistake is likely and expensive. That means expected values for the three most tangled parts of the state machine, triage of type errors in recovered code, async wiring inside the adapter, and adapter tests against an unseen test kit. Sonnet 5.5 does everything else. Task reviewers run on Sonnet. The SDD skill sets Sonnet as the floor for reviewers. The exceptions are the two tasks that edit recovered code, whose reviewers run on Opus, because the failure there is a reordered or extra statement that a diff makes easy to miss. The final whole-branch review runs on Opus, as SDD requires.

| # | Task | Design step | Implementer | Reviewer | Why this model |
|---|---|---|---|---|---|
| 1 | Scaffold: copy the verbatim files, `check-skill.mjs`, fixtures | 1 | **Haiku** | Sonnet | Word-for-word copies from Appendix A, plus two small scripts whose behavior the design spells out |
| 2 | Recovered reducer and adapter, with the extended hold | 1 | **Sonnet** | **Opus** | The edits are pinned to line numbers, so no design judgement is needed. They do require understanding a 632-line state machine and keeping every other statement untouched. A diff against the recovered file checks this |
| — | **STOP A**: the author loads the plugin once, so the host writes its types | 1 | author | — | — |
| 3 | Static check, triage, opening `docs/` records | 1 | **Opus** | Sonnet | Each type error must be classified correctly, as a transcription error (check the photograph), a host change (stop or adapt) or a config issue. A wrong call silently edits the recovered code or misses a stop |
| — | **STOP B**: first live run by the author | 1 | author | — | — |
| 4 | Record the first-run host facts | 1 | **Sonnet** | Sonnet | Reads the host debug file and the transcript against the listed rows. The outcome rules are spelled out |
| — | **STOP C**: the author reviews the host facts; any *stop* outcome ends the build here | 1 | author | — | — |
| 5 | Skill audit proposal list | 2 | **ac-plan-sesh** (peer session, on its current model) | Sonnet | The author's ruling of 2026-11-29. ac-plan-sesh holds the trial evidence the 14 candidates came from, which a fresh subagent would not have. The author rules on every entry |
| — | **STOP D**: the author approves or rejects each entry | 2 | author | — | — |
| 6 | Apply the approved audit entries | 2 | **Haiku** | Sonnet | The exact new text is already written in the audit file. One commit per entry |
| 7 | `debug-line.ts`, test-first | 3 | **Sonnet** | Sonnet | New code with a fully pinned format. The near-miss rule takes care but is bounded |
| 8 | Debug calls in `register.ts` | 3 | **Opus** | **Opus** | About nine touch points in recovered async code. Each must keep the effect order, capture the load id in timer callbacks, and never reach `fail`. Ordering errors pass a type-check |
| 9 | Shared marker table, and the marker and pointer-line tests | 4 | **Sonnet** | Sonnet | Table tests from ref 1.8 and 1.15. The two parsers differ on purpose |
| 10 | Reducer gate and cancel tests | 4 | **Sonnet** | Sonnet | Boundary and cancel cases, with clear reference rows |
| 11 | Reducer ask tests | 4 | **Opus** | Sonnet | The largest area: forced mode, failed attempts, backoff by turns and minutes, refused asks. Expected values come from prose, and an error costs the author a ruling or hides a real bug |
| 12 | Reducer compact tests | 4 | **Opus** | Sonnet | Forced fallback, two failure counters, auto-pause and `returnToPaused`. These interact across runs |
| 13 | Reducer hold tests, including the extended hold | 4 | **Opus** | Sonnet | The one changed behavior, plus release ordering ("after the run's own toast") across about a dozen release points |
| 14 | Ask text tests | 4 | **Haiku** | Sonnet | Exact-string comparison with B.1 and B.2, as amended in Task 6 |
| 15 | End-to-end checklist and checker | 5 | **Sonnet** | Sonnet | The checker parses two log formats, against nine pinned conditions |
| — | **STOP E**: the full manual run and the extra 10-second run, by the author | 5 | author | — | — |
| 16 | Record the remaining host facts | 5 | **Sonnet** | Sonnet | Same as Task 4 |
| 17 | Adapter tests | 6 | **Opus** | Sonnet | Fourteen tests against a stand-in host whose shape is known only from Task 3's notes. They need pending promises, timers moved forward and debug-call fault injection |
| 18 | README and marketplace file | 6–7 | **Haiku** | Sonnet | The design lists the content |
| — | **STOP F**: install, disable for this repository, confirm | 7 | controller + author | — | — |
| — | Final whole-branch review | — | — | **Opus** | Required by SDD |
| — | Photo checks (one per failing reference test, as needed) | 4, 6 | **Sonnet** | — | Read one photograph and compare it with one line of code. Sonnet's vision is enough for this; Haiku's is weaker |
| — | Look up how Desktop turns on its debug log (before Task 7) | 3 | **Haiku**, using the claude-code-guide agent | — | A lookup in the documentation |

The split: Opus 6, Sonnet 8, Haiku 4.

**Rough cost, padded, at API rates:**

| Work | Estimate |
|---|---|
| Opus implementers | about $4–8 each, $25–50 in all |
| Sonnet implementers | about $1–3 each, $8–25 |
| Haiku implementers | under $1 in all |
| 18 task reviews | $15–30 |
| Final review | $5–10 |
| Photo checks and fix-ups | $3–10 |
| **Total for subagents** | **about $55–125** |

Not included: this controller session on Opus, and re-review loops beyond the first.

---

## Review Focus

Five inputs the design implies but no task's tests would otherwise exercise, most likely to bite first. Each has a test added to the task that owns it.

1. **Options written as numeric strings in settings** (`"softThreshold": "150000"`). The expected behavior is the default value, as ref 2.17 says. Without a test, a host that turns numbers into strings would change the threshold silently. Test in Task 10: `normalizeConfig({ softThreshold: '150000' }).softThreshold === 150000` (the default). Test in Task 7: the load line shows the effective value.
2. **A handoff path with a space in it.** The scratchpad sits under the user's temporary folder, and some folder names contain spaces. The path rule must still accept it, and the debug line must keep it as one value. Tests: Task 9 adds a marker-table row for `HANDOFF-READY: /private/tmp/a b/auto-compact/handoff.md (3 lines)`, valid for both parsers. Task 7 adds the quoted-path row.
3. **Several messages held in one run.** They must be replayed once, as one message, in the order typed, joined by a blank line (ref 1.10). Test in Task 13: three plain messages held over the ask turn, then a success, gives exactly one `submitUser` whose text is `a\n\nb\n\nc`.
4. **A debug file that holds other plugins' lines and two load ids** (a reload during the run). The checker must read only `auto-compact` `dbg` lines, and must not mix runs from two loads. Test in Task 15: the fixture log contains a foreign plugin's line and a second `load=1` line, and `check.mjs` still passes on the first load's run.
5. **`check-skill.mjs` run from another folder.** It must resolve its paths from its own location, not from the current folder. Test in Task 1: `(cd /tmp && node <repo>/tests/check-skill.mjs)` exits 0.

---

## Phase 1: Scaffold, static check, first live run (design step 1)

### Task 0 (controller, no subagent): Branch and workspace

- [ ] `git checkout -b rebuild`. Expected: `git branch --show-current` prints `rebuild`.
- [ ] Run SDD's `scripts/sdd-workspace` with this plan. Create the ledger.

### Task 1: Scaffold the verbatim files [Haiku]

**Files:**
- Modify: `.gitignore`: add the two lines `tsconfig.json` and `.claude-plugin/types/`. The existing three lines stay.
- Create from the reference's Appendix A, copying the contents between the four-backtick fences without the fences themselves:

  | Path | Source |
  |---|---|
  | `.claude-plugin/plugin.json` | A.1 |
  | `types/index.d.ts` | A.2 |
  | `hooks/hooks.json` | A.3 |
  | `hooks/lib/constants.ts` | A.4, plus one appended line |
  | `hooks/lib/ask.ts` | A.5 |
  | `hooks/lib/markers.ts` | A.6 |
  | `hooks/inject-hook.mjs` | A.7 |
  | `hooks/lib/inject-format.mjs` | A.8 |
  | `commands/now.md` and `commands/pause.md` | A.9 |

  The line appended to `constants.ts` is `export const PLUGIN_VERSION = '0.1.0'`.
- Create `skills/handoff/SKILL.md`, a byte-for-byte copy of `build/0_xfer_photos/handoff-SKILL.md`. Use `cp`, not retyping.
- Create `tsconfig.json`, which is not committed: `{ "extends": "./.claude-plugin/types/tsconfig.json", "exclude": ["build"] }`.
- Create `tests/check-skill.mjs` (item 24).
- Create `tests/e2e/make-fixtures.sh` and `tests/e2e/settings.json` (item 25; `settings.json` is A.12).

**Interfaces:**
- Produces: the module exports later tasks import: `constants.ts`, `ASK_TAG`, `COMPACT_DELAY_MS`, `LOOP_GUARD_TOKENS`, `PLUGIN_VERSION`, …; `markers.ts`, `parseMarkers` and `isHandoffPath`; `ask.ts`, `buildAsk` and `buildCompactInstructions`; `inject-format.mjs`, `findHandoffPath`, `injectionFor`, `buildInjection` and `errorNote`.
- `node tests/check-skill.mjs` takes no arguments. It resolves the repository root from `import.meta.url`. On success it prints `check-skill: ok` and exits 0. On failure it prints one line per missing item and exits 1.

- [ ] **Step 1:** `npm install -g typescript`. Expected: `tsc --version` prints a version.
- [ ] **Step 2:** Copy the files listed above. Check that the fence tests in `markers.ts` and `inject-format.mjs` read `startsWith('```')`, three backticks, as A.6 and A.8 transcribe them.
- [ ] **Step 3:** Write `check-skill.mjs`. It fails unless all of these hold:
  - `SKILL.md` contains `name: handoff` in its front matter;
  - `SKILL.md` contains `HANDOFF-READY:`, `NOT-NOW:`, `MEMORY-WRITTEN:`, `auto-compact`, `handoff.md`, `session-rules.md` and `handoff.prev1.md`;
  - `PLUGIN_VERSION` in `constants.ts` equals `version` in `plugin.json`.
- [ ] **Step 4: Verify.**
  - `node tests/check-skill.mjs` → `check-skill: ok`.
  - `(cd /tmp && node "$PWD/tests/check-skill.mjs")`, with `$PWD` expanded before the `cd` → exit 0.
  - Negative check: copy `tests/check-skill.mjs`, `skills/`, `hooks/lib/constants.ts` and `.claude-plugin/plugin.json` into a scratch folder with the same layout, delete `NOT-NOW:` from that copy of `SKILL.md`, and run the copy → exit 1, naming `NOT-NOW:`.
  - `cmp skills/handoff/SKILL.md build/0_xfer_photos/handoff-SKILL.md` → no output.
  - `bash -n tests/e2e/make-fixtures.sh` → exit 0.
- [ ] **Step 5: Commit.** First commit the skill alone: `git add skills/handoff/SKILL.md && git commit -m "Copy handoff skill unchanged"`. Then commit the rest: `git add .gitignore .claude-plugin/plugin.json types hooks commands tests && git commit -m "Scaffold plugin from reference Appendix A"`.

### Task 2: Recovered reducer and adapter, with the extended hold [Sonnet; Opus review]

**Files:**
- Create `hooks/lib/reducer.ts`: `cp` from `build/0_xfer_photos/ts files/reducer.ts`, then make the edits in item 9.
- Create `hooks/register.ts`: `cp` from `build/0_xfer_photos/ts files/register.ts`, then make the Task 2 edits in item 10.

**Interfaces:**
- Produces: `State.compact: 'idle' | 'verifying' | 'scheduled' | 'calling' | 'rejected'`; an Event member `{ type: 'compact.called' }`; and `onCompactCalled(state: State): Result`. Its behavior: in `COMPACTING` with step `scheduled` the step becomes `calling`, with no effects. In every other state it returns the state unchanged, with no effects.
- The hold condition in `onPromptSubmit` is exactly the four-line block in item 9.

- [ ] **Step 1:** Copy both files. Delete reducer L18, L33 and L35, the `// UNSURE:` lines. Keep the cut-off comments at L19, L34 and L36 as they are.
- [ ] **Step 2:** Make the item 9 edits: the type, the Event member, the switch case, the `onCompactCalled` handler, the hold condition, and the comments at L23 and L479-481. Mark each with `// extended hold (docs/deviations.md)`.
- [ ] **Step 3:** In `compactNow` in `register.ts`, add `await dispatch($, { type: 'compact.called' })` inside the outer `try`, before the `$.session.compact` call. Update the comments at L175 and L315.
- [ ] **Step 4: Verify the diff.** Run `diff "build/0_xfer_photos/ts files/reducer.ts" hooks/lib/reducer.ts` and the same for `register.ts`. Expected: only the hunks named above. The reviewer gets this diff output.
- [ ] **Step 5: Verify that it parses.** Run `tsc --noEmit --skipLibCheck --target es2022 --module esnext --moduleResolution bundler hooks/lib/reducer.ts`. Expected: no errors, or only "Cannot find module 'claude-code'". The full type-check is Task 3.
- [ ] **Step 6: Commit.** `git add hooks/lib/reducer.ts hooks/register.ts && git commit -m "Add recovered reducer and adapter with extended hold"`.

### STOP A: the author loads the plugin once (about 2 minutes)

The controller prints these commands for the author to run **in a separate terminal**, and waits:

```bash
mkdir -p /private/tmp/ac-types && cd /private/tmp/ac-types
claude --plugin-dir /Users/apenn/git-projects/auto-compact/auto-compact-claude --debug-file /private/tmp/ac-types/load.log
# wait for the prompt, type nothing, then /exit
claude -p --plugin-dir /Users/apenn/git-projects/auto-compact/auto-compact-claude --debug-file /private/tmp/ac-types/p.log "say ok"   # host row 2: does -p load it?
```

Expected: `.claude-plugin/types/` now exists in the repository. If it does not, Task 3 uses the fallback described there.

### Task 3: Static check, triage, opening `docs/` records [Opus]

**Files:**
- Create `docs/host-facts.md`. It holds every row from item 16, each with the columns fact, seen, outcome (stop, adapt, record or not exercised) and when observed. It is stamped with `claude --version`. The static rows are filled in now. The rows the design lists as "not exercised" are marked so now.
- Create `docs/deviations.md` with the ten opening rulings listed in item 16. Each entry has: sources said, chosen, why, ruled by.
- Possibly modify: `tsconfig.json`; transcription fixes to `reducer.ts` or `register.ts` that a photograph confirms, one commit each.

**Interfaces:**
- Produces, in `docs/host-facts.md`, a section headed `## Test kit` that lists what `claude-code/testing` exports. Note in particular whether the stand-in `$` can keep `session.compact` pending and move timers forward. Task 17 depends on this section.
- Produces `/private/tmp/ac-types/load.log` findings: whether the module loaded (row 1) and whether `-p` loaded it (row 2).

- [ ] **Step 1:** If `.claude-plugin/types/` is missing, use the fallback: the types file that the bundled plugin-authoring skill writes, with a `tsconfig.json` kept outside the repository whose `include` names that file and `hooks/`. Record which route was used.
- [ ] **Step 2:** Run `tsc -p .`, then `claude plugin validate . --strict`, then `claude plugin test .` (no tests exist yet; this records how tests are found), then `node tests/check-skill.mjs`.
- [ ] **Step 3:** Classify each type error or validation finding as one of:
  - (a) **config**: fix it in `tsconfig.json`;
  - (b) **transcription**: open the photograph of that line in `build/0_xfer_photos/ts files/` or `build/0_xfer_photos/`, and fix only if the photograph shows a different text;
  - (c) **host change**: apply the stop, adapt or record rule from the design's "The host re-check". Anything whose fix touches `reducer.ts` is *stop*.

  Report every (c), and every (b) where the photograph is unclear, as `DONE_WITH_CONCERNS`. Do not fix them.
- [ ] **Step 4:** Compare each row of the reference's platform table (ref L447-463) with the host's type definitions, and fill in the static rows.
- [ ] **Step 5: Verify.** `tsc -p .` and `validate --strict` are both clean, or every remaining error is listed in the report as (c).
- [ ] **Step 6: Commit.** `git add docs && git commit -m "Record static host facts and opening deviations"`. Each transcription fix is its own commit, with its own deviations entry.

### STOP B: first live run by the author (5–10 minutes)

The controller prints `bash tests/e2e/make-fixtures.sh`, the command it prints, and what to watch for: the countdown banner, the ask, the handoff reply, the compaction, and the pointer lines. It asks the author to type nothing during the run, and then to report three paths: the host debug file, the transcript and the handoff file.

### Task 4: Record the first-run host facts [Sonnet]

**Files:**
- Modify `docs/host-facts.md`: the rows marked "(first run)" in item 16 (1, 4, 5, 7, 9, 10, 11, 16), as far as the run reached them.
- Create `tests/e2e/transcript-shapes.md`: the JSONL row shapes, with keys only and no text, for the user message, the assistant text row and the SessionStart hook output row in this transcript. Task 15 depends on this file.

- [ ] **Step 1:** Read the debug file and the transcript the author named, plus the author's on-screen notes, which the controller relays in the brief.
- [ ] **Step 2:** Fill in each row with what was seen and its outcome. Any *stop* goes at the top of the report, as `BLOCKED`.
- [ ] **Step 3: Commit.** `git add docs/host-facts.md tests/e2e/transcript-shapes.md && git commit -m "Record first-run host facts"`.

### STOP C

The controller shows the author the rows that were filled in. A *stop* outcome ends the build here, until the author rules.

## Phase 2: Skill audit (design step 2)

### Task 5: Skill audit proposal list [ac-plan-sesh]

**Who:** the peer session `ac-plan-sesh`, not a subagent. The controller sends the brief with SendMessage, and asks to be told when it goes idle. The brief contains the steps below and these rules:
- Write only `docs/skill-audit.md`, on the checked-out `rebuild` branch.
- Do not commit; the controller commits.
- Do not load the plugin.
- Mark any candidate it would now reject, with the reason.

When it reports back, the controller commits the file with no attribution line, then runs the Sonnet task review on the entry format and the line references.

**Files:** Create `docs/skill-audit.md`. Read `skills/handoff/SKILL.md`, `hooks/lib/ask.ts`, and ref L860, L1282 and 1.17.

- [ ] **Step 1:** Write one entry for each of the 14 candidates in item 17, plus any further entries the read-through finds. Each entry has five fields:
  - **Current text:** exact, with a line reference.
  - **New text:** exact.
  - **Reason.**
  - **Touches code-pinned text?** Yes or no. The pinned text is the reply lines, the folder name and the three file names that `check-skill.mjs` checks.
  - **Status:** `pending`.

  A candidate the writer recommends against still gets an entry, with "recommend reject" and the reason.
- [ ] **Step 2:** Change neither `SKILL.md` nor `ask.ts`.
- [ ] **Step 3: Commit.** `git add docs/skill-audit.md && git commit -m "Skill audit proposals"`.

### STOP D

The controller presents the entries to the author in chat, in small batches. Each entry shows the current text, the new text, the reason and the controller's pick. The controller records each answer as the entry's status: `approved`, `approved with edits: …` or `rejected`.

### Task 6: Apply the approved audit entries [Haiku]

- [ ] For each approved entry, in order:
  1. Replace the current text with the new text exactly, in `SKILL.md` or `ask.ts`.
  2. Run `node tests/check-skill.mjs`, which must print `check-skill: ok`.
  3. Commit with `git commit -m "Skill audit #<n>: <short title>"`.

  One entry is one commit. If an entry changes `ask.ts`, run `tsc -p .` too.

## Phase 3: Debug log (design step 3)

**Before Task 7 (controller):** Look up how a Claude Desktop session turns on the debug log, and where the file lands. Use the claude-code-guide agent on Haiku. Record the result in `docs/host-facts.md` row 13 and close the design's first open question. If Desktop has no debug file, report this to the author before Task 8; the design requires a ruling.

### Task 7: `debug-line.ts`, written test-first [Sonnet]

**Files:** Create `tests/debug-line.test.ts`, then `hooks/lib/debug-line.ts`.

**Interfaces:**
- Consumes: the types `State`, `Event`, `Effect` and `Config` from `./reducer`, and `parseMarkers` from `./markers`.
- Produces:
  - `formatLoadLine(id: string, version: string, surface: string | undefined, cfg: Config): string`
  - `formatEventLine(id: string, before: State, event: Event, after: State, effects: Effect[]): string`
  - `formatAdapterLine(id: string, kind: 'turn' | 'stat' | 'compact' | 'send' | 'box' | 'timer', fields: Record<string, string | number | boolean | null | undefined>): string`

  In adapter lines, fields are written in the object's insertion order. `true` and `false` are written as `1` and `0`. `null` and `undefined` are written as `-`. The keys `path`, `err` and `why` are always written with `JSON.stringify`. Lines are written with no plugin-name prefix, because the host adds it.
- Event-line key order, pinned by this plan (the design leaves it open):

  ```text
  dbg id ev ph mode step ask nomark fail rej cfail guard backoff good rtp asked held notices focus dropnoted tokask tok
      [reason main len markers pathok near]   (turn.complete only)
      [err]                                   (handler.error only)
      fx
  ```

  The keys map to State fields as item 11's table says.

- [ ] **Step 1: Write the failing tests** (item 22). They must include these exact expectations:
  - `formatLoadLine('7f3a', '0.1.0', 'terminal', CFG)` with the defaults → `dbg id=7f3a load=1 v=0.1.0 surface=terminal soft=150000 hard=300000 turns=3 minutes=5 countdown=5`.
  - The surface `undefined` gives `surface=-`.
  - A `stat` line with the path `/private/tmp/a b/auto-compact/handoff.md` contains `path="/private/tmp/a b/auto-compact/handoff.md"`, and splitting it on spaces outside quotes gives one `path` token (Review Focus 2).
  - The design's `turn.complete` example in item 11 reproduces exactly, joined onto one line with single spaces.
  - An empty reply `''` gives `len=0 markers=none pathok=- near=0`.
  - A reply that is not a string gives `len=-`.
  - Reply text never appears in the output: feed a reply containing `SECRET-TEXT-123` and assert the output does not contain it.
  - The near-miss rows in item 22.
  - `handler.error` carries `err="boom"`.
  - An ignored event (`countdown.done` in WATCH) still gives a line with `ph=WATCH>WATCH fx=-`.
  - One row per adapter kind, matching item 11's examples exactly.
- [ ] **Step 2:** `claude plugin test .` → the new tests fail, because the module does not exist yet.
- [ ] **Step 3:** Implement the three functions. The near-miss check is a case-insensitive search for each marker word in the raw reply, compared with the kinds `parseMarkers` found. `NOT-NOW` is excluded when `ready` was found (ref L880).
- [ ] **Step 4:** `claude plugin test .` → pass. `tsc -p .` → clean.
- [ ] **Step 5: Commit.** `git add hooks/lib/debug-line.ts tests/debug-line.test.ts && git commit -m "Add debug-line formatter"`.

### Task 8: Debug calls in `register.ts` [Opus; Opus review]

**Files:** Modify `hooks/register.ts`, following the step 3 bullets in item 10 exactly. Modify `docs/deviations.md`, adding an entry for the L79 replacement if Task 3 did not already add one.

**Interfaces:**
- Consumes: Task 7's three functions, and `PLUGIN_VERSION`.
- Produces: a single helper, `debug($, line: string): void`. It calls `$.ui.log(line, { to: 'debug' })` inside its own `try`, swallows any error, and never calls `fail`. The load id is a module-level `loadId`, set in `register` to four hex characters (`Math.random().toString(16).slice(2, 6).padEnd(4, '0')`).

- [ ] **Step 1:** Add each call listed in item 10, in the place it names. Keep the two values the recovered code throws away (the stat result or error, and the `fill` result) in locals.
- [ ] **Step 2: Verify the diff.** Compare with the Task 2 version: `git diff <Task 2 commit> -- hooks/register.ts`. Expected: only added debug calls, the two locals, the `session.start` hook, and the one line replaced at L79. No statement is removed or reordered. The reviewer gets this diff output.
- [ ] **Step 3:** `tsc -p .` and `claude plugin test .` → clean and passing.
- [ ] **Step 4: Commit.** `git commit -am "Add debug log calls to adapter"`.

## Phase 4: Tests from the reference (design step 4)

All tasks in this phase follow "Rules for the tests written from the reference" above. A task with failing rows reports `DONE_WITH_CONCERNS` and lists each failing row. The controller then runs the task review first, because the reviewer checks each row against the reference line it cites. Next the controller resolves each failure under the rule above (with photo checks where useful), bringing only genuine behavior choices to the author, then a fix-up commit for each.

The coverage rule (design, Verification Plan) applies across Tasks 10 to 13: every row of ref 1.18 has a test row or a `docs/deviations.md` entry. Task 13's report lists any row of ref 1.18 that no task in Tasks 10 to 13 covered.

### Task 9: Shared marker table and the two parser tests [Sonnet]

**Files:** Create `tests/helpers.ts`, `tests/marker-cases.ts`, `tests/markers.test.ts` and `tests/inject.test.ts`. The writer reads ref 1.8, 1.15, 2.7, 2.9 and L689.

**Interfaces:**
- Produces, in `tests/helpers.ts`:
  - `CFG: Config` (the defaults);
  - `end(tokens: number | undefined, over?: Partial<Extract<Event, { type: 'turn.complete' }>>)`, with defaults `nowMs 0`, `isMainAgent true`, `reason 'answer'`, `answer ''`;
  - `at(phase: Phase, over?: Partial<State>): State`, built on `initialState()`;
  - `kinds(effects: Effect[]): string[]`.
- Produces, in `tests/marker-cases.ts`: `MARKER_CASES: { name: string; reply: string; reply_expect: <parseMarkers result>; hook_expect: string | null; ref: string }[]`. Here `hook_expect` is the path `findHandoffPath` should return when the reply is the only assistant row.

- [ ] **Step 1:** Write the table. It covers every case in item 18, plus Review Focus row 2. It includes these rows:
  - a three-backtick fence, where the marker is ignored;
  - a four-backtick fence, where the marker is also ignored, since the line still starts with three backticks;
  - a `~~~` fence, where the marker is not ignored (known limit; cite the deviations entry);
  - two `HANDOFF-READY` lines, where the reply parser keeps the first and the hook keeps the last valid one.
- [ ] **Step 2:** Write `markers.test.ts`: the table against `parseMarkers`, plus `isHandoffPath` rows (relative path, `..`, wrong last two parts, valid). Write `inject.test.ts`: the table against `findHandoffPath`, the ref 1.15 cases with a fake file system, the cut at 10,000 characters that never splits a surrogate pair, and a check that the budget constant is equal in `inject-format.mjs` and `constants.ts`.
- [ ] **Step 3:** `claude plugin test .` → report the result for each row.
- [ ] **Step 4: Commit.** `git add tests && git commit -m "Marker and pointer-line tests from reference"`.

### Task 10: Reducer gate and cancel tests [Sonnet]

**Files:** Create `tests/reducer-gate.test.ts` (ref 1.5, 1.6, and the WATCH rows of 1.18) and `tests/reducer-cancel.test.ts` (ref 1.7.2, L688, and the `turn.start` rows of 1.18).

- [ ] **Step 1:** Write the rows from item 20 (gate, cancel). They include:
  - each threshold at N-1, N and N+1;
  - a missing token count;
  - a subagent turn and a turn with a reason other than `answer`;
  - the loop guard (baseline, +50,000, and the hard threshold);
  - `normalizeConfig` with defaults, zero, negative and non-finite values, `countdownSeconds: 0`, and hard below soft;
  - Review Focus 1: `normalizeConfig({ softThreshold: '150000' }).softThreshold === 150000`.
- [ ] **Step 2:** Run the tests and report each failing row.
- [ ] **Step 3: Commit.**

### Task 11: Reducer ask tests [Opus]

**Files:** Create `tests/reducer-ask.test.ts`. Sources: ref 1.7, 1.8, 1.11, 1.16, and the ASKING, COUNTDOWN and BACKOFF rows of 1.18.

- [ ] **Step 1:** Write the rows from item 20 (ask). Every row of ref 1.18 in these phases gets a test, or a note in the report saying which deviations entry covers it. The design's coverage rule says every 1.18 row is covered.
- [ ] **Step 2:** Run the tests and report each failing row.
- [ ] **Step 3: Commit.**

### Task 12: Reducer compact tests [Opus]

**Files:** Create `tests/reducer-compact.test.ts`. Sources: ref 1.7.4, 1.9, and 1.12 to 1.14; B.4 for the toast text; B.6 for the command replies.

- [ ] **Step 1:** Write the rows from item 20 (compact). These cover each `compact.result` (done, skip, rejected 1, 2 and 3), the forced fallback with and without a last good handoff, `failures` reaching 3, `compactFailures` reaching 3, `/auto-compact:now` from each phase, including from PAUSED with `returnToPaused`, `/auto-compact:pause` as a toggle, and reset. One more row: a `compact.result` rejected while in `calling` gives step `rejected` (an item 20 extended-hold row; cite the deviations entry).
- [ ] **Step 2:** Run the tests and report each failing row.
- [ ] **Step 3: Commit.**

### Task 13: Reducer hold tests, including the extended hold [Opus]

**Files:** Create `tests/reducer-hold.test.ts`. Sources: ref 1.10 and B.4; the extended-hold rows come from item 9 and item 20, and cite the deviations entry.

- [ ] **Step 1:** Write the original's hold rows from ref 1.10: the hold rule, every release point listed there, every non-release point, discard on reset with one toast each, and the ask-turn id lifecycle.
- [ ] **Step 2:** Write every extended-hold row in item 20. The `prompt.submit` event for a message typed in the wait is `{ type: 'prompt.submit', text, turnId: undefined, fromComposer: true, isCommand: false, hasAttachments: false, isMeta: false }`.
- [ ] **Step 3:** Review Focus 3: three held messages, `a`, `b` and `c`, then a success, give exactly one `submitUser` with text `a\n\nb\n\nc`, after the success toast.
- [ ] **Step 4:** Run the tests and report each failing row.
- [ ] **Step 5: Commit.**

### Task 14: Ask text tests [Haiku]

**Files:** Create `tests/ask.test.ts`.

- [ ] **Step 1:** Compare `buildAsk` with B.1 for: normal attempt 1 with no focus; normal with focus; forced attempt 1; forced attempt 2; and tokens unknown. Compare `buildCompactInstructions` with B.2, with and without a folder. Wherever Task 6 changed this text, the expected string is the approved new text from `docs/skill-audit.md`, not B.1 or B.2.
- [ ] **Step 2:** Run the tests. Expected: pass. A failure is reported, not fixed.
- [ ] **Step 3: Commit.**

## Phase 5: End-to-end check (design step 5)

### Task 15: End-to-end checklist and checker [Sonnet]

**Files:** Create `tests/e2e/CHECKLIST.md`, `tests/e2e/check.mjs`, `tests/e2e/fixtures/sample-debug.log`, `tests/e2e/fixtures/sample-transcript.jsonl`, `tests/e2e/fixtures/sample-handoff.md`, and `tests/e2e/check.test.mjs`.

**Interfaces:**
- Consumes: the line formats from Task 7, and the row shapes in `tests/e2e/transcript-shapes.md` from Task 4.
- `node tests/e2e/check.mjs <debug file> <handoff file> <transcript file>` prints one line per condition, `PASS <n> <name>` or `FAIL <n> <name>: <why>`. Condition 4 can also print `NOT-RECORDED`. After the conditions it prints the host-row values for rows 1, 4, 9, 10, 11 and 24. It exits 0 only if conditions 1–3 and 5–9 pass.
- It reads only lines that contain `auto-compact` and ` dbg id=`. Each condition is evaluated within the run of one load id, the first load id that has an ask.

- [ ] **Step 1:** Write `CHECKLIST.md` with every step in item 25. Each step says what should be seen. It includes the fixed message `E2E-HOLD-TEST reply with the one word received`, the questions for host rows 18 and 20, where to find the three files, and the extra run (`COMPACT_DELAY_MS` set to 10000 for that run only, then restored).
- [ ] **Step 2:** Write the fixtures. Build them from the item 11 example lines so that all nine conditions pass. Add one line from a foreign plugin and a second `load=1` block from a different id (Review Focus 4).
- [ ] **Step 3:** Write `check.test.mjs`. It checks that `check.mjs` passes on the fixtures, and that removing the `box` line makes condition 6 fail.
- [ ] **Step 4:** `node tests/e2e/check.test.mjs` → exit 0.
- [ ] **Step 5: Commit.**

### STOP E: the author's full manual run (10–15 minutes), then the extra run

The controller tells the author to follow `tests/e2e/CHECKLIST.md`. Then it runs `node tests/e2e/check.mjs` on the three files the author names, and shows the result. The extra run is not a pass condition. Its result goes to Task 16.

The author then repeats the checklist once with `--model haiku` (the author's default model since 2026-11-29), in its own folder and debug file, and the controller runs `check.mjs` on it too. Opus 5.5 passed the first live run; this pass checks that Haiku follows the ask, replies with marker lines only and does not resume work. A Haiku failure is a finding for the skill or ask text (Task 5/6 entries or a new deviation), not a stop.

### Task 16: Record the remaining host facts [Sonnet]

Same procedure as Task 4, for every live row with no mark, plus row 26 from the extra run. Row 25 waits for STOP F. Use the `check.mjs` output and the author's checklist notes. Commit.

## Phase 6: Adapter tests and README (design step 6)

### Task 17: Adapter tests [Opus]

**Files:** Create `tests/register.test.ts`.

**Interfaces:**
- Consumes: the `## Test kit` section of `docs/host-facts.md`, and the line formats from Task 7.
- Writer access: this test writer may read `register.ts` in full, because it needs the hook wiring. The expected results still come from ref 2.5 for the original behavior, and from items 9 to 11 for the new behavior. Each test cites its source.

- [ ] **Step 1:** Write the fourteen tests in item 23, named `t01 load line` through `t14 not held while compact pending`.
  - For test 4, the stand-in `$.ui.log` throws only when its second argument is `{ to: 'debug' }`.
  - For test 14, `session.compact` returns a promise the test holds open while it submits a plain message.
  - If the test kit cannot keep a promise pending or move timers forward, write tests 1–12, and report tests 13 and 14 as `BLOCKED` with what is missing. The design requires a ruling from the author before those two change.
- [ ] **Step 2:** `claude plugin test .` → every test passes, or each failure is reported. `tsc -p .` → clean.
- [ ] **Step 3: Commit.**

### Task 18: README and marketplace file [Haiku]

**Files:** Create `README.md` with the content in item 26. Create `.claude-plugin/marketplace.json` from item 27: marketplace name `auto-compact-claude`, one plugin `auto-compact` with source `./`.

- [ ] **Step 1:** Write both files.
- [ ] **Step 2:** `claude plugin validate . --strict` → clean.
- [ ] **Step 3: Commit.**

## Phase 7: Install for daily use (design step 7)

### STOP F (controller and author)

Nothing in this phase runs without the author's go-ahead, because it changes user-level settings. The order matters: no new session may open in this repository between the install and the disable.

1. The controller runs `claude plugin marketplace add /Users/apenn/git-projects/auto-compact/auto-compact-claude`, then `claude plugin install auto-compact@auto-compact-claude`.
2. Straight after, the controller runs `claude plugin disable auto-compact --scope local` from this repository. The building session must never run `/reload-plugins`.
3. If the install refuses the root-level source, the controller deletes `marketplace.json` and adds the repository to `CLAUDE_CODE_PLUGIN_DIRS` in the user settings. This also needs the author's go-ahead.
4. The author opens a new session in this repository and confirms the plugin is not loaded. The author also opens a session somewhere else, with the debug log on, and reads the load line, which shows the options in effect and so the settings key.
5. The controller records row 25 in `docs/host-facts.md` (read in place or copied, and the settings key) and commits.

Then comes the final whole-branch review on Opus, followed by superpowers:finishing-a-development-branch. Merging `rebuild` is the author's decision.

---

## Open for the author (answer before the build starts)

1. **Commit attribution.** Ruled 2026-11-29: no attribution line.
2. **Task 5.** Ruled 2026-11-29: ac-plan-sesh writes the audit, on its current model.
