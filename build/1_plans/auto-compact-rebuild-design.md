# Auto-compact plugin rebuild

*   **Author:** Alden Penn
*   **Status:** Proposed
*   **Date:** 2026-11-29

Sources for this draft: `build/1_plans/concepts_brief.md` (the brief), `build/0_xfer_photos/BEHAVIOR-AND-IMPLEMENTATION.md` (the reference, cited as "ref L<n>" for a line, "ref 1.n" or "ref 2.n" for a section, and "A.n" or "B.n" for a section of its Appendix A or B), `build/0_xfer_photos/handoff-SKILL.md` (the skill, cited as "skill L<n>"), and the recovered `reducer.ts` and `register.ts` in `build/0_xfer_photos/ts files/`.

--------------------------------------------------------------------------------

## Overview

The auto-compact plugin watches the context size of a Claude Code session. Terms such as soft threshold, forced mode and pointer line are defined under "Terms and existing behavior" in the Technical Plan. One run goes through these steps:

1. A turn ends with the context at or above a threshold (the soft threshold, 150,000 tokens by default). The plugin shows a countdown banner (`countdownSeconds`, 5 by default). A new turn starting during the countdown cancels the run.
2. When the countdown ends, the plugin asks the model to run a handoff skill, which writes the session's working state to a file.
3. From the moment the model starts writing the handoff until the plugin makes the compact call, any plain message the user types is held: the plugin stops it from being sent, empties the prompt box, and keeps the text. Slash commands and messages with attachments are not held.
4. The plugin checks that the handoff file exists and is not empty, then compacts the session.
5. After compaction a hook adds up to two pointer lines, one for the rules file and one for the handoff file, telling the model to read them before it acts. The held messages are then sent as one message from the user. If the run ends without compacting, they are sent when it ends.

This project rebuilds the plugin in its own repository, for the author's daily use in the Claude Code CLI on build 2.1.332 on this machine. The original design is kept: a pure reducer that decides what to do, a thin adapter that talks to the host, a SessionStart hook that adds the pointer lines, and the handoff skill.

Four things are added to the original:

1. A re-check of the host facts the design depends on, on build 2.1.332.
2. Tests for the parts that have no host dependency, and a repeatable end-to-end check.
3. A debug log, so that the failure seen in Claude Desktop can be diagnosed later.
4. An audit of the handoff skill for instructions that cause content a later session needs to be left out.

One behavior is changed: the hold on typed messages. The original applied it only while the handoff was being written. Here it also covers the file check and the one-second wait before the compact call (Goal 2).

## The Problem

**The plugin cannot be installed from its original source.** The original repository is not available on this machine. What exists is:

*   a written reference, transcribed from photographs, with passages marked `UNSURE`;
*   the two main source files, transcribed from 22 photographs;
*   the handoff skill file.

The original's tests (about 240), the spec, the plan and the install notes are gone.

**A straight copy would carry unknown errors.** Three things make the sources doubtful:

*   The reference's author ran neither the tests nor the plugin while writing it (ref L9).
*   Its host facts were verified at least 22 builds before 2.1.332 (ref L445). Several were never confirmed live, even then (ref L719-728).
*   The two source files pass a syntax check, but have not been type-checked, and only 2 of the 22 photographs were compared against the transcription line by line.

**The plugin fails in Claude Desktop and leaves no evidence.** The reference records one case: the handoff was written twice and the session did not compact (ref L407). One photograph of that session shows the model's reply ending in a `HANDOFF-READY` line with a valid path, and the author reports that Desktop shows neither the countdown banner nor any toast. Nothing records which step failed. Three candidate causes fit that evidence: the plugin never sees the reply text or does not recognise it, the plugin's file check cannot see the handoff file, or the compact call fails or does nothing. The failure happened on another machine, on an older build, with a managed security plugin installed, so a difference in environment is a fourth possibility.

**The handoff skill drops content it should carry.** In a trial on a 250,000-token session, the handoff file was the main source for 12 of 25 prepared questions. The rest were answered only from overflow files and memory, which the skill does not require the handoff to point at. The handoff stopped at the skill's 40 to 60 line target after about 4,000 characters, leaving half of the 8,000-character cap unused. Options that were tried and rejected, and the user's stated preferences, had no place in the file. The skill and the compact instructions also still describe an injection of the full handoff that was removed from the design (ref L860, L1282; skill L66).

## Goals

1. **The full cycle works on the CLI, build 2.1.332, on this machine.** At the threshold the plugin asks for a handoff, verifies the file, compacts, and the pointer lines appear in the compacted session. Measured by the end-to-end check: a setup script builds a throwaway folder and settings, the author follows a printed checklist for 10 to 15 minutes, and a checker script reads the debug log, the handoff file and the transcript and reports pass or fail.
2. **A message typed while the handoff is being written, or in the wait before the compact call, is held and replayed.** The original held a message only while the model was writing the handoff (ref 1.10; `reducer.ts` L479-493). A message typed in the second or so between the handoff reply and the compact call was not held. By the logic of the code it starts a normal turn, which the handoff then knows nothing about; this has not been observed on 2.1.332. This build extends the hold to cover that wait: the file check and the 1-second timer. The hold stops when the compact call is made. If the host refuses the call because a turn is running, nothing is held while the plugin waits for that turn to end; the 1-second wait before the retried call then holds like the first. So every failure of the extension falls back to what the original did. It is the one change to the recovered reducer's behavior, ruled by the author. Only plain typed messages are held: slash commands, messages with attachments and the host's own meta prompts pass through. The end-to-end check includes typing one fixed test message while the handoff is being written. It passes only if all of these hold:
    *   the "Held until after compaction" toast appears, which the author ticks on the checklist;
    *   the prompt box is emptied, which a log line records;
    *   the message is absent from the handoff turn and from the handoff file;
    *   after compaction the message is sent once, as the user's own.

    The added part of the hold lasts about a second, too short to hit reliably by hand. Unit tests and an adapter test cover its logic. One extra manual run, with the delay raised to 10 seconds for that run only, shows whether the host honours a hold when no turn is running. If it does not, the message goes through as in the original, and the result is recorded. This run is not a pass condition.
3. **Behavior matches the original, apart from recorded changes.** The recovered code and the reference are followed. Every `UNSURE` passage, contradiction and gap gets a written ruling in a deviations file. The reference itself is not edited.
4. **Every host fact the daily cycle depends on is re-checked on 2.1.332.** Each fact in the host checklist (item 16 of the implementation plan) ends with an observed result and one of three outcomes: stop, adapt or record. A fact that the planned runs do not exercise is marked "not exercised"; the checklist says which those are.
5. **The host-independent parts have tests.** These parts are the reducer, the marker parser and the ask text. The adapter has a small number of tests whose expected results come from the reference's section 2.5. The original test count is not a target.
6. **The debug log can tell the three candidate Desktop causes apart.** Each cause produces a different set of log lines, shown by a test. The log adds no behavior: the reducer's effects and their order are unchanged, and a logging error never counts as a plugin error.
7. **The skill audit's first part ends in a proposal list.** Each proposed change shows the current text, the new text and the reason. The skill is first copied in unchanged. Only changes the author approves are applied, each as its own step.

## Non-Goals

*   Claude Desktop support. This build makes diagnosis possible; the diagnosis is one Desktop run with the debug log, after the CLI build works.
*   Fixing the known limits in reference section 1.19, or three further limits found in the recovered code (see Alternative D). The one exception is the hold window, which Goal 2 extends.
*   Removing or changing the SessionStart hook or the pointer line in the compact instructions (see Alternative B).
*   Moving the pointer lines out of the command hook and into the plugin's own module (see Alternative C).
*   Handling the managed security plugin. It is assumed absent on this machine. If it is present after all, the host's debug log is expected to show a `bypassed by` line for each hook it skips.
*   A marketplace wrapper folder. The plugin sits at the repository root.
*   Reproducing the original tests, spec, plan or install notes.
*   New options, commands or runtime behavior, apart from log lines, the extended hold in Goal 2, and skill or ask wording the author approves in the audit.
*   A scripted terminal driver for the end-to-end check. It can be added later on the same fixtures.
*   The audit's second part, which compares real handoffs with their transcripts. It follows the build.

## Open Questions

*   **Debug log in Claude Desktop**: On the CLI the debug log is switched on with `--debug` or `--debug-file`. How a Desktop session switches it on, and where the file lands, is not known. The debug log exists mainly for the Desktop diagnosis, so this is looked up in the host documentation before build step 3. If Desktop has no debug file, the one log helper in `register.ts` is where a second output would be added, after a ruling from the author.
*   **Install from the repository root**: A marketplace file that names a plugin at its own root (source `./`) passes `claude plugin validate --strict` on this build; this was checked in a throwaway folder. The install itself is first run in build step 7; a fallback is named in the plan.
*   **Audit part two**: sample size, checklist and pass criteria. Not needed before the build.

## Host Facts Looked Up

These come from the plugin type definitions and authoring notes that ship with build 2.1.332. None has been seen in a live session yet.

*   The host writes the type definitions itself into `.claude-plugin/types/` the first time it loads the plugin. There is no command to run.
*   `h` is a global the host supplies to a hooks module, so `register.ts` does not import it.
*   `$.ui.log(text, { to: 'debug' })` writes to the debug log only, with nothing on screen. Each line starts with the plugin's name.
*   `claude plugin test` and `claude plugin validate` both exist on this build.
*   The `session.start` event and its `surface` field (terminal or desktop) are in the type definitions, and the authoring notes say a reload runs `register` and `session.start` again. The debug log's first line in a session, the load line, depends on these.
*   A folder marketplace with a relative source is read in place, so an edit takes effect on `/reload-plugins`.
*   When another plugin skips a hook, the host's debug log has a line `<plugin>: <event> bypassed by <plugin>`.

## Critical User Journeys (CUJs)

### CUJ 1: A session grows past the threshold and is compacted

*   **Given**: The plugin is loaded in a CLI session, and a turn ends with the context at or above the soft threshold.
*   **When**: The countdown runs out with no new turn starting.
*   **Then**: The model writes the handoff and replies with a `HANDOFF-READY` line. The plugin checks the file and compacts. The compacted session starts with a pointer line for the handoff file, and one for the rules file if it exists. The model takes no further action until the user sends a message.

### CUJ 2: The user types between the start of the handoff and the compact call

*   **Given**: The countdown has ended, and the model is writing the handoff or has just finished it.
*   **When**: The user types a message and presses Enter.
*   **Then**: A toast says the message is held and the prompt box is emptied. The message does not appear in the handoff. After compaction it is sent once, as the user's own message.

### CUJ 3: The model declines

*   **Given**: The context is between the soft and hard thresholds, and the model is in the middle of work it judges should not be interrupted.
*   **When**: The model replies `NOT-NOW` with a reason.
*   **Then**: Nothing is compacted. The plugin asks again after 3 turns or 5 minutes. At the hard threshold the ask is forced and `NOT-NOW` is not accepted.

### CUJ 4: A run fails and the author wants to know why

*   **Given**: The session was started with the debug log on, and a run ended without compacting.
*   **When**: The author searches the debug log for lines starting with `auto-compact`.
*   **Then**: The lines show each event the plugin received, what it decided, and the result of the file check, the compact call and each message it sent. The step that failed can be named from the log alone.

## Technical Plan (Architecture)

### What is reused and what is new

The plugin is assembled from three kinds of file:

*   **Recovered from photographs, kept as recovered except where noted**: `reducer.ts` and `register.ts`. In `reducer.ts` the three `// UNSURE:` marker lines the transcription added are removed, and the hold rule gains one condition (Goal 2). No other statement changes, unless a test finds a transcription error that the photograph confirms. `register.ts` gains one statement that tells the reducer the compact call is being made (Goal 2), and the debug log calls; one of those replaces the single debug line it already had.
*   **Copied from the reference's Appendix A**: the manifest, `hooks.json`, the types file, `constants.ts`, `ask.ts`, `markers.ts`, the two hook files, the two command stubs and the skill.
*   **New**: one debug-line module, the tests, a skill check script, the end-to-end fixtures, checklist and checker, a deviations file, a host-facts file, a skill-audit file, a `.gitignore`, a README, and a local marketplace file adapted from the reference's A.11.

The reference places these files one folder down, inside a marketplace wrapper. Here they sit at the repository root.

```text
auto-compact-claude/
  .gitignore                                                                (NEW)
  .claude-plugin/plugin.json        manifest and the five options
  .claude-plugin/marketplace.json   local marketplace for the daily install (Appendix A, adapted)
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
  tests/                            unit tests, adapter tests, skill check, end-to-end files (NEW)
  docs/deviations.md                every ruling that departs from the sources  (NEW)
  docs/host-facts.md                the host re-check results               (NEW)
  docs/skill-audit.md               proposed skill changes for the author   (NEW)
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
                                           --> prints the pointer lines
```

The reducer makes every decision and calls nothing outside itself. The adapter translates in both directions and decides nothing. The SessionStart hook is a separate Node script with no access to the plugin's memory, which is why it reads the transcript.

### Terms and existing behavior

This section defines the terms the rest of the document uses. All of it describes the original plugin, which this rebuild keeps.

*   **The host plugin API.** The plugin's module exports `register(on, options)`. `on` attaches a hook to a host event, and `options` holds the user's settings. Each hook receives `$`, the host's interface for everything outside the module (logging, timers, files, compaction, sending messages), and the event. `h` is the host's global for building screen elements. A prompt-submit hook that returns `{ drop: <reason> }` stops the message from being sent. The test runner supplies a stand-in for `$`, so adapter code can run without a session.
*   **The five options.** All are numbers in `plugin.json`: `softThreshold` (150,000 tokens by default), `hardThreshold` (300,000), `retryTurns` (3), `retryMinutes` (5) and `countdownSeconds` (5). A plugin loaded with `--plugin-dir` reads them from the settings key `auto-compact@inline`; `@inline` is the host's suffix for a plugin loaded that way.
*   **Mode.** Below the soft threshold nothing happens. From the soft threshold up, a run is in **normal** mode and the model may decline. From the hard threshold up, a run is in **forced** mode and it may not. `/auto-compact:now` starts a forced run at any size. In forced mode a `NOT-NOW` is treated as no marker, and a failed attempt (a bad path, a missing or empty file, or a second turn end with no marker) gets one more ask. If that fails too, the plugin compacts with the last handoff that passed its file check in this process (the forced fallback), or goes to `BACKOFF` if there is none. The handoff file's own header also has a "mode" field, written by the skill; that is a label in the file and not this state.
*   **Phases.** `WATCH`: idle, checking each turn end against the thresholds. `COUNTDOWN`: the banner is counting. `ASKING`: the ask is sent and the reply is awaited. `COMPACTING`: a handoff was accepted; the file check and the compact call follow. `BACKOFF`: a run ended without compacting; the plugin waits `retryTurns` turn ends or `retryMinutes` minutes, whichever comes first, unless the hard threshold is reached. `PAUSED`: switched off by `/auto-compact:pause` or by repeated errors.
*   **Compaction step.** Inside `COMPACTING`: `idle`, `verifying` (file check running), `scheduled` (the 1-second timer is set), `calling` (the compact call has been made; new in this build) or `rejected` (the host refused the compact call).
*   **The counters.** Asks sent in a forced run (at most 2). Turn ends with no marker while asking (the second is a decline in a normal run and a failed attempt in a forced run). Handler errors in a row (three pause the plugin). Compact calls the host refused in this run (the third counts as an error). Failed compaction runs in a row (three pause the plugin).
*   **The loop guard.** After a successful compaction the plugin does not ask again until the context has grown 50,000 tokens past its first reading after that compaction.
*   **Reset.** On `/clear` or a resumed session the plugin returns to `WATCH` with empty state. A paused plugin stays paused.
*   **Markers.** The skill ends its reply with lines that start at the left margin: `HANDOFF-READY: <path> (<n> lines)`, `NOT-NOW: <reason>` or `MEMORY-WRITTEN: <file>: <rule>`. The plugin reads only these lines.
*   **Where the handoff lives, and the path rule.** The host gives each session a scratchpad folder, a temporary folder outside the project that the system prompt names. The skill writes to `<scratchpad>/auto-compact/handoff.md`. The plugin has no other way to learn that path than the `HANDOFF-READY` line. The path rule accepts a path only if it is absolute, has no `..` part, and its last two parts are exactly `auto-compact` and `handoff.md`. Any other path is a bad path: a normal run backs off without compacting, and a forced run asks once more.
*   **Other files in that folder.** `session-rules.md` (the rules file) holds rules the user gave during the session. `handoff.prev1.md` is the previous handoff, which the skill keeps when it writes a new one. An overflow file is any further file the skill writes there when material does not fit in the handoff, such as a list of decisions with their reasons.
*   **Memory notices and the memory band.** "Memory" is the host's set of note files for a project, which outlast a session. When the skill saves a lasting rule there, it reports it with a `MEMORY-WRITTEN` line. The plugin shows each as a toast and a log line, and lists them in a row above the prompt box, the memory band, until the user's next message. Atoms are the host's shared values that such a row reads.
*   **Held messages.** A plain message typed while the ask turn is running is held. So is one typed in the wait between the handoff reply and the compact call, which is new in this build; this includes the wait after a handoff run by hand is accepted. Once the call is made, nothing more is held, and typed messages are left to the host as in the original. If the host refuses the call because a turn is running, nothing is held until that turn ends; the 1-second wait before the retried call then holds like the first. Slash commands, messages with attachments and meta prompts are never held. To hold a message the plugin drops it and, if the prompt box holds exactly that text, empties the box. Held messages are sent as one message, as the user's own, as soon as the run ends, however it ends: compaction, a decline, a bad path, a failed file check, an error or a pause. They are also sent when the ask turn ends with no handoff, and when a forced run starts its second ask. They are never sent while the plugin is compacting. A message typed during the compaction itself is queued by the host, not held, so it and a held message can reach the model in either order. They are thrown away only on a reset, with a toast showing the first 60 characters of each. A plugin reload also throws them away, with no toast. One gap remains: a message typed in the instant between the countdown ending and the ask turn starting is not held.
*   **Two kinds of pointer line.** When the plugin compacts, its instructions to the compactor include one line pointing at the handoff. Separately, the SessionStart hook prints one pointer line for each of `session-rules.md` and `handoff.md` that exists. The hook also runs after a manual `/compact` and after the host's own compaction, which the first kind does not cover. Its output is capped at 10,000 characters, the pointer-line budget.
*   **The ask tag.** The fixed text `[auto-compact ask]` at the start of every ask. The plugin uses it to recognise the turn its own ask started.
*   **The managed security plugin.** A plugin installed by an organization on the original machine. It skipped SessionStart hooks that live inside a plugin's module, which is why the original used a separate command hook.

### Which source wins

Where the sources disagree, this order applies:

1.  What build 2.1.332 does, for anything about the host.
2.  The recovered code.
3.  The reference's prose.
4.  The reference's case table (section 1.18), which is known to be incomplete.

The reference states the same rule for itself: where it and the code disagree, the code wins (ref L7). Each ruling is one entry in `docs/deviations.md`: what the sources said, what was chosen, and why. The reference is never edited.

The recovered code is itself a transcription, so rule 2 has one condition. When a test written from the reference fails, the code is first compared with its photograph in `build/0_xfer_photos/ts files/`. If the photograph shows the transcription is wrong, the code is corrected to match the photograph and the correction is recorded. Rule 2 applies only when the code and its photograph agree.

### The host re-check

The author chose to use the plugin itself as the check, with no separate probe plugin. It has two parts.

*   **Static**: load the assembled plugin once with `--plugin-dir` so the host writes its type definitions, then type-check and run `claude plugin validate --strict`. A host call that was renamed, removed or changed in shape shows as a type error. This machine has no TypeScript compiler, so the build's first action is to install one for the machine with `npm install -g typescript`. Nothing is added to the repository, and `npm uninstall -g typescript` removes it. If the plugin fails to load and the host writes no type definitions, the type-check uses the copy that ships with the host's authoring notes.
*   **Live**: two runs. The first is a bare run straight after the static check, before any other work: one pass from threshold to compaction, watched through the banner, the toasts and the host's own debug file. It confirms the facts that would stop the build while nothing has yet been built on them. The second is the full end-to-end run at build step 5, with the plugin's debug log on. Finding the debug file is the first step of each run, because without it a failure cannot be explained.

Each fact in the host checklist (item 16) is recorded in `docs/host-facts.md` with what was seen and one of three outcomes:

*   **Stop**: no further plugin code until the author rules. This applies to any change in what the compact call, the plugin's own message sending, the turn-end event or the SessionStart hook input means. It also applies to any fact whose fix would touch `reducer.ts`.
*   **Adapt**: the change is contained in `register.ts` or the manifest. It is recorded as a deviation and work continues.
*   **Record**: the fact is not needed for the plugin to work. It is written down only.

A fact that neither live run exercises is marked "not exercised" in `docs/host-facts.md`.

If the live run fails and the log does not explain it, a small one-off check is written for that fact alone.

### The debug log

*   **Where it is produced.** `formatEventLine`, one of the three functions in the new `debug-line.ts` (item 11), takes the state before, the event, the state after and the effect list, and returns one line of text. It makes no host calls, so it can be tested with plain inputs. `register.ts` calls it from `dispatch`, the one place every event passes through, and writes the line with `$.ui.log(line, { to: 'debug' })`.
*   **What it leaves alone.** `reducer.ts` is not touched, so its effects and their order are as recovered. The call is unconditional and sits in its own error guard: a failure to log is swallowed and never reaches the plugin's error counter, which pauses the plugin after three errors.
*   **One line per event, including events the reducer ignores.** A reply the plugin never sees, or sees and does not recognise, changes no state, so a log of state changes alone would miss the first Desktop cause. A turn end also gets a short line at the top of its hook, before the token count is read and before the reducer runs: the reason, whether an agent id is present, and the type and length of the reply. If the reducer then throws, as it does on a turn end with no reply text, that line is still in the log.
*   **Adapter lines.** Five results never reach the reducer in full, so `register.ts` logs them directly:
    *   the file check: the path, then the kind, size and age of the file, or the error text;
    *   the compact call: its result (token counts, the skip reason or the error text). The event line for `compact.called` shows that the call was made;
    *   each message the plugin sends: started, refused or failed;
    *   the prompt box after a hold: whether it held exactly the held text, and whether the host reported it emptied;
    *   the countdown timer and the compact timer: set and fired. The 0 ms timers that defer a send or a prompt-box check are not logged.
*   **A line at load.** It carries the plugin version, the options after defaults are applied, where the session is drawn (terminal or desktop), and a random id, the load id, that every later line repeats. The version is a constant in `constants.ts`, so the line needs no file read; a check script fails if the constant and `plugin.json` disagree. A reload starts a fresh state machine without saying so, and a timer set before a reload may still fire after it. The id makes both visible: a timer's fired line carries the id that was current when the timer was set. The hook that writes the load line passes the event on unchanged and never throws.
*   **No message text.** No line carries text from a user message or a model reply. The handoff file's path is the only file path logged; it is needed to diagnose the file check. An error line carries the error's text.
*   **Always on, no new option.** The lines go only to the debug log, which exists only when the session was started with `--debug` or `--debug-file`. In an ordinary session they are written nowhere and are not sent to the model.

The fields on each line are listed in item 11 of the implementation plan. They cover every state field except message text. The phase is given before and after the event, and every other field as it is after the event. For a turn end they also give what the plugin saw in the reply.

How the three candidate Desktop causes differ in the log:

| Cause | What the log shows |
|---|---|
| The plugin never sees the reply, or does not recognise it | No turn-end line after the ask, or one with a zero reply length, a non-main agent, a reason other than `answer`, or the near-miss flag |
| The file check cannot see the file | A turn-end line with a valid marker and path, then a file-check line with an error or a size of zero |
| The compact call fails or does nothing | A passed file check, then one of: no timer-fired line; an event line for `compact.called` with no result line after it; a rejected or skipped result; a result whose token count after is more than 90 percent of the count before |

The host's own debug lines add a fourth signal: when another plugin skips this plugin's hook, the host logs `<plugin>: <event> bypassed by <plugin>`. That line is described in the authoring notes and has not been seen live.

### Tests

The host's test runner is used, as in the original: `claude plugin test` runs every `*.test.ts` file. The tests of host-independent code import only the runner's `test` and `expect`, so they could move to another runner if the host's runner changes.

| Part | Tested how |
|---|---|
| `reducer.ts`, `markers.ts`, `ask.ts` | Table tests written from the reference; see below |
| `inject-format.mjs` | Table tests with a fake file system. It holds a second copy of the marker rules (ref L220), and two copies can drift apart |
| Marker rules | One shared table of cases with an expected result for each parser. The two differ on purpose: the reply parser keeps the first `HANDOFF-READY` line, and the hook's parser keeps the last valid one |
| `debug-line.ts` | Written test-first, because it is new code |
| `register.ts` | Tests against the runner's stand-in host, with expected results taken from the reference's section 2.5 for the original behavior, and from items 9 to 11 for the debug log and the extended hold. Item 23 lists them |

Code fences: a marker line inside a fenced code block is ignored, and a fence is three backticks. The reference is unsure between three and four at this point. Three is ruled, because four would let a marker inside an ordinary code block compact a live session. Both parsers get test rows for three-backtick and four-backtick fences. Neither parser recognises a fence made of `~~~`; that is recorded as a known limit.

**Where the table tests for the reducer, markers and ask text come from.** The author chose the reference. The expected results are written from the reference's description of the behavior, and the recovered code is then run against them. A failure means the reference is wrong or the transcription is wrong, and each one gets a ruling from the author, recorded in `docs/deviations.md`. Apart from the type-check, this is the only check in the plan that can catch a mistake made when the photographs were typed up, and the only one that checks behavior. The adapter tests follow the same rule. One expected result departs from the reference on purpose: a plain message typed in the wait before the compact call is held (Goal 2).

### End-to-end check

Four files under `tests/e2e/`:

*   A setup script builds a throwaway folder with filler documents.
*   A settings file sets low thresholds (30,000 and 60,000 tokens), so a run triggers within minutes.
*   A printed checklist, 10 to 15 minutes: start a session there with `--plugin-dir` and `--debug-file`; have the model read the filler until the countdown banner appears; let the countdown end; type one fixed test message while the handoff is being written and tick the toast; wait for compaction; confirm the held message is sent; run `/auto-compact:now` once with a focus text and watch a second handoff and compaction; run `/auto-compact:pause` once; exit.
*   A checker script reads the debug log, the handoff file and the transcript and prints pass or fail for each condition in Goals 1 and 2 that a file can show. The toast is seen only on screen, so it is a checklist item. If the transcript does not record the pointer lines, the checklist has the author ask the model to quote them.

This run is never done in a working session. A real marker line in any session with the plugin loaded will compact it (see Risks and Mitigations).

### Loading and install

*   **During the build and the end-to-end check**: `claude --plugin-dir <repository>`. Options are read from settings under `pluginConfigs`, key `auto-compact@inline`.
*   **Daily use**: add a marketplace file at the repository root that names the plugin with source `./`, add the folder as a marketplace, and install from it. According to the authoring notes, a folder marketplace is read in place, so an edit takes effect on `/reload-plugins` with no reinstall. Build step 7 checks this. If a root-level source is refused, the fallback is to name the repository in `CLAUDE_CODE_PLUGIN_DIRS` in the user settings.
*   **`build/` stays where it is.** If both routes read the folder in place, as the authoring notes say, nothing is copied and `build/` does not travel with the plugin. If the install copies files instead, the fallback route is used. Its text files are committed. Its photographs are left out of git.
*   **Where the options are read from.** The settings key depends on the route: `auto-compact@inline` with `--plugin-dir`, and by the host's naming `auto-compact@auto-compact-claude` for the marketplace install. The key for the `CLAUDE_CODE_PLUGIN_DIRS` route is not known. A wrong key fails silently, because the plugin falls back to its defaults. The load line shows the options in effect, so it is the check on every route.
*   **Thresholds.** The defaults stay at 150,000 and 300,000. The author's own values go in settings.

### The skill audit

1.  The skill is copied in word for word and committed.
2.  A read-through produces a proposal list from the fourteen candidates listed in item 17. Each entry has the current text, the new text and the reason.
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
*   **Reason for Rejection**: Rejected by author: the hook costs about 100 tokens per compaction and no fault in it is known.

### Alternative C: Move the pointer lines from the command hook into the plugin's own module

*   **Pros**: The same saving as Alternative B while keeping the pointer lines. It became possible because the managed security plugin, which forced the command hook in the original (ref L628), is assumed absent on this machine.
*   **Cons**: The command hook's two files exist word for word in the reference. The in-module version exists nowhere and would be new code on a host hook that is unverified on 2.1.332. The module keeps the handoff folder only in memory, so it would lose it on a reload; the command hook reads it from the transcript.
*   **Reason for Rejection**: Not taken up: it does not make this build smaller. The command hook is copied as it stands, while the in-module version would be new code on an unverified host hook and would lose the handoff folder on a reload.

### Alternative D: Fix the known limits in reference section 1.19

*   **Pros**: Three further limits, found in the recovered code and not listed in section 1.19, are real defects in the original: a paused plugin keeps its last good handoff across `/clear` (`onReset`); a background task's turn start clears the memory band (`onTurnStart`); a turn end with no answer text counts as a plugin error (`onTurnEnd`).
*   **Cons**: Each fix changes the reducer, which is otherwise used as recovered. Several limits are set by the host and cannot be fixed in the plugin.
*   **Reason for Rejection**: Rejected by author: none of them blocks daily use. The hold window is the one exception; the author ruled that it is extended (Goal 2).

### Alternative E: A separate probe plugin for the host re-check

*   **Pros**: Each host fact is checked alone, before any building, and the probe can be run again after each host update.
*   **Cons**: An estimated 150 to 300 lines of new code, a second plugin folder to keep out of the shipped plugin, and a second manual run. It is wasted if nothing changed.
*   **Reason for Rejection**: Rejected by author: the type-check and the two live runs cover the facts the daily cycle depends on with no extra code. Facts they do not exercise are marked as such. A one-off check is written only for a fact the log cannot explain.

### Alternative F: Derive the table tests from the recovered code

*   **Pros**: Less writing. Protects against later accidental changes.
*   **Cons**: The tests would copy any mistake made when the photographs were typed up, so they could not catch one.
*   **Reason for Rejection**: Rejected by author: only 2 of the 22 code photographs were compared line by line, and tests written from the reference are the only other check.

### Alternative G: A scripted or headless end-to-end run

*   **Pros**: Repeatable with no person at the keyboard.
*   **Cons**: The plugin does not load in `claude -p` (ref L406), so a headless run is not possible. A scripted terminal driver is new work whose own failures would have to be told apart from the plugin's.
*   **Reason for Rejection**: Rejected by author: the check is run a handful of times during this build, which does not repay writing a driver. One can be added later on the same fixtures.

### Alternative H: Produce the debug lines as reducer effects

*   **Pros**: Every line would come from the one place that makes decisions.
*   **Cons**: It changes the effect list of every reducer case, so the recovered reducer could no longer be used as it is, and every test of effect order would change. The file check, compact and send results never reach the reducer in full.
*   **Reason for Rejection**: Rejected: it would change the effect list of every reducer case, which Goal 6 rules out.

### Alternative I: A self-check inside the plugin at startup

*   **Pros**: A changed host fact would be reported in every session, with no manual run.
*   **Cons**: It adds runtime behavior and toasts to a plugin whose behavior is meant to stay as the original's.
*   **Reason for Rejection**: Rejected: it adds runtime behavior, which the Non-Goals exclude. One debug line at load, with the version and options, is kept instead.

### Alternative J: Use the reference's own rebuild checklist as the build order

*   **Pros**: It already exists (ref L701-711).
*   **Cons**: It assumes the marketplace wrapper, writes the reducer before a file the reducer needs, and contains none of the four additions.
*   **Reason for Rejection**: Rejected: it assumes the wrapper layout, writes the reducer before a file the reducer needs, and omits the four additions.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Privacy**: debug lines hold no message text. They hold the handoff file's path.
*   **Token cost**: the plugin's own text is unchanged from the original: the ask, and pointer lines of about 100 tokens per compaction. Debug lines are not sent to the model. The handoff's size may change with skill edits the author approves.
*   **Safety of other sessions**: the plugin is not loaded in the session that builds it, and the end-to-end check runs only in the throwaway folder. After the install, the plugin is switched off for this repository, or paused at the start of each session that works on it (see Risks and Mitigations).
*   **Rollback**: `claude plugin disable auto-compact`, or remove the folder from `CLAUDE_CODE_PLUGIN_DIRS`. That stops all plugin behavior. Four things stay behind and can be removed by hand: memory entries the skill wrote, debug files, handoff files in session scratchpads, and the marketplace registration.

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| A marker line printed outside a code block, with a real handoff path, compacts the session. This is most likely in sessions that work on this repository, where markers are the subject matter | The plugin is switched off for this repository with `claude plugin disable auto-compact --scope local`; build step 7 confirms that this overrides the user-level install. The fallback is `/auto-compact:pause`, because a paused plugin ignores markers. A pause is lost on every reload and every new session, so it has to be repeated each time. The README says both |
| `register.ts` was typed up from photographs and holds error handling the end-to-end run never reaches | Its tests take their expected results from the reference, and cover the hold drop, the prompt-box check and a refused compact call |
| The extended hold is new code in the recovered reducer, so a failing hold test could be a transcription error or the change | The change is about ten lines, marked with comments and recorded as a deviation. A failing test is compared with the photograph first |
| The host never answers the file check, or never fires the 1-second timer, so the plugin keeps holding plain messages | This needs a host fault, and the same fault leaves the original stuck in its compacting phase. `/auto-compact:pause` ends it and releases the held messages; slash commands are never held. The README says so |
| The extended hold rests on two things not yet observed: that a message typed in the wait starts a turn, and that the host honours a drop when no turn is running | One extra manual run with the delay raised to 10 seconds observes both. If the drop is not honoured, the message goes through as in the original |
| The reducer throws on a turn end with no reply text, and the event line is lost | The turn-end hook writes its own line before the reducer runs |
| A host change needs a fix inside the reducer | It is a stop: no further code until the author rules |
| The install copies files, or reads the options from an unexpected key | Build step 7 checks both. The load line shows the options in effect. The fallback route is `CLAUDE_CODE_PLUGIN_DIRS` |
| The Desktop run on this machine does not reproduce the failure | The result is recorded as not reproduced, with the differences in machine, build and security plugin, and the diagnosis stops there |
| Held messages are thrown away on `/clear` or a resume | Kept from the original. A toast shows the first 60 characters of each |
| A plugin reload throws held messages away with no toast | Kept from the original, where it applied to a message held over the ask turn. The extended hold widens the window by about a second. The README lists it as a known limit |
| A held message and a message typed during the compaction itself, which the host queues, reach the model in either order | Kept from the original, where a message held over the ask turn had the same property. Both arrive after the compaction. Not observed on 2.1.332; the README lists it as a known limit |
| The `compact.called` case is left out of the reducer's event switch, whose default ignores an unknown event, so the hold runs through the compact call with no error | A reducer test row requires the event to move the step to `calling`, and adapter test 14 submits a message while the compact call is still pending |
| The scratchpad, and the handoff in it, is cleared by a reboot | Kept from the original. The compaction summary remains |
| The skill writes memory entries that outlast the session and the plugin, also in forced runs | Each one is shown in a toast, a log line and the memory band. The audit reviews the skill's memory step |
| Held text is replayed as the user's own words | Only text the user typed is held, it is sent unchanged, and the toast at hold time shows its start |
| The command hook runs whichever `node` is first on PATH | Accepted. The hook only reads the transcript and prints pointer lines |
| Debug lines carry the scratchpad path, which includes the user name | The debug file is written only when the user starts a session with a debug flag, and stays on this machine |
| TypeScript is installed for the whole machine | It is used for the type-check only and is removed with one command |
| A marker inside a `~~~` fence is not ignored | Known limit, recorded in `docs/deviations.md` |

--------------------------------------------------------------------------------

## Detailed Implementation Plan

All paths are relative to the repository root, `/Users/apenn/git-projects/auto-compact/auto-compact-claude`. "ref A.n" is a section of the reference's Appendix A. Nothing under `build/` is edited or moved.

### Build order

Each step ends in a check, and the next step starts only when it passes.

1.  **Scaffold, static check and first live run.** Install the TypeScript compiler (`npm install -g typescript`). Create items 1 to 16 below, except item 11, and also item 24. Item 10 is the recovered copy plus the one `compact.called` dispatch in `compactNow`, with no debug calls yet. Load the plugin once with `--plugin-dir` in a throwaway folder so the host writes its type definitions. Type-check, run `claude plugin validate . --strict`, and run `node tests/check-skill.mjs`. Record the static host facts in `docs/host-facts.md`. Open `docs/deviations.md` with the rulings already made. Then write `tests/e2e/make-fixtures.sh` and `tests/e2e/settings.json`, and the author does the first live run, which takes 5 to 10 minutes: fill the session past the soft threshold set in `tests/e2e/settings.json` and watch the countdown, the ask, the handoff, the compaction and the pointer lines. Record the host-facts rows marked "(first run)" in item 16. A stop outcome halts the build here.
2.  **Skill audit read-through.** Write `docs/skill-audit.md`. The author approves or rejects each entry. Apply each approved entry as its own change. Check: every entry has a status from the author, and `node tests/check-skill.mjs` passes after each applied entry. This step comes before step 4 because the ask tests pin text the audit may change.
3.  **Debug log.** First look up how a Desktop session turns the debug log on. Then write `tests/debug-line.test.ts`, then `hooks/lib/debug-line.ts`, then add the calls to `hooks/register.ts`. Check: the new tests pass and the type-check passes.
4.  **Tests from the reference.** In this order: the shared marker table against both parsers, the pointer-line tests, the reducer tests, the ask tests. Each failure gets a ruling from the author before the code or the test is changed.
5.  **End-to-end check.** Write `tests/e2e/CHECKLIST.md` and `tests/e2e/check.mjs`. The author does the full manual run with the plugin's debug log on, then the extra run with `COMPACT_DELAY_MS` raised to 10,000 (host row 26), which is not a pass condition. Record the remaining live host facts. This completes the live rows of the host re-check except row 25, which step 7 records.
6.  **Adapter tests and README.** Item 23 names each test and the source of its expected result. Check: `claude plugin test .` passes with every test, and the type-check passes.
7.  **Install for daily use.** Create `.claude-plugin/marketplace.json` (item 27), add the repository as a marketplace and install from it. If the install refuses the root-level source, delete the marketplace file and use `CLAUDE_CODE_PLUGIN_DIRS`. Check whether the install reads the folder in place or copies it, and which settings key the options are read from. Switch the plugin off for this repository with `claude plugin disable auto-compact --scope local`, and confirm in a new session here that it does not load.

After the build, outside this plan: audit part two, then the Desktop diagnosis. The diagnosis starts with the transcript of the old failed Desktop session, if it is still on the other machine: its asks can be counted and its reply lines checked against the marker rules, by hand or with a variant of `check.mjs` written then. One Desktop run with the debug log follows.

### Target Files to Create/Modify

#### 1. `.gitignore` (Create)

*   **Type / Scope**: Git configuration.
*   **Proposed Changes**: Ignore `tsconfig.json` and `.claude-plugin/types/` (both written per machine, the second by the host), `.DS_Store`, and `build/**/*.jpeg` and `build/**/*.heic`. The 58 photographs stay on disk and out of git; every Markdown file under `build/` (the two sources, the brief, the design and the review reports) and the two recovered TypeScript files are committed, so the sources of the rebuild are in the history.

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
*   **Proposed Changes**: One line, extending `./.claude-plugin/types/tsconfig.json`, as in the reference's layout (ref L424). It exists so the type-check uses the host's own definitions for this build. If `tsc -p .` also picks up the two recovered files under `build/`, which would fail on their imports, an `exclude` for `build` is added to this file. Whether the host's configuration includes them has not been checked.

#### 6. `hooks/lib/constants.ts` (Create)

*   **Type / Scope**: TypeScript module, no host calls.
*   **Proposed Changes**: Copy ref A.4: the loop-guard size, the pointer-line budget, the 1-second compact delay (`COMPACT_DELAY_MS`), the ask tag and the two banner texts. One line is added: `export const PLUGIN_VERSION = '0.1.0'`, the same value as in `plugin.json`.

#### 7. `hooks/lib/ask.ts` (Create)

*   **Type / Scope**: TypeScript module, no host calls.
*   **Proposed Changes**: Copy ref A.5: `buildAsk` and `buildCompactInstructions`. Its text is changed only by approved entries from the skill audit, for example the sentence that still says the handoff is injected in full.

#### 8. `hooks/lib/markers.ts` (Create)

*   **Type / Scope**: TypeScript module, no host calls.
*   **Proposed Changes**: Copy ref A.6: `parseMarkers` and `isHandoffPath`. The fence check is written with three backticks, as ruled; the ruling is the first entry in `docs/deviations.md`.

#### 9. `hooks/lib/reducer.ts` (Create)

*   **Type / Scope**: TypeScript module, no host calls. The state machine.
*   **Proposed Changes**: Copy `build/0_xfer_photos/ts files/reducer.ts`. Line numbers below are those of the recovered file. Remove its three `// UNSURE:` marker lines (L18, L33, L35), which the transcription added, and leave as transcribed the three comments whose text the photographs cut off (L19, L34, L36). Apart from the extended hold below, no statement is changed, unless a test finds a transcription error that the photograph confirms.

    The hold is extended (Goal 2). These are all the places that change:

    *   The `compact` field of `State` (L16) gains the value `'calling'`.
    *   The `Event` type (L26-39) gains `{ type: 'compact.called' }`, with no fields.
    *   The `reduce` switch (L108-135) gains a case for `compact.called`. The switch has a default that returns the state unchanged, so leaving the case out still compiles and the step never becomes `calling`. A test row in item 20 guards this.
    *   A new handler, `onCompactCalled`. When the phase is `COMPACTING` and the step is `scheduled`, the step becomes `calling`, with no effects. In every other state it returns the state unchanged, with no effects. That covers a compact timer set before a reload, which fires into a fresh state.
    *   The hold condition in `onPromptSubmit` (L483-489) becomes:

        ```ts
        const plain = e.fromComposer && !e.isCommand && !e.hasAttachments && !e.isMeta
        const overAsk = e.turnId !== undefined && e.turnId === state.askTurnId
        const inWait = state.phase === 'COMPACTING' && (state.compact === 'verifying' || state.compact === 'scheduled')
        const hold = plain && (overAsk || inWait)
        ```

        The new case needs no turn id, because a message typed with no turn running has none.
    *   The comments at L23 and L479-481 are updated to describe the new rule.

    No existing read of the step changes. The recovered code reads the step in two places only: L196, which tests for `rejected`, and L421, which tests for `verifying`. `onCompactResult` checks only the phase, so a result that arrives in `calling` is handled as before. Nothing is held in the steps `calling` and `rejected`.

    The step is `scheduled` in three waits: after a passed file check, after the forced fallback (L391), and when a refused call is retried (L196-200). All three hold, the third by the author's ruling of 2026-11-29, and each ends when its 1-second timer fires.

    The hold now also applies when a handoff run by hand is accepted outside a run, which the original did not hold in. The change is marked with comments and recorded in `docs/deviations.md`. The step 4 tests are run against this file.

#### 10. `hooks/register.ts` (Create)

*   **Type / Scope**: TypeScript hooks module. The adapter.
*   **Proposed Changes**: Copy `build/0_xfer_photos/ts files/register.ts`. Line numbers below are those of the recovered file.

    In step 1, one statement is added for the extended hold. It is a change in behavior, not a debug call: in `compactNow` (L70-86), `await dispatch($, { type: 'compact.called' })` goes inside the outer `try`, before the compact call at L74. The compact call is made whatever the reducer did with the event, so the adapter still decides nothing. If the dispatch throws, the error goes to `fail` and no call is made. The comments at L175 and L315 are updated to describe the new hold rule.

    In step 3, the debug calls below are added. One existing log line in `compactNow` is replaced. Two values the recovered code throws away are kept in local variables for their lines: the file check's result and the fill's result. No other statement is removed or reordered.
    *   In `register`: create the load id, four hexadecimal characters from `Math.random()`, and add one `session.start` hook that writes the load line with `PLUGIN_VERSION`. The line is written from a hook because `register` itself is given no `$` to log with. The hook passes the event on with `next(e)` and never throws.
    *   In `dispatch`: keep the state as it was before `reduce` runs. After `reduce` returns and before the effects run, build the event line from the state before, the event, the state after and the effects, and write it. The event line for `compact.called` is the record that the compact call was made, so there is no separate "called" line.
    *   In `verifyHandoff`: write the file-check line, with the path, before the dispatch. The existing code discards the error from a failed check; the new line records its text, using the existing `message` helper (L35).
    *   In `compactNow`: write a result line after the compact call returns or throws. It replaces the recovered file's own debug line for a rejected compaction (L79), so a rejection is logged once. `docs/deviations.md` records the replacement.
    *   In the `turn.complete` hook, before the token count is read: write the raw turn line (the reason, whether an agent id is present, the type and length of the reply).
    *   In `send`: write one line with the result of each send (started, refused or failed) and whether it was the ask or a replay.
    *   In `clearHeld`: write one line saying whether the prompt box held exactly the held text and, when it did, the `isFilled` value the host returned from the fill. The recovered code ignores that value (L161); it is still ignored, and is kept only for the line.
    *   In `runEffect`: write one line when the countdown timer or the compact timer is set, and one from inside each timer's callback when it fires. The callback is where the id captured at set time is available, so the fired line carries it. The 0 ms timers that defer a send or a prompt-box check are not logged.
    *   Every write goes through one helper that wraps the call in its own error guard and never calls `fail`, the adapter function that counts handler errors. If Desktop turns out to have no debug file, this helper is where a second output would go.

#### 11. `hooks/lib/debug-line.ts` (Create)

*   **Type / Scope**: TypeScript module, no host calls. New code, written test-first.
*   **Proposed Changes**: Three functions, each returning one line of text:
    *   `formatLoadLine(id, version, surface, cfg)`
    *   `formatEventLine(id, before, event, after, effects)`
    *   `formatAdapterLine(id, kind, fields)`, where `kind` is `turn`, `stat`, `compact`, `send`, `box` or `timer`

    **Format.** Each line is `key=value` pairs separated by single spaces, starting with `dbg id=<load id>`, so it can be found with a text search and read by the checker. The host puts the plugin's name in front. A value is a number, `0` or `1` for a yes-or-no field, or one word with no spaces. A field with no value is written `-`. Three values are free text: an error's text, a skip or refusal reason, and the handoff path. Each of these is written with `JSON.stringify`, so it is quoted and a space or a quote inside it cannot break the line. No function outputs text from a user message or a model reply.

    **Load line.** Keys `load`, `v`, `surface` (`terminal`, `desktop` or `-`) and the five options:

    ```text
    dbg id=7f3a load=1 v=0.1.0 surface=terminal soft=150000 hard=300000 turns=3 minutes=5 countdown=5
    ```

    **Event line.** `ph` gives the phase before and after the event. Every other state field gives the value after the event; the line before it in the log gives the earlier value.

    | Key | Value |
    |---|---|
    | `ev` | the event type |
    | `ph` | phase before, `>`, phase after |
    | `mode` | `normal`, `forced` or `-` |
    | `step` | the compaction step |
    | `ask` | asks sent in a forced run (`askAttempts`) |
    | `nomark` | turn ends with no marker while asking (`noMarkerTurns`) |
    | `fail` | handler errors in a row (`failures`) |
    | `rej` | compact calls refused in this run (`rejections`) |
    | `cfail` | failed compaction runs in a row (`compactFailures`) |
    | `guard` | the loop guard: `-` when off, `unset` before its first reading, otherwise its baseline token count |
    | `backoff` | `-` when off, otherwise the turn count of the backoff |
    | `good` | 1 when a last good handoff is known |
    | `rtp` | 1 when the run returns to paused |
    | `asked` | 1 when the ask turn is running (`askTurnId` is set) |
    | `held` | number of held messages |
    | `notices` | number of memory notices |
    | `focus` | 1 when the run has a focus text |
    | `dropnoted` | 1 when a refused ask has been toasted (`dropNoticed`) |
    | `tokask` | the token count when the ask was triggered, or `-` |
    | `tok` | the token count the event carries, or `-`; only `turn.complete` and `command.now` carry one |
    | `fx` | the effect types in order, joined by commas, or `-` |

    A `turn.complete` event line adds these, taken from the event. When the reply is text, `formatEventLine` runs `parseMarkers` on it for the last three:

    | Key | Value |
    |---|---|
    | `reason` | the turn-end reason |
    | `main` | 1 when the turn is the main agent's |
    | `len` | the reply's length in characters, or `-` when the reply is not text |
    | `markers` | the kinds found, from `ready`, `notnow` and `memory`, joined by `+`, or `none` |
    | `pathok` | 1 or 0 for the path rule on the `HANDOFF-READY` path, or `-` when there is none |
    | `near` | the near-miss flag |

    The near-miss flag is 1 when the reply contains the word `HANDOFF-READY`, `NOT-NOW` or `MEMORY-WRITTEN`, in any letter case and anywhere in the text, a code fence or a quote included, and `parseMarkers` found no marker of that kind. One exception: `NOT-NOW` is not counted when a `HANDOFF-READY` marker was found, because the parser then drops it on purpose (ref L880). A `handler.error` event line adds `err`, the error's text.

    ```text
    dbg id=7f3a ev=turn.complete ph=ASKING>COMPACTING mode=normal step=verifying
        ask=0 nomark=0 fail=0 rej=0 cfail=0 guard=- backoff=- good=0 rtp=0 asked=0 held=1
        notices=0 focus=0 dropnoted=0 tokask=41250 tok=43800
        reason=answer main=1 len=118 markers=ready pathok=1 near=0 fx=verifyHandoff
    ```

    (One line in the log; wrapped here to fit.)

    **Adapter lines.** Each starts `dbg id=<load id> kind=<kind>`:

    | Kind | Keys | Example |
    |---|---|---|
    | `turn` | `reason`; `agent`, 1 when an agent id is present; `type`, the JavaScript type of the reply; `len`, or `-` when the reply is not text | `kind=turn reason=answer agent=0 type=string len=118` |
    | `stat` | `path`; `ok`; then `ftype`, `size` and `age` in milliseconds, or `err` when the check threw | `kind=stat path="/private/tmp/x/auto-compact/handoff.md" ok=1 ftype=file size=5852 age=2100` |
    | `compact` | `result`, which is `done`, `skip` or `rejected`; `before` and `after`, the token counts, or `-`; `why`, the skip reason or the error text | `kind=compact result=done before=61200 after=9800` |
    | `send` | `what`, which is `ask` or `replay`; `result`, which is `started`, `refused` or `failed`; `why`, the refusal reason or the error text | `kind=send what=replay result=started` |
    | `box` | `match`, 1 when the box held exactly the held text; `filled`, the host's `isFilled` value, or `-` when no fill was tried; `err` when the read or the fill threw | `kind=box match=1 filled=1` |
    | `timer` | `what`, which is `countdown` or `compact`; `at`, which is `set` or `fired`; `ms`, the delay, on a set line; `setid`, the load id captured when the timer was set, on a fired line | `kind=timer what=compact at=fired setid=7f3a` |

    A fired line whose `setid` differs from its `id` shows a timer that outlived a reload.

#### 12. `hooks/inject-hook.mjs` (Create)

*   **Type / Scope**: Node script, run by the host after a compaction.
*   **Proposed Changes**: Copy ref A.7. It reads the hook input, calls `injectionFor`, prints one JSON line and always exits 0. The JSON shape is taken from A.7, which wraps the text in `hookSpecificOutput`; the prose at ref L462 leaves that wrapper out.

#### 13. `hooks/lib/inject-format.mjs` (Create)

*   **Type / Scope**: JavaScript module with no dependencies.
*   **Proposed Changes**: Copy ref A.8: `findHandoffPath`, `injectionFor`, `buildInjection`, `errorNote` and its constants. The fence check is written with three backticks, as ruled.

#### 14. `commands/now.md` and `commands/pause.md` (Create)

*   **Type / Scope**: Command stubs.
*   **Proposed Changes**: Copy ref A.9. They exist so the two command names are registered; `register.ts` answers them.

#### 15. `skills/handoff/SKILL.md` (Create, then Modify)

*   **Type / Scope**: Skill text.
*   **Proposed Changes**: First a word-for-word copy of `build/0_xfer_photos/handoff-SKILL.md`, committed alone. Later, one change per approved audit entry.

#### 16. `docs/deviations.md` and `docs/host-facts.md` (Create)

*   **Type / Scope**: Project records.
*   **Proposed Changes**: `docs/deviations.md` has one entry per ruling: what the sources said, what was chosen, why, and who ruled. It opens with the rulings already made:
    *   three-backtick fences, and `~~~` fences not recognised, as a known limit;
    *   the root layout with no wrapper folder;
    *   the managed security plugin is assumed absent and is not checked for (host row 21);
    *   a bad handoff path during the countdown backs off with a toast, as the code does, where the case table says "nothing";
    *   the mark between `auto-compact` and `memory` in the prefix of a memory notice is `▸`, which ref L256 is unsure of;
    *   the hold also covers a plain message typed in the wait between the handoff reply and the compact call, where the original let it through (ruled by the author). `compactNow` dispatches the new `compact.called` event for it;
    *   the hook output shape follows A.7;
    *   `PLUGIN_VERSION` is added to `constants.ts`;
    *   the debug line at recovered `register.ts` L79 is replaced by the compact result line;
    *   the marketplace file is adapted from A.11: its name, and a source at the repository root.

    `docs/host-facts.md` has one row per fact in the checklist below: the fact, what was seen on 2.1.332, and stop, adapt or record. It is stamped with the output of `claude --version`. Rows marked "(first run)" are recorded in the first live run of step 1, as far as that run reaches them; they are checked early because a stop outcome is most likely there. A stop outcome applies to any row, whenever it is seen. Rows with no mark are observed in the full run of step 5, except row 25 (step 7) and row 26 (the extra run). The planned runs do not reach these parts, which are recorded as "not exercised":

    *   row 2 and row 15;
    *   "refusal inside a command" in row 7, because the plugin defers its send and so never makes one inside a command;
    *   "rejected during a turn" and "the skip result" in row 10;
    *   the reload parts of rows 12 and 24;
    *   the host's own auto-compact point in row 23;
    *   row 22, unless the handoff reports a memory write;
    *   row 26, if the extra run is skipped.

    Static rows, recorded in step 1 from the one `--plugin-dir` load and the command line, before the first live run:

    *   `claude --version`; `plugin validate --strict` and `plugin test` exist; how tests are found; what the test kit exports.
    *   The host writes the type definitions; each row of the reference's platform table (ref L447-463) compared with them.
    *   The manifest and `hooks.json` validate.
    *   A plugin at the repository root, in a folder whose name differs from the plugin's, validates.

    Live rows:

    1.  The module loads; `register(on, options)` shape; option numbers arrive as numbers under `auto-compact@inline`. (first run)
    2.  Where the plugin does not load (`-p`, untrusted folder, `dontAsk`).
    3.  The command and skill names: `/auto-compact:now`, `/auto-compact:pause`, `auto-compact:handoff`.
    4.  Turn end: the reason values; the reply text with its lines intact; what it is when a turn has no text; no agent id for the main agent. (first run)
    5.  Turn start: its text and turn id; the host's prefix on a message the plugin sent. (first run)
    6.  The prompt-submit hook: the origin kind, the turn id during a turn, the drop return, and whether the plugin's own message re-enters the hook.
    7.  Sending a message from the plugin: when the call resolves; what a drop looks like; refusal inside a command. (first run)
    8.  Reading the prompt box after a drop, and emptying it by filling it with empty text.
    9.  The token count: present after a response; its shape when absent after compaction. (first run)
    10. The compact call: accepted from a 1-second timer after a turn end; rejected during a turn; the skip result; both token counts; the pointer line survives in the summary. (first run)
    11. The file check on a scratchpad path outside the project: kind, size, age; rejects on a missing file. (first run)
    12. Timers: now, after, cancel; 0 ms timers; what the callback gets; old timers after a reload.
    13. Toasts and log lines: where the default and debug outputs land; how the debug output is switched on.
    14. Commands: the filter on a namespaced command; a text reply suppresses the stub; the args field.
    15. Session end reasons `clear` and `resume`.
    16. The SessionStart command hook with matcher `compact`: fires after a plugin-triggered compaction; its input fields; the output shape; the plugin root variable expands; `node` is on PATH. (first run)
    17. The transcript still holds the pre-compaction assistant rows in the shape the hook scans.
    18. Whether the host re-attaches recently written files after compaction (the author asks the model after the compaction).
    19. The system prompt names a scratchpad folder; the model can write there without a prompt; which permission prompts the skill's steps raise.
    20. What "memory" is on this build and whether it is reloaded after compaction (the author asks the model after the compaction).
    21. The managed security plugin: assumed absent on this machine; recorded as not checked. A `bypassed by` line in the host's debug log would show otherwise.
    22. The memory band: atoms, the above-prompt render hook, colour names.
    23. The context window, from the token counts in the log, and the host's own auto-compact point.
    24. The `session.start` event fires at start and after a reload, and its `surface` field says terminal or desktop.
    25. At install, in step 7: whether a folder marketplace is read in place or copied, and which settings key the options are read from.
    26. Whether the drop return holds a message typed when no turn is running, and whether the prompt box is emptied then. The extended hold depends on it. The extra manual run with the 10-second delay observes it; without that run it is recorded as "not exercised".

    Rows whose outcome is always record: `scratchpad_dir` in the hook input; an origin field on turn events; the host's 10-second time limit on a command hook.

#### 17. `docs/skill-audit.md` (Create)

*   **Type / Scope**: Proposal list for the author.
*   **Proposed Changes**: One entry per proposed change to the skill or to the text in `ask.ts`: current text, new text, reason, and a status the author fills in. It starts from these fourteen candidates, none of which is approved:

    1.  Correct the stale sentences that say the handoff is re-injected after compaction (ref L860, L1282; skill L66). Only pointer lines are injected.
    2.  Require `handoff.md` to name each overflow file written, with its path.
    3.  Allow a reference only to something that exists on disk or in git; otherwise copy the item in.
    4.  Give tried-and-rejected options and the user's session preferences a stated place.
    5.  Revisit the 40 to 60 line target.
    6.  A rule sent to memory also gets one line in `session-rules.md` or the handoff.
    7.  Where the skill says what to do with a fact the conversation does not establish (skill L23), put marking it "[unverified]" before omitting it.
    8.  Give forced mode a block for work in flight.
    9.  Rename the `mode` field in the handoff's header to `handoff mode`, so it is not read as the plugin's mode.
    10. Show the last step's reply lines without list numbers or inline code.
    11. Remove vocabulary from the original project ("see spec 4.15", "the rule against quoting agent IDs").
    12. Revisit "Leave out evidence pointers unless the next step needs them" (skill L59), which can drop the source of a claim a later session needs to re-check.
    13. Give the files the session created a stated place.
    14. Give a procedure the session must repeat, with its exact settings, a stated place.

#### 18. `tests/helpers.ts` and `tests/marker-cases.ts` (Create)

*   **Type / Scope**: Shared test data; not test files.
*   **Proposed Changes**: `helpers.ts` holds the original's four helpers (ref L695): `CFG`, a standard config; `end(tokens, over)`, a turn-end event; `at(phase, over)`, a state in a given phase; and `kinds(effects)`, the effect types in order. `marker-cases.ts` is one table of reply texts with an expected result for each of the two parsers, including a marker in a three-backtick fence, in a four-backtick fence, inside a quote, mid-sentence, with Windows line endings, as a Markdown link, and a `MEMORY-WRITTEN` rule that contains colons (ref L689).

#### 19. `tests/markers.test.ts`, `tests/inject.test.ts` (Create)

*   **Type / Scope**: Unit tests.
*   **Proposed Changes**: `markers.test.ts` runs the shared table against `parseMarkers`, plus the path rule. `inject.test.ts` runs the same table against `findHandoffPath`, and tests the pointer lines for each case in ref 1.15 with a fake file system, the cut at the 10,000-character pointer-line budget, which never splits a character, and that the budget constant is equal in the `.mjs` and `.ts` files.

#### 20. `tests/reducer-gate.test.ts`, `tests/reducer-ask.test.ts`, `tests/reducer-compact.test.ts`, `tests/reducer-hold.test.ts`, `tests/reducer-cancel.test.ts` (Create)

*   **Type / Scope**: Unit tests of `reducer.ts`, with expected results written from the reference.
*   **Proposed Changes**: The same five-file split as the original (ref 2.15), because each file maps to sections of the reference. The original's test counts are not a target.
    *   gate: thresholds at their boundaries, a missing token count, the loop guard, option defaults (ref 1.5, 1.6).
    *   ask: the countdown and ask, `NOT-NOW`, no marker, `HANDOFF-READY` from each phase, a bad path, the file check, backoff by turns and minutes, the hard threshold, memory notices, a refused ask (ref 1.7, 1.8, 1.11, 1.16).
    *   compact: each compact result, the forced fallback, the two failure counters and auto-pause, the two commands, reset (ref 1.7.4, 1.9, 1.12 to 1.14).
    *   hold: the hold rule, each release point, discard on reset (ref 1.10), and the rows for the extended hold listed below.
    *   cancel: a turn starting during the countdown, clearing the memory band, a `countdown.done` that arrives after the cancel, and a fresh countdown after a cancel (ref 1.7.2, ref L688).

    Rows for the extended hold. The reference has no line for them, so each cites the extended-hold entry in `docs/deviations.md`:

    *   a plain message is held in `verifying` with no turn id;
    *   held in `scheduled` after a passed file check;
    *   held in `scheduled` reached through the forced fallback;
    *   held when a handoff run by hand is accepted from `WATCH` or `BACKOFF`;
    *   not held in `calling` or in `rejected`;
    *   in each held state, a command, a message with attachments, a meta prompt and a message that is not from the prompt box pass;
    *   `compact.called` moves `scheduled` to `calling` with no effects, and changes nothing in `verifying`, in `rejected` or in any other phase;
    *   a rejected compact result that arrives in `calling` gives `rejected`;
    *   messages held in the wait are sent, after the run's own toast, on a success, a skip, a failed file check in a normal run, the forced second ask, the third rejection and a pause; they are discarded on reset;
    *   held in `scheduled` when a refused call is retried, after the turn end that set the retry timer;

    Each row cites the reference line or the deviations entry it was written from.

#### 21. `tests/ask.test.ts` (Create)

*   **Type / Scope**: Unit tests of `ask.ts`.
*   **Proposed Changes**: Compares `buildAsk` and `buildCompactInstructions` with the exact text in ref B.1 and B.2, as amended by approved audit entries.

#### 22. `tests/debug-line.test.ts` (Create)

*   **Type / Scope**: Unit tests of `debug-line.ts`, written before it.
*   **Proposed Changes**: One row per event type, checking the fields; a row for the load line; one row for each adapter kind (`turn`, `stat`, `compact`, `send`, `box`, `timer`); a row showing an ignored event still gives a line; a row showing reply text never appears in the output; rows for the near-miss flag (a marker word inside a fence, a marker word in another letter case, and a `NOT-NOW` beside a `HANDOFF-READY` that was found); a row showing a `handler.error` line carries the error text; a row showing a path with a space in it stays one value.

#### 23. `tests/register.test.ts` (Create)

*   **Type / Scope**: Adapter tests against the test runner's stand-in host. Expected results for the original behavior come from ref 2.5, by the same rule as the reducer tests. The tests of the debug log and the extended hold take theirs from items 9 to 11. Each test names its source.
*   **Proposed Changes**: Fourteen tests, one per entry:
    1.  The load line carries `PLUGIN_VERSION` (item 10).
    2.  A full run from threshold to compaction (ref 2.5).
    3.  A message typed over the ask turn is held and replayed (ref 2.5).
    4.  A debug log call that throws changes no state and no counter. The stand-in throws only on calls with `{ to: 'debug' }`, because `fail` and the `log` effect also call `$.ui.log` (item 10).
    5.  Desktop cause 1, a reply the plugin does not recognise, gives the log lines of its row in the cause table (item 11).
    6.  Desktop cause 2, a file check that fails, gives the log lines of its row (item 11).
    7.  Desktop cause 3, a compact call that is refused, gives the log lines of its row (item 11).
    8.  `/auto-compact:now` replies (ref 2.5).
    9.  `/auto-compact:pause` replies (ref 2.5).
    10. A held message is dropped with the reference's drop reason (ref 2.5).
    11. The prompt box is emptied only when it holds exactly the held text (ref 2.5), and the `box` line reports the host's `isFilled` value (item 10).
    12. A refused compact call is retried at the next main-agent turn end with the reason `answer` (ref 2.5). The result line appears in place of the original's "compaction rejected" debug line (item 10).
    13. A plain message submitted in the wait before the compact call, with no turn running, is held (item 9).
    14. A plain message submitted while the compact call is still pending is not held (item 9). The stand-in's `session.compact` returns a promise that the test resolves later. Only this shows that `compact.called` is dispatched before the call and not after it returns.

    Whether the stand-in host can keep a promise pending and move its timers forward has not been checked. The static rows of step 1 record what the test kit exports. If it cannot do either, the author rules before test 13 or 14 is changed.

#### 24. `tests/check-skill.mjs` (Create)

*   **Type / Scope**: Node script.
*   **Proposed Changes**: Reads `skills/handoff/SKILL.md` and fails if it no longer contains its name `handoff` in the front matter, the three marker words its reply uses (`HANDOFF-READY:`, `NOT-NOW:` and `MEMORY-WRITTEN:`), the folder name `auto-compact`, or the three file names the code depends on. It also fails if `PLUGIN_VERSION` in `hooks/lib/constants.ts` differs from the version in `plugin.json`. It is a Node script so that it does not depend on what file access the test runner gives a test.

#### 25. `tests/e2e/make-fixtures.sh`, `tests/e2e/settings.json`, `tests/e2e/CHECKLIST.md`, `tests/e2e/check.mjs` (Create)

*   **Type / Scope**: End-to-end check.
*   **Proposed Changes**:
    *   `make-fixtures.sh` creates `/private/tmp/auto-compact-e2e/` with twelve filler documents of about 20 KB each, as the original did (ref L697), and prints the command that starts the session with `--plugin-dir`, `--debug-file` and the settings file.
    *   `settings.json` is ref A.12: thresholds of 30,000 and 60,000 under the key `auto-compact@inline`.
    *   `CHECKLIST.md` is the steps the author follows, each with what should be seen. It uses one fixed test message, `E2E-HOLD-TEST reply with the one word received`, and includes ticking the hold toast. After the held message has been replayed it runs `/auto-compact:now` once with a focus text, to watch a handoff and a compaction started by the command, and then `/auto-compact:pause` once. After the compaction it has the author ask the model which files it can see without opening them and what memory it has loaded (host rows 18 and 20). It says where the debug file, the handoff file and the transcript are, for the checker. It ends with the extra run: raise `COMPACT_DELAY_MS` to 10,000 for that run only, type a second message in the wait after the handoff reply, record what the host does with it, and restore the constant. That run is not a pass condition.
    *   `check.mjs` is run as `node tests/e2e/check.mjs <debug file> <handoff file> <transcript file>`. It prints pass or fail for each of these conditions; the first eight are the conditions of Goals 1 and 2 that a file can show:
        1.  Goal 1, the ask: an event line with `ph=COUNTDOWN>ASKING`.
        2.  Goal 1, the handoff: a `turn.complete` event line with `markers=ready` and `pathok=1`, then a `stat` line with `ok=1`.
        3.  Goal 1, the compaction: an event line for `compact.called`, then a `compact` line with `result=done` whose `after` is at most 90 percent of its `before`.
        4.  Goal 1, the pointer lines: after the compaction the transcript holds a SessionStart hook output that contains the handoff path. If the transcript records no hook output, the check prints "not recorded", and the checklist has the author ask the model to quote the lines.
        5.  Goal 2, held: a `prompt.submit` event line whose `fx` contains `holdPrompt`.
        6.  Goal 2, the prompt box: a `box` line with `match=1 filled=1`.
        7.  Goal 2, kept out: the fixed test message is not in the handoff file, and not in the transcript between the ask and the compaction.
        8.  Goal 2, replayed: the fixed test message appears once as a user message after the compaction, and a `send` line shows `what=replay result=started`.
        9.  The command (host rows 3, 7 and 14): an event line for `command.now`, then a `send` line with `what=ask result=started`, then a second `compact` line with `result=done`.

        It then prints the value seen for each host-facts row a log line can show: rows 1, 4, 9, 10, 11 and 24. The row shapes of the transcript are taken from the transcript of the first live run in step 1.

#### 26. `README.md` (Create)

*   **Type / Scope**: User documentation.
*   **Proposed Changes**:
    *   what the plugin does, how to install it, the five options and the two commands;
    *   how to turn the debug log on;
    *   how the plugin is switched off for this repository, with the pause command as the fallback, and that a pause is lost on every reload and every new session;
    *   that `/auto-compact:pause` also frees a session that keeps holding messages;
    *   the known limits: a `~~~` fence is not recognised; held messages are thrown away on `/clear`, on a resume and on a plugin reload; a held message and one typed during the compaction can reach the model in either order.

#### 27. `.claude-plugin/marketplace.json` (Create)

*   **Type / Scope**: Local marketplace file.
*   **Proposed Changes**: Adapted from ref A.11: marketplace name `auto-compact-claude`, one plugin `auto-compact` with source `./`. Used as `claude plugin marketplace add <repository>` and `claude plugin install auto-compact@auto-compact-claude`. This form passes validation on 2.1.332. If the install step still refuses it, the file is removed and the repository is named in `CLAUDE_CODE_PLUGIN_DIRS` in the user settings.

### Verification Plan

*   **Compilation/Build**: None. The host loads the TypeScript module directly.
*   **Static Analysis & Linting**: `tsc -p .` with no errors, and `claude plugin validate . --strict` with no errors or warnings.
*   **Unit Tests**: `claude plugin test .` with every test passing, and `node tests/check-skill.mjs`.
*   **Test Coverage Requirement**: No percentage. Every row of the reference's case table (section 1.18) has a test row or a deviations entry saying why not.
*   **E2E/Integration**: `tests/e2e/make-fixtures.sh`, the manual run from `tests/e2e/CHECKLIST.md`, then `node tests/e2e/check.mjs` printing pass for every condition in Goals 1 and 2 that a file can show, with every item on the checklist ticked.
*   **Host re-check**: every row of `docs/host-facts.md` filled in, with no row left at stop.

--------------------------------------------------------------------------------

*Drafted with EGM*
