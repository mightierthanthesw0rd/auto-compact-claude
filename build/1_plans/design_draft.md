# Auto-compact plugin rebuild

*   **Author:** Alden Penn
*   **Status:** Draft
*   **Date:** 2026-11-29

Sources for this draft: `build/1_plans/concepts_brief.md` (the brief), `build/0_xfer_photos/BEHAVIOR-AND-IMPLEMENTATION.md` (the reference, cited as "ref L<n>"), `build/0_xfer_photos/handoff-SKILL.md` (the skill, cited as "skill L<n>"), and the recovered `reducer.ts` and `register.ts` in `build/0_xfer_photos/ts files/`.

--------------------------------------------------------------------------------

## Overview

The auto-compact plugin watches the context size of a Claude Code session. One run goes through these steps:

1. A turn ends with the context at or above a threshold. The plugin shows a countdown banner (`countdownSeconds`, 5 by default). A new turn starting during the countdown cancels the run.
2. When the countdown ends, the plugin asks the model to run a handoff skill, which writes the session's working state to a file.
3. While the model writes the handoff, any message the user types is held: the plugin stops it from entering the handoff turn, empties the prompt box, and keeps the text.
4. The plugin checks that the handoff file exists and is not empty, then compacts the session.
5. After compaction a hook adds two pointer lines telling the model to read the handoff before it acts, and the held messages are sent as one message from the user.

This project rebuilds the plugin in its own repository, for the author's daily use in the Claude Code CLI on build 2.1.332 on this machine. The original design is kept: a pure reducer that decides what to do, a thin adapter that talks to the host, a SessionStart hook that adds the pointer lines, and the handoff skill.

Four things are added to the original:

1. A re-check of the host facts the design depends on, on build 2.1.332.
2. Tests for the parts that have no host dependency, and a repeatable end-to-end check.
3. A debug log, so that the failure seen in Claude Desktop can be diagnosed later.
4. An audit of the handoff skill for instructions that cause important content to be left out.

## The Problem

**The plugin cannot be installed from its original source.** The original repository is not available on this machine. What exists is:

- a written reference, transcribed from photographs, with passages marked `UNSURE`;
- the two main source files, transcribed from 22 photographs;
- the handoff skill file.

The roughly 241 original tests, the spec, the plan and the install notes are gone.

**A straight copy would carry unknown errors.** Three things make the sources doubtful:

- The reference's author ran neither the tests nor the plugin while writing it (ref L9).
- Its host facts were verified at least 22 builds before 2.1.332 (ref L445). Several were never confirmed live, even then (ref L719-728).
- The two source files pass a syntax check, but have not been type-checked, and only 2 of the 22 photographs were compared against the transcription line by line.

**The plugin fails in Claude Desktop and leaves no evidence.** In the one recorded case the model wrote the handoff and replied in the right format, and the session did not compact. Desktop shows neither the countdown banner nor any toast, so nothing records which step failed. Three causes remain possible: the plugin never sees the reply text, the plugin's file check cannot see the handoff file, or the compact call fails or does nothing.

**The handoff skill drops content it should carry.** In a trial on a 250,000-token session, the handoff file was the main source for 12 of 25 prepared questions. The rest were answered only from overflow files and memory, which the skill does not require the handoff to point at. Its 40 to 60 line target was reached at half of its 8,000-character cap. Options that were tried and rejected, and the user's stated preferences, had no place in the file. The skill and the compact instructions also still describe an injection of the full handoff that was removed from the design (ref L860, L1282; skill L66).

## Goals

1. **The full cycle works on the CLI, build 2.1.332, on this machine.** At the threshold the plugin asks for a handoff, verifies the file, compacts, and the pointer lines appear in the compacted session. Measured by the end-to-end check: a setup script builds a throwaway folder and settings, the author follows a printed checklist for 5 to 10 minutes, and a checker script reads the debug log, the handoff file and the transcript and reports pass or fail.
2. **A message typed while the handoff is being written is held and replayed.** This is the original's hold rule (ref 1.10; `reducer.ts` L479-493), kept unchanged. The end-to-end check includes typing a message after the countdown ends and before compaction. It passes only if all of these are seen:
    *   the "Held until after compaction" toast appears;
    *   the prompt box is emptied;
    *   the message is absent from the handoff turn and from the handoff file;
    *   after compaction the message is sent once, as the user's own.
3. **Behavior matches the original, apart from recorded changes.** The recovered code and the reference are followed. Every `UNSURE` passage, contradiction and gap gets a written ruling in a deviations file. The reference itself is not edited.
4. **Every host fact the design depends on is re-checked on 2.1.332.** Each fact in the brief's probe checklist ends with an observed result and one of three actions: stop, adapt or record.
5. **The host-independent parts have tests.** These parts are the reducer, the marker parser and the ask text. A small number of adapter tests are written after the code. The original test count is not a target.
6. **The debug log can tell the three remaining Desktop causes apart.** Each cause produces a different set of log lines, shown by a test. The log adds no behavior: the reducer's effects and their order are unchanged, and a logging error never counts as a plugin error.
7. **The skill audit's first part ends in a proposal list.** Each proposed change shows the current text, the new text and the reason. The skill is first copied in unchanged. Only changes the author approves are applied, each as its own step.

## Non-Goals

*   Claude Desktop support. This build makes diagnosis possible; the diagnosis is one Desktop run with the debug log, after the CLI build works.
*   Fixing the known limits in reference section 1.19. This includes three limits confirmed in the recovered code:
    *   a paused plugin keeps its last good handoff across `/clear`;
    *   a background task's turn start clears the memory band;
    *   a turn end with no answer text counts as a plugin error.
*   Removing or changing the SessionStart hook or the pointer line in the compact instructions.
*   Moving the pointer lines out of the command hook and into the plugin's own module. The managed security plugin, which forced the command hook in the original (ref L628), is assumed absent on this machine, so the move is possible. It is not done, because it does not make this build smaller:
    *   The command hook's two files exist word for word in the reference (A.7 and A.8, about 200 lines) and are copied. The in-module version exists nowhere and would be new code on a host hook that is unverified on 2.1.332.
    *   The command hook finds the handoff folder from the transcript, so it works after a plugin reload. The module keeps that folder only in memory.
    *   The saving would be two files and the second copy of the marker rules.
*   Handling the managed security plugin. The probe row that checks it is dropped.
*   A marketplace wrapper folder. The plugin sits at the repository root.
*   Reproducing the original tests, spec, plan or install notes.
*   New options, commands or runtime behavior, apart from log lines.
*   A scripted terminal driver for the end-to-end check. It can be added later on the same fixtures.
*   The audit's second part, which compares real handoffs with their transcripts. It follows the build.

## Open Questions

*   **Debug log in Claude Desktop**: On the CLI the debug log is switched on with `--debug` or `--debug-file`. How a Desktop session switches it on, and where the file lands, is not known. It is needed only for the later Desktop diagnosis.
*   **Install from the repository root**: A marketplace file that names a plugin at its own root (source `./`) passes `claude plugin validate --strict` on this build; this was checked in a throwaway folder. The install itself is first run in build step 7; a fallback is named in the plan.
*   **Audit part two**: sample size, checklist and pass criteria. Not needed before the build.

Answered since the brief, from the plugin type definitions and authoring notes that ship with build 2.1.332:

*   The host writes the type definitions itself into `.claude-plugin/types/` the first time it loads the plugin. There is no command to run.
*   `h` is a global the host supplies to a hooks module, so `register.ts` is right not to import it.
*   `$.ui.log(text, { to: 'debug' })` writes to the debug log only, with nothing on screen. Each line starts with the plugin's name.
*   `claude plugin test` and `claude plugin validate` both exist on this build.

## Critical User Journeys (CUJs)

### CUJ 1: A session grows past the threshold and is compacted

*   **Given**: The plugin is loaded in a CLI session, and a turn ends with the context at or above the soft threshold.
*   **When**: The countdown runs out with no new turn starting.
*   **Then**: The model writes the handoff and replies with a `HANDOFF-READY` line. The plugin checks the file and compacts. The compacted session starts with two pointer lines naming the rules file and the handoff file. Nothing resumes work without the user.

### CUJ 2: The user types while the handoff is being written

*   **Given**: The countdown has ended and the model is writing the handoff.
*   **When**: The user types a message and presses Enter.
*   **Then**: A toast says the message is held and the prompt box is emptied. The message does not appear in the handoff. After compaction it is sent once, as the user's own message.

### CUJ 3: The model declines

*   **Given**: The context is between the soft and hard thresholds, and the model is in the middle of work it should not interrupt.
*   **When**: The model replies `NOT-NOW` with a reason.
*   **Then**: Nothing is compacted. The plugin asks again after 3 turns or 5 minutes. At the hard threshold the ask is forced and `NOT-NOW` is not accepted.

### CUJ 4: A run fails and the author wants to know why

*   **Given**: The session was started with the debug log on, and a run ended without compacting.
*   **When**: The author searches the debug log for lines starting with `auto-compact`.
*   **Then**: The lines show each event the plugin received, what it decided, and the result of the file check, the compact call and each message it sent. The step that failed can be named from the log alone.

## Technical Plan (Architecture)

### What is reused and what is new

The plugin is assembled from three kinds of file:

*   **Recovered from photographs, used as they are**: `reducer.ts` and `register.ts`. `reducer.ts` is not edited. `register.ts` gains only the debug log calls.
*   **Copied from the reference's Appendix A**: the manifest, `hooks.json`, the types file, `constants.ts`, `ask.ts`, `markers.ts`, the two hook files, the two command stubs and the skill.
*   **New**: one debug-line formatter, the tests, the end-to-end fixtures, checklist and checker, a deviations file, a host-facts file and a README.

The reference places these files one folder down, inside a marketplace wrapper. Here they sit at the repository root.

```text
auto-compact-claude/
  .claude-plugin/plugin.json        manifest and the five options
  .claude-plugin/types/             written by the host; not committed
  tsconfig.json                     extends the host's; not committed
  types/index.d.ts                  types for the banner and memory-notice values
  hooks/hooks.json                  loads register.ts; declares the SessionStart hook
  hooks/register.ts                 ADAPTER: host events in, effects out   (recovered)
  hooks/lib/reducer.ts              all decisions; no host calls           (recovered)
  hooks/lib/markers.ts              reads the reply's marker lines         (Appendix A)
  hooks/lib/ask.ts                  the ask and compact-instruction text   (Appendix A)
  hooks/lib/constants.ts            constants and banner text              (Appendix A)
  hooks/lib/debug-line.ts           builds one log line per event          (NEW)
  hooks/inject-hook.mjs             SessionStart hook entry point          (Appendix A)
  hooks/lib/inject-format.mjs       builds the pointer lines               (Appendix A)
  commands/now.md, pause.md         the two commands                       (Appendix A)
  skills/handoff/SKILL.md           the handoff skill                      (copied, then audited)
  tests/                            unit tests, adapter tests, end-to-end files (NEW)
  docs/deviations.md                every ruling that departs from the sources  (NEW)
  docs/host-facts.md                the host re-check results               (NEW)
  README.md                                                                 (NEW)
  build/                            photos, reference and plans; not part of the plugin
```

### How one run flows

```text
 host event                 register.ts (adapter)              reducer.ts
 ----------                 ---------------------              ----------
 turn.complete   ---->   build event (tokens, answer)  ---->   reduce(state, event, cfg)
 turn.start                       |                                   |
 prompt.submit                    |   <----  new state + effects  ----+
 session.end                      |
 command.run                      +--> debug-line.ts --> $.ui.log(line, { to: 'debug' })   NEW
                                  |
                                  +--> run each effect in order:
                                         banner, countdown timer, send the ask,
                                         stat the handoff file, compact, toast,
                                         hold a prompt, replay held prompts

 after compaction (separate process, started by the host):
 SessionStart(compact) --> inject-hook.mjs --> finds the handoff folder in the transcript
                                           --> prints the two pointer lines
```

The reducer makes every decision and calls nothing outside itself. The adapter translates in both directions and decides nothing. The SessionStart hook is a separate Node script with no access to the plugin's memory, which is why it reads the transcript.

### Which source wins

Where the sources disagree, this order applies:

1.  What build 2.1.332 does, for anything about the host.
2.  The recovered code.
3.  The reference's prose.
4.  The reference's case table (section 1.18), which is known to be incomplete.

The reference states the same rule for itself: where it and the code disagree, the code wins (ref L7). Each ruling is one entry in `docs/deviations.md`: what the sources said, what was chosen, and why. The reference is never edited.

### The host re-check

The author chose to use the plugin itself as the check, with no separate probe plugin. It has two parts.

*   **Static**: load the assembled plugin once with `--plugin-dir` so the host writes its type definitions, then type-check and run `claude plugin validate --strict`. A host call that was renamed, removed or changed in shape shows as a type error. This machine has no TypeScript compiler, so the build's first action is to install one for the machine with `npm install -g typescript`. Nothing is added to the repository, and `npm uninstall -g typescript` removes it.
*   **Live**: the first end-to-end run, with the debug log on. Finding the debug log file is the first step of that run, because without it a failure cannot be explained.

Each fact in the brief's checklist is recorded in `docs/host-facts.md` with what was seen and one of three outcomes:

*   **Stop**: no further plugin code until the author rules. This applies to any change in what the compact call, the plugin's own message sending, the turn-end event or the SessionStart hook input means.
*   **Adapt**: the change is contained in `register.ts` or the manifest. It is recorded as a deviation and work continues.
*   **Record**: the fact is not needed for the plugin to work. It is written down only.

If the live run fails and the log does not explain it, a small one-off check is written for that fact alone.

### The debug log

*   **Where it is produced.** A new function in `debug-line.ts` takes the state before, the event, the state after and the effect list, and returns one line of text. It makes no host calls, so it can be tested with plain inputs. `register.ts` calls it from `dispatch`, the one place every event passes through, and writes the line with `$.ui.log(line, { to: 'debug' })`.
*   **What it leaves alone.** `reducer.ts` is not touched, so its effects and their order are as recovered. The call is unconditional and sits in its own error guard: a failure to log is swallowed and never reaches the plugin's error counter, which pauses the plugin after three errors.
*   **One line per event, including events the reducer ignores.** Several of the Desktop causes change no state, so a log of state changes alone would miss them.
*   **Adapter lines.** Four results never reach the reducer in full, so `register.ts` logs them directly:
    *   the file check: kind, size and age of the file, or the error text;
    *   the compact call: that it was called, and its result (token counts, the skip reason or the error text);
    *   each message the plugin sends: started, refused or failed;
    *   each timer: set and fired, with its purpose.
*   **A line at load.** It carries the plugin version, the options after defaults are applied, where the session is drawn (terminal or desktop), and a random id that every later line repeats. The version is read from `plugin.json` when the session starts, so there is no second copy of it to drift. A reload starts a fresh state machine without saying so, and the id makes that visible.
*   **No message text.** Lines carry lengths, counts, flags and phase names. The one exception is the handoff file's path, which is needed to diagnose the file check.
*   **Always on, no new option.** The lines go only to the debug log, which exists only when the session was started with `--debug` or `--debug-file`. In an ordinary session they cost nothing and appear nowhere.

Fields on an event line: event type; phase before and after; mode; the compaction step; the four counters; whether an ask is outstanding; number of held messages; token count; the effect names in order. A turn-end line adds: the reason; whether it came from the main agent; the reply's length; which markers were found; whether the path passed the path rule; and a near-miss flag when a line mentions a marker word and does not match the grammar.

How the three remaining Desktop causes differ in the log:

| Cause | What the log shows |
|---|---|
| The plugin never sees the reply | No turn-end line after the ask, or one with a zero reply length, a non-main agent, a reason other than `answer`, or the near-miss flag |
| The file check cannot see the file | A turn-end line with a valid marker and path, then a file-check line with an error or a size of zero |
| The compact call fails or does nothing | A passed file check, then one of: no timer-fired line; a "called" line with no result; a rejected or skipped result; a result whose token counts barely differ |

The host's own debug lines add a fourth signal: when another plugin skips this plugin's hook, the host logs `<plugin>: <event> bypassed by <plugin>`.

### Tests

The host's test runner is used, as in the original: `claude plugin test` runs every `*.test.ts` file. The tests of host-independent code import only the runner's `test` and `expect`, so they could move to another runner if the host's changes.

| Part | Tested how |
|---|---|
| `reducer.ts`, `markers.ts`, `ask.ts` | Table tests written from the reference; see below |
| `inject-format.mjs` | Table tests with a fake file system. It holds a second copy of the marker rules, and the two copies drifted apart once in the original |
| Marker rules | One shared table of cases, run against both copies |
| `debug-line.ts` | Written test-first in the ordinary sense, because it is new code |
| `register.ts` | A small number of tests against the runner's stand-in host, written after the code: the full run; hold and replay; a failing log call changes no state and no counter; each Desktop cause gives a different set of log lines |

Code fences: a marker line inside a fenced code block is ignored, and a fence is three backticks. The reference is unsure between three and four at this point. Three is ruled, because four would let a marker inside an ordinary code block compact a live session. Both parsers get test rows for three-backtick and four-backtick fences.

**Where the table tests for the reducer, markers and ask text come from.** The author chose the reference. The expected results are written from the reference's description of the behavior, and the recovered code is then run against them. A failure means the reference is wrong or the transcription is wrong, and each one gets a ruling from the author, recorded in `docs/deviations.md`. This is the only check in the plan that can catch a mistake made when the photographs were typed up.

### End-to-end check

Three files under `tests/e2e/`:

*   A setup script builds a throwaway folder with filler documents and a settings file with low thresholds (30,000 and 60,000 tokens), so a run triggers within minutes.
*   A printed checklist, 5 to 10 minutes: start a session there with `--plugin-dir` and `--debug-file`; have the model read the filler until the countdown banner appears; let the countdown end; type one message while the handoff is being written; wait for compaction; confirm the held message is sent; exit.
*   A checker script reads the debug log, the handoff file and the transcript and prints pass or fail for each condition in Goals 1 and 2.

This run is never done in a working session. A real marker line in any session with the plugin loaded will compact it.

### Loading and install

*   **During the build and the end-to-end check**: `claude --plugin-dir <repository>`. Options are read from settings under `pluginConfigs`, key `auto-compact@inline`.
*   **Daily use**: add a marketplace file at the repository root that names the plugin with source `./`, add the folder as a marketplace, and install from it. A folder marketplace is read in place, so an edit takes effect on `/reload-plugins` with no reinstall. If a root-level source is refused, the fallback is to name the repository in `CLAUDE_CODE_PLUGIN_DIRS` in the user settings.
*   **`build/` stays where it is.** Both routes read the folder in place and copy nothing, so `build/` does not travel with the plugin. Its text files are committed. Its photographs are left out of git.
*   **Thresholds.** The defaults stay at 150,000 and 300,000. The author's own values go in settings.

### The skill audit

1.  The skill is copied in word for word and committed.
2.  A read-through produces a proposal list from the brief's eleven candidates. Each entry has the current text, the new text and the reason.
3.  The author approves or rejects each entry. Each approved entry is applied as its own change.
4.  Wording in the ask and the compact instructions is settled before any test pins that text.

The code depends on only a small part of the skill: the reply lines of its last step, the folder name `auto-compact`, and the file names `handoff.md`, `session-rules.md` and `handoff.prev1.md`. A test checks that the skill file still contains these. Everything else in the skill can change without touching code.

## Alternatives Considered

### Alternative A: An exact rebuild with no changes

*   **Pros**: The least work. Nothing to decide.
*   **Cons**: The sources are photo transcriptions with doubtful passages, and the host has moved at least 22 builds. The handoff skill would keep the instructions that drop content.
*   **Reason for Rejection**: Rejected by author: the sources cannot be trusted without a check, and the skill needs an audit.

### Alternative B: Remove the SessionStart hook and rely on the pointer line in the compact instructions

*   **Pros**: Two fewer files, and no second copy of the marker rules.
*   **Cons**: The hook also covers a manual `/compact` and the host's own compaction, which the compact-instruction line does not.
*   **Reason for Rejection**: Rejected by author: the hook costs about 100 tokens per compaction and is not causing a problem.

### Alternative C: Move the pointer lines from the command hook into the plugin's own module

*   **Pros**: The same saving as Alternative B while keeping the pointer lines. It became possible because the managed security plugin, which forced the command hook in the original (ref L628), is assumed absent on this machine.
*   **Cons**: The command hook's two files exist word for word in the reference. The in-module version exists nowhere and would be new code on a host hook that is unverified on 2.1.332. The module keeps the handoff folder only in memory, so it would lose it on a reload; the command hook reads it from the transcript.
*   **Reason for Rejection**: Not taken up. The author offered it only if it simplified the build. The drafting session judged that it does not, for the reasons above, and the author approved the Technical Plan with the command hook kept.

### Alternative D: Fix the known limits in reference section 1.19

*   **Pros**: Three of them are real defects in the original, confirmed in the recovered code.
*   **Cons**: Each fix changes the reducer, which is otherwise used as recovered. Several limits are set by the host and cannot be fixed in the plugin.
*   **Reason for Rejection**: Rejected by author: none of them blocks daily use.

### Alternative E: A separate probe plugin for the host re-check

*   **Pros**: Each host fact is checked alone, before any building, and the probe can be run again after each host update.
*   **Cons**: Roughly 150 to 300 lines of new code (an estimate), a second plugin folder to keep out of the shipped plugin, and a second manual run. It is wasted if nothing changed.
*   **Reason for Rejection**: Rejected by author: the type-check and the planned end-to-end run cover the same facts with no extra code. A one-off check is written only for a fact the log cannot explain.

### Alternative F: Derive the table tests from the recovered code

*   **Pros**: About half the writing. Protects against later accidental changes.
*   **Cons**: The tests would copy any mistake made when the photographs were typed up, so they could not catch one.
*   **Reason for Rejection**: Rejected by author: only 2 of the 22 code photographs were compared line by line, and tests written from the reference are the only other check.

### Alternative G: A scripted or headless end-to-end run

*   **Pros**: Repeatable with no person at the keyboard.
*   **Cons**: The plugin does not load in `claude -p` (ref L406), so a headless run is not possible. A scripted terminal driver is new work whose own failures would have to be told apart from the plugin's.
*   **Reason for Rejection**: Rejected by author: fixtures plus a manual run of 5 to 10 minutes is enough for now. A driver can be added later on the same fixtures.

### Alternative H: Produce the debug lines as reducer effects

*   **Pros**: Every line would come from the one place that makes decisions.
*   **Cons**: It changes the effect list of every reducer case, so the recovered reducer could no longer be used as it is, and every test of effect order would change. The file check, compact and send results never reach the reducer in full.
*   **Reason for Rejection**: Set aside by six of the seven brainstorm reviewers, and ruled out by Goal 6, which keeps the reducer's effects unchanged.

### Alternative I: A self-check inside the plugin at startup

*   **Pros**: A changed host fact would be reported in every session, with no manual run.
*   **Cons**: It adds runtime behavior and toasts to a plugin whose behavior is meant to stay as the original's.
*   **Reason for Rejection**: Set aside by the brainstorm review. One debug line at load, with the version and options, is kept instead.

### Alternative J: Use the reference's own rebuild checklist as the build order

*   **Pros**: It already exists (ref L701-711).
*   **Cons**: It assumes the marketplace wrapper, writes the reducer before a file the reducer needs, and contains none of the four additions.
*   **Reason for Rejection**: Set aside by the brainstorm review.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Privacy**: debug lines hold no message text. They hold the handoff file's path.
*   **Token cost**: unchanged from the original. The pointer lines cost about 100 tokens per compaction. Debug lines are not sent to the model.
*   **Safety of other sessions**: the plugin is not loaded in the session that builds it, and the end-to-end check runs only in the throwaway folder.
*   **Rollback**: `claude plugin disable auto-compact`, or remove the folder from `CLAUDE_CODE_PLUGIN_DIRS`. The plugin stores nothing outside the session's scratchpad.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

All paths are relative to the repository root, `/Users/apenn/git-projects/auto-compact/auto-compact-claude`. "ref A.n" is a section of the reference's Appendix A. Nothing under `build/` is edited or moved.

### Build order

Each step ends in a check, and the next step starts only when it passes.

1.  **Scaffold and static check.** Install the TypeScript compiler (`npm install -g typescript`). Create files 1 to 16 below. Load the plugin once with `--plugin-dir` in a throwaway folder so the host writes its type definitions. Type-check, then run `claude plugin validate . --strict`. Record the static host facts in `docs/host-facts.md`. Open `docs/deviations.md` with the rulings already made.
2.  **Skill audit read-through.** Write `docs/skill-audit.md`. The author approves or rejects each entry. Apply each approved entry as its own change. This step comes before step 4 because the ask tests pin text the audit may change.
3.  **Debug log.** Write `tests/debug-line.test.ts`, then `hooks/lib/debug-line.ts`, then add the calls to `hooks/register.ts`.
4.  **Tests from the reference.** In this order: the shared marker table against both parsers, the pointer-line tests, the reducer tests, the ask tests. Each failure gets a ruling from the author before the code or the test is changed.
5.  **End-to-end check.** Write the four files under `tests/e2e/`. The author does the manual run. Record the live host facts. This is the live half of the host re-check.
6.  **Adapter tests and README.**
7.  **Install for daily use.** Add the repository as a marketplace and install from it. If the install refuses the root-level source, delete the marketplace file and use `CLAUDE_CODE_PLUGIN_DIRS`.

After the build, outside this plan: audit part two, then one Desktop run with the debug log.

### Target Files to Create/Modify

#### 1. `.gitignore` (Create)

*   **Type / Scope**: Git configuration.
*   **Proposed Changes**: Ignore `tsconfig.json` and `.claude-plugin/types/` (both written per machine, the second by the host), `.DS_Store`, and `build/**/*.jpeg` and `build/**/*.heic`. The 58 photographs stay on disk and out of git; the four Markdown files and two recovered TypeScript files under `build/` are committed, so the sources of the rebuild are in the history.

#### 2. `.claude-plugin/plugin.json` (Create)

*   **Type / Scope**: Plugin manifest.
*   **Proposed Changes**: Copy ref A.1 word for word: name `auto-compact`, version `0.1.0`, the `types` pointer and the five number options with their defaults. The name must stay `auto-compact`, because the command names, the skill id in the ask and the state keys all contain it, while the repository folder is named `auto-compact-claude`. The host re-check confirms the name is taken from the manifest and not the folder.

#### 3. `types/index.d.ts` (Create)

*   **Type / Scope**: Type contract for the plugin's two on-screen values.
*   **Proposed Changes**: Copy ref A.2. It declares `banner` and `memoryNotices`. `claude plugin validate` checks the state keys in `register.ts` against it.

#### 4. `hooks/hooks.json` (Create)

*   **Type / Scope**: Hook wiring.
*   **Proposed Changes**: Copy ref A.3. It names `./register.ts` as the module and declares one SessionStart command hook, matcher `compact`, that runs `hooks/inject-hook.mjs` under Node.

#### 5. `tsconfig.json` (Create, not committed)

*   **Type / Scope**: Type-check configuration.
*   **Proposed Changes**: One line, extending `./.claude-plugin/types/tsconfig.json`, as in the reference's layout (ref L424). It exists so the type-check uses the host's own definitions for this build.

#### 6. `hooks/lib/constants.ts` (Create)

*   **Type / Scope**: TypeScript module, no host calls.
*   **Proposed Changes**: Copy ref A.4: the loop-guard size, the pointer-line budget, the 1-second compact delay, the ask tag and the two banner texts.

#### 7. `hooks/lib/ask.ts` (Create)

*   **Type / Scope**: TypeScript module, no host calls.
*   **Proposed Changes**: Copy ref A.5: `buildAsk` and `buildCompactInstructions`. Its text is changed only by approved entries from the skill audit, for example the sentence that still says the handoff is injected in full.

#### 8. `hooks/lib/markers.ts` (Create)

*   **Type / Scope**: TypeScript module, no host calls.
*   **Proposed Changes**: Copy ref A.6: `parseMarkers` and `isHandoffPath`. The fence check is written with three backticks, as ruled; the ruling is the first entry in `docs/deviations.md`.

#### 9. `hooks/lib/reducer.ts` (Create)

*   **Type / Scope**: TypeScript module, no host calls. The state machine.
*   **Proposed Changes**: Copy `build/0_xfer_photos/ts files/reducer.ts`. Remove its three `// UNSURE:` marker lines, which the transcription added, and leave the three cut-off comments as transcribed. No statement is changed. The step 4 tests are run against this file.

#### 10. `hooks/register.ts` (Create)

*   **Type / Scope**: TypeScript hooks module. The adapter.
*   **Proposed Changes**: Copy `build/0_xfer_photos/ts files/register.ts`, then add the debug calls. No existing statement is removed or reordered.
    *   In `register`: create the instance id, and add one `session.start` hook that reads the version from `plugin.json` (through `$.fs.read` at `$.plugin.root`) and writes the load line. The line is written from a hook because `register` itself is given no `$` to log with. If the manifest cannot be read, the line says `version=unknown`.
    *   In `dispatch`: after `reduce` returns and before the effects run, build the event line from the state before, the event, the state after and the effects, and write it.
    *   In `verifyHandoff`: write the file-check line. The existing code discards the error from a failed check; the new line records its text.
    *   In `compactNow`: write a "called" line before the compact call and a result line after it.
    *   In `send`: write one line when the host accepts, refuses or rejects a message.
    *   In `runEffect` and `countdownDone`: write one line when a countdown or compact timer is set and when it fires.
    *   Every write goes through one helper that wraps the call in its own error guard and never calls `fail`.

    ```text
    dispatch(event):
      before = current
      result = reduce(before, event, cfg)
      current = result.state
      debug(formatEventLine(id, before, event, result.state, result.effects))   # new
      run result.effects in order                                              # unchanged
    ```

#### 11. `hooks/lib/debug-line.ts` (Create)

*   **Type / Scope**: TypeScript module, no host calls. New code, written test-first.
*   **Proposed Changes**: Three functions, each returning one line of text:
    *   `formatLoadLine(id, version, surface, cfg)`
    *   `formatEventLine(id, before, event, after, effects)`
    *   `formatAdapterLine(id, kind, fields)`, where `kind` is `stat`, `compact`, `send` or `timer`

    Each line is `key=value` pairs separated by spaces, starting with `dbg id=<id>`, so it can be found with a text search and read by the checker. The host puts the plugin's name in front. For a turn-end event the function also runs `parseMarkers` on the reply, to report which markers were found, the path-rule result and the near-miss flag. It never outputs reply text.

    ```text
    dbg id=7f3a ev=turn.complete ph=ASKING>COMPACTING mode=normal step=idle
        ask=0 nomark=0 fail=0 cfail=0 asked=1 held=1 tok=41250
        reason=answer main=1 len=118 markers=ready pathok=1 near=0 fx=banner,verifyHandoff
    ```

    (One line in the log; wrapped here to fit.)

#### 12. `hooks/inject-hook.mjs` (Create)

*   **Type / Scope**: Node script, run by the host after a compaction.
*   **Proposed Changes**: Copy ref A.7. It reads the hook input, calls `injectionFor`, prints one JSON line and always exits 0. The JSON shape is taken from A.7, which wraps the text in `hookSpecificOutput`; the reference's prose at L462 leaves that wrapper out.

#### 13. `hooks/lib/inject-format.mjs` (Create)

*   **Type / Scope**: JavaScript module with no dependencies.
*   **Proposed Changes**: Copy ref A.8: `findHandoffPath`, `injectionFor`, `buildInjection`, `errorNote` and the two constants. The fence check is written with three backticks, as ruled.

#### 14. `commands/now.md` and `commands/pause.md` (Create)

*   **Type / Scope**: Command stubs.
*   **Proposed Changes**: Copy ref A.9. They exist so the two command names are registered; `register.ts` answers them.

#### 15. `skills/handoff/SKILL.md` (Create, then Modify)

*   **Type / Scope**: Skill text.
*   **Proposed Changes**: First a word-for-word copy of `build/0_xfer_photos/handoff-SKILL.md`, committed alone. Later, one change per approved audit entry.

#### 16. `docs/deviations.md` and `docs/host-facts.md` (Create)

*   **Type / Scope**: Project records.
*   **Proposed Changes**: `docs/deviations.md` has one entry per ruling: what the sources said, what was chosen, why, and who ruled. It opens with the rulings already made:
    *   three-backtick fences;
    *   the root layout with no wrapper folder;
    *   the managed-security-plugin check dropped;
    *   a bad handoff path during the countdown backs off with a toast, as the code does, where the case table says "nothing";
    *   the memory prefix glyph is `▸`;
    *   the hook output shape follows A.7.

    `docs/host-facts.md` has one row per fact from the brief's checklist: the fact, what was seen on 2.1.332, and stop, adapt or record. It is stamped with the output of `claude --version`.

#### 17. `docs/skill-audit.md` (Create)

*   **Type / Scope**: Proposal list for the author.
*   **Proposed Changes**: One entry per proposed change to the skill or to the text in `ask.ts`: current text, new text, reason, and a status the author fills in. It starts from the brief's eleven candidates.

#### 18. `tests/helpers.ts` and `tests/marker-cases.ts` (Create)

*   **Type / Scope**: Shared test data; not test files.
*   **Proposed Changes**: `helpers.ts` holds a standard config and short builders for a state in a given phase and for a turn-end event, as the original's did (ref L695). `marker-cases.ts` is one table of reply texts with the expected result for each, including a marker in a three-backtick fence, in a four-backtick fence, inside a quote, mid-sentence, with Windows line endings, and as a Markdown link.

#### 19. `tests/markers.test.ts`, `tests/inject.test.ts` (Create)

*   **Type / Scope**: Unit tests.
*   **Proposed Changes**: `markers.test.ts` runs the shared table against `parseMarkers`, plus the path rule. `inject.test.ts` runs the same table against `findHandoffPath`, and tests the pointer lines for each case in ref 1.15 with a fake file system, the cut that never splits a character, and that the budget constant is equal in the `.mjs` and `.ts` files.

#### 20. `tests/reducer-gate.test.ts`, `reducer-ask.test.ts`, `reducer-compact.test.ts`, `reducer-hold.test.ts`, `reducer-cancel.test.ts` (Create)

*   **Type / Scope**: Unit tests of `reducer.ts`, with expected results written from the reference.
*   **Proposed Changes**: The same five-file split as the original (ref 2.15), because each file maps to sections of the reference. The original's test counts are not a target.
    *   gate: thresholds at their boundaries, a missing token count, the loop guard, option defaults (ref 1.5, 1.6).
    *   ask: the countdown and ask, `NOT-NOW`, no marker, `HANDOFF-READY` from each phase, a bad path, the file check, backoff by turns and minutes, the hard threshold, memory notices, a refused ask (ref 1.7, 1.8, 1.11, 1.16).
    *   compact: each compact result, the forced fallback, the two failure counters and auto-pause, the two commands, reset (ref 1.7.4, 1.9, 1.12 to 1.14).
    *   hold: the hold rule, each release point, discard on reset (ref 1.10).
    *   cancel: a turn starting during the countdown (ref 1.7.2).

    Each row cites the reference line it was written from.

#### 21. `tests/ask.test.ts` (Create)

*   **Type / Scope**: Unit tests of `ask.ts`.
*   **Proposed Changes**: Compares `buildAsk` and `buildCompactInstructions` with the exact text in the reference's Appendix B.1 and B.2, as amended by approved audit entries.

#### 22. `tests/debug-line.test.ts` (Create)

*   **Type / Scope**: Unit tests of `debug-line.ts`, written before it.
*   **Proposed Changes**: One row per event type, checking the fields; a row showing an ignored event still gives a line; a row showing reply text never appears in the output; a row for the near-miss flag.

#### 23. `tests/register.test.ts` (Create)

*   **Type / Scope**: Adapter tests against the test runner's stand-in host, written after the code.
*   **Proposed Changes**: Six tests: the load line carries the version in `plugin.json`; a full run from threshold to compaction; hold and replay; a log call that throws changes no state and no counter; each of the three Desktop causes produces a different set of log lines; the two commands reply.

#### 24. `tests/check-skill.mjs` (Create)

*   **Type / Scope**: Node script.
*   **Proposed Changes**: Reads `skills/handoff/SKILL.md` and fails if it no longer contains the reply lines of its last step, the folder name `auto-compact`, or the three file names the code depends on. It is a Node script so that it does not depend on what file access the test runner gives a test.

#### 25. `tests/e2e/make-fixtures.sh`, `settings.json`, `CHECKLIST.md`, `check.mjs` (Create)

*   **Type / Scope**: End-to-end check.
*   **Proposed Changes**:
    *   `make-fixtures.sh` creates `/private/tmp/auto-compact-e2e/` with twelve filler documents of about 20 KB each, as the original did (ref L697), and prints the command that starts the session with `--plugin-dir`, `--debug-file` and the settings file.
    *   `settings.json` is ref A.12: thresholds of 30,000 and 60,000 under the key `auto-compact@inline`.
    *   `CHECKLIST.md` is the steps the author follows, each with what should be seen.
    *   `check.mjs` reads the debug file, the handoff file and the transcript, and prints pass or fail for each condition in Goals 1 and 2, then the host facts it could confirm.

#### 26. `README.md` (Create)

*   **Type / Scope**: User documentation.
*   **Proposed Changes**: What the plugin does, how to install it, the five options, the two commands, how to turn the debug log on, and the known limits.

#### 27. `.claude-plugin/marketplace.json` (Create)

*   **Type / Scope**: Local marketplace file.
*   **Proposed Changes**: Adapted from ref A.11: marketplace name `auto-compact-claude`, one plugin `auto-compact` with source `./`. Used as `claude plugin marketplace add <repository>` and `claude plugin install auto-compact@auto-compact-claude`. This form passes validation on 2.1.332. If the install step still refuses it, the file is removed and the repository is named in `CLAUDE_CODE_PLUGIN_DIRS` in the user settings.

### Verification Plan

*   **Compilation/Build**: None. The host loads the TypeScript module directly.
*   **Static Analysis & Linting**: `tsc -p .` with no errors, and `claude plugin validate . --strict` with no errors or warnings.
*   **Unit Tests**: `claude plugin test .` with every test passing, and `node tests/check-skill.mjs`.
*   **Test Coverage Requirement**: No percentage. Every row of the reference's case table (section 1.18) has a test row or a deviations entry saying why not.
*   **E2E/Integration**: `tests/e2e/make-fixtures.sh`, the manual run from `tests/e2e/CHECKLIST.md`, then `node tests/e2e/check.mjs` printing pass for every condition in Goals 1 and 2.
*   **Host re-check**: every row of `docs/host-facts.md` filled in, with no row left at stop.

--------------------------------------------------------------------------------

*Drafted with EGM*
