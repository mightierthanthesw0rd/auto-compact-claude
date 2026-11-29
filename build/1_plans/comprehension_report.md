# Stage 6: Comprehension Test

* **Target:** `build/1_plans/auto-compact-rebuild-design.md`, feature range lines 1 to 348 and detailed range lines 349 to 604, as the file stood after the stage 5 changes
* **Date:** 2026-11-29
* **Reviewer:** `egm-comprehension` (completed), Opus 5.5 at high effort, fresh context
* **Context given:** none. The reviewer read only the design and its persona file. No document standard applies to this stage.
* **Usage reported:** 37,984 tokens.

## What this proposes

The document plans a rebuild of the auto-compact plugin for Claude Code, in its own repository, for the author's daily use in the CLI on build 2.1.332. The original plugin's design is kept: a pure reducer, a thin adapter, a SessionStart command hook and a handoff skill. Most files are copied from a reference recovered from photographs (Appendix A). The two recovered TypeScript files are used almost unchanged. Four things are added:

- a re-check of the host facts on 2.1.332, using the plugin itself rather than a separate probe plugin;
- tests written from the reference's description, plus a manual end-to-end check driven by a script;
- an always-on debug log that can tell the three possible causes of the Desktop failure apart;
- an audit of the handoff skill, which ends in a list of proposed changes the author approves one at a time.

Changes in behavior are limited to log lines. Every departure from the sources is recorded in `docs/deviations.md`.

## How the existing system works, per this document

When a turn ends with the context at or above a threshold, the plugin shows a countdown banner. If no new turn starts, it sends the model an "ask" to run the handoff skill. The skill writes the session's working state to a handoff file and replies with a `HANDOFF-READY` line. Between the soft and hard thresholds the model may reply `NOT-NOW`, and the plugin asks again later. While the handoff is being written, messages the user types are held. The plugin then checks that the file exists and is not empty, and calls compact after a 1-second timer. A separate Node script, run by the host on SessionStart(compact), finds the handoff folder in the transcript and prints two pointer lines. After that the held messages are sent as one user message. The original repository is lost. What remains is a reference transcribed from photographs with passages marked UNSURE, the two source files and the skill. The plugin is known to fail silently in Claude Desktop.

## Result

The reviewer could paraphrase every section, so there is no blocker. Seven majors and eight nits. They are about project terms that are never defined, links missing between sections, and one contradiction in the build order.

The main session compared the paraphrase with the intent and found no error in it.

## Findings

Line numbers are the reviewer's, from the 604-line file.

### 1 (Major): thresholds and "the five options"

*Range: feature (L101, L113-115, L254, L265, L137) and detailed (L377, L546, L586).*

The Overview talks about "a threshold". CUJ 1 and CUJ 3 then bring in "soft" and "hard" thresholds. Number pairs appear later, but the document never says which is soft and which is hard, and never names their option keys. "The five options" are mentioned three times, but only `countdownSeconds` is named. A reader cannot write the settings file or check the gate tests without this.

### 2 (Major): the memory band and memory notices

*Range: both (L69, L140, L382, L474, L509, L547).*

"Memory band", "memory notices", `memoryNotices` and "memory prefix glyph" are not defined. A reader cannot tell what the band shows, who writes to it, or how it relates to the "memory" in L48 and in checklist row 20.

### 3 (Major): where the handoff file lives, and "the path rule"

*Range: feature (L18, L103, L229, L274, L345) and detailed (L404-407, L473, L498, L547).*

The document never says where the handoff file is or how the plugin learns its path. A reader has to piece it together from five places. "The path rule" is used in tests and in a deviation ruling, but what makes a path acceptable is never stated. The rule matters for safety, because it decides which files the plugin will accept before it compacts.

### 4 (Major): the reducer's state vocabulary

*Range: detailed mainly (L436-441, L527-528, L547-549) and feature (L115).*

The debug-line fields depend on concepts that are never introduced: the phases (only `ASKING` and `COMPACTING` appear, in the example line), "mode", "the compaction step", "the four counters", "the forced fallback", "reset" and "the loop guard". CUJ 3 says "the ask is forced", but nothing connects that to a mode. A short list of phases, modes and counters in the Technical Plan would fix this.

### 5 (Major): held messages when no compaction happens

*Range: feature (L19, L57, L109) and detailed (L549).*

The Overview, CUJ 2 and Goal 2 say held messages are sent "after compaction". The hold tests cover "each release point" and "discard on reset", so there are other release points and messages can be discarded. The document never says what they are. A message typed during a run that then fails might be released, delayed or lost, and the feature range does not say which.

### 6 (Major): overflow files, the rules file, `handoff.prev1.md`

*Range: feature (L48, L103, L274) and detailed (L521, L525).*

The case against the skill depends on "overflow files", which are never defined. "The rules file" can be matched to `session-rules.md` only through L274, and neither file's purpose is explained. `handoff.prev1.md` is listed with no explanation. Audit candidates 2 and 6 cannot be judged without these.

### 7 (Major): build step 1 contradicts step 3

*Range: detailed (L357, L359, L417, L428).*

Step 1 says "Create files 1 to 16 below". That includes item 10 with its debug calls and item 11, `debug-line.ts`, which is "written test-first". Step 3 writes the test, then `debug-line.ts`, then adds the calls. Taken literally, step 1 makes the test-first rule impossible.

### 8 (Nit): when a stop outcome applies

*Range: feature (L202) and detailed (L357, L477, L600).*

L202 defines "stop" by category. L477 says stop applies only to rows marked "first run". Row 6 is not marked, yet the hold rule depends on it. The document does not say what happens if a step-5 row shows a change that L202 would call a stop.

### 9 (Nit): "the managed security plugin"

*Range: feature (L72, L76, L292) and detailed (L472, L508).*

It is the reason the original used a command hook, and its absence is the premise of Alternative C. The document never says what it is.

### 10 (Nit): host API names

*Range: feature (L92-93) and detailed (L418, L488, L493, L501, L566).*

`h`, `$`, `register(on, options)`, "the runner's stand-in host", "the drop return", "dontAsk", "atoms" and "the above-prompt render hook" are used without saying what they are.

### 11 (Nit): constants and transcription details

*Range: detailed (L396, L412, L540).*

"The pointer-line budget", "the ask tag", "the cut that never splits a character" and "the three cut-off comments" are not explained.

### 12 (Nit): the two pointer mechanisms

*Range: feature (L19, L71, L284-287).*

The Overview mentions only the hook's pointer lines. The pointer line inside the compact instructions first appears as a Non-Goal, and only Alternative B explains how the two relate.

### 13 (Nit): the prompt box after a drop

*Range: detailed (L495) against feature (L17).*

The Overview says the plugin empties the prompt box. Row 8 suggests it also fills it. The document does not say when or why.

### 14 (Nit): the near-miss flag in the Desktop cause table

*Range: feature (L228).*

A near-miss means the plugin did see reply text that failed the marker grammar. That does not fit the cause "never sees the reply".

### 15 (Nit): process and naming terms

*Range: both (L262, L294, L324, L330, L336).*

The `@inline` suffix is not explained. "The drafting session" and "six of the seven brainstorm reviewers" refer to a process the document does not describe. "The load line" is used before it is defined.

The reviewer did not check the document against the reference, the recovered code or the brief, as the task required.

## Main session notes

These are the main session's actions. They are not reviewer output.

Every finding is a gap in definitions or a contradiction in the text. None needs a design decision, so the fixes were applied without a separate approval. Each definition was taken from the reference or the recovered code.

### Applied to the design

* **Findings 1 to 6, 9, 10, 12, 13, and parts of 11 and 15:** a new section, "Terms and existing behavior", in the Technical Plan, before "Which source wins". It defines the host plugin API, the five options, mode, the six phases, the compaction step, the four counters, the loop guard, reset, the markers, where the handoff lives and the path rule, the other files in the handoff folder, memory notices and the memory band, what happens to held messages when a run does not compact, the two kinds of pointer line, the ask tag, and the managed security plugin.
* **Finding 1:** the Overview now names the soft threshold and its default.
* **Finding 5:** the Overview now says held messages are sent when a run ends without compacting.
* **Finding 7:** step 1 now creates files 1 to 16 except item 11, with item 10 as the plain copy.
* **Finding 8:** a stop outcome applies to any row whenever it is seen; "first run" marks the rows checked early.
* **Finding 13:** row 8 now says the box is emptied by filling it with empty text.
* **Finding 14:** the first cause is now "The plugin never sees the reply, or does not recognise it".
* **Finding 15:** the load line is introduced where it is first used.

### Not applied

* **Finding 11, in part:** "the cut that never splits a character" and "the three cut-off comments" are left as they are. Each is explained in its own item well enough for the builder.
* **Finding 15, in part:** "the drafting session" and "the brainstorm reviewers" stay. They appear only in the Alternatives section as the record of who rejected what.

The design is now 625 lines. The implementation plan starts at line 370.
