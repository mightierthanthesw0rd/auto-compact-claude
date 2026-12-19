# Roadmap

Work the plugin may take on later. Each entry says what the problem is, what is known about it, what was decided for now, and what would start the work. Nothing here is a promise. An entry leaves this file when it is built (then it is recorded in `docs/deviations.md`) or dropped.

## 1. Retired: a compaction refused while nothing is running waits for the user

Removed on 2026-12-19 (Alden): the v1.0.0 redesign removed the problem. A refused compaction command now returns the trigger to idle (`hooks/lib/trigger.ts`, the `command.finished` case) instead of leaving the run stuck in COMPACTING, and the held messages and wakes are gone; the next try waits for the next turn end, which is harmless while the session is idle. The full entry is in git history before this change. The number is kept so that references to entries 2 to 4 stay valid.

## 2. Skills and files from before a handoff compaction are not restored after it

**The problem.** When Claude Code compacts with its own summary, it re-attaches two things to the new context: the full text of the skills already used in the session (the `invoked_skills` attachment) and references to the files read most recently (`compact_file_reference`). When the plugin's `session.compact` hook supplies the new context, as every compaction does from v1.0.0 on, Claude Code re-attaches neither. The new context gets the same set a fresh session starts with: the `CLAUDE.md` instructions, the list of skills, the environment and the model.

**What a person would notice.**
- Skills still trigger on their own. The list of skills, with their descriptions, is re-attached, so a skill is picked up after a compaction as it would be at the start of a session. **[observed]**
- A skill that was already running loses its instructions. If a workflow skill was invoked before the compaction (a plan-execution, review or handoff skill, for example), its text is gone afterwards. The session knows about it only through what the handoff says, so it may stop following the skill's steps, or follow them from memory, unless it invokes the skill again. **[inferred]**
- Recently read files are not pointed back to. The session reads a file again when it needs it, which costs a tool call rather than correctness. The handoff's Pointers block covers part of this. **[inferred]**

**What was seen.** Live run L6a, 2026-12-18 (Claude Code 2.1.352), transcript `~/.claude/projects/-private-tmp-ac-live-L6-a/7248a1e5-….jsonl`:
- After a compaction that fell back to the built-in summary (boundary at row 283), the new context carried `invoked_skills` and 5 `compact_file_reference` attachments.
- After a handoff compaction (boundary at row 402), it carried `skill_listing`, `instructions`, `environment`, `model` and the other start-of-session attachments, and neither of those two.
- Asked for a codeword that a skill had produced before the compaction, the model answered from the handoff and said "I can't see the original skill output in my current context". The answer was right only because the handoff had recorded it.

**Where the results are kept.** The other live-test results were deleted after PR #8 merged; L6a's were kept as the evidence for this entry (Alden, 2026-12-18):
- The session transcript (durable): `~/.claude/projects/-private-tmp-ac-live-L6-a/7248a1e5-807b-473d-8ea2-b2b0bd80f843.jsonl`. Its folder also holds three other session files from the same run.
- The run folder: `/private/tmp/ac-live-L6-a/`, with the plugin's log (`ac.txt`), the grader's verdict (`check.txt`), the handoff the fork wrote (`handoff.md`) and Claude Code's debug log (`debug.log`). macOS clears `/private/tmp` on restart, so this folder may already be gone.
- A lasting copy, on the maintainer's machine only: `build/9_live_test_evidence/L6a/` holds those four files and the run's four session transcripts. `build/` is excluded from git, so this copy is not in the repository: the transcripts carry personal settings.

**What the host offers.** The hook's result (`SessionCompacted` in `index.d.ts`) has no field that asks Claude Code to re-attach these. It does say that a returned message that keeps the engine's `handle` "stands as the engine has it", so messages from the old transcript can be carried into the new context whole. **[types]**

**Decided for now.** v1.0.0 ships with this as a known limit, stated in its pull request (#8) (Alden, 2026-12-18). The handoff prompt asks for what the next session needs, and in L6a that was enough.

**A more robust fix.** These options can be combined:
1. **Restore the skill text in the hook's result (the main fix).** In `session.compact`, find the skills invoked in `e.messages` (the Skill tool calls and the skill text that follows each one), and add that text to the messages the hook returns, newest first, under a size cap like Claude Code's own. Either keep the engine's messages with their `handle`, or build one message per skill from its `SKILL.md`. This is the closest match to the built-in behavior. Open questions: how the skill text appears in `e.messages`, Claude Code's own cap per skill and in total, and whether skills used only by subagents should count. File references could be restored the same way, as a short list of the most recently read paths.
2. **Name the running skills in the handoff (cheap stopgap).** Add a "Skills in use" block to the handoff prompt: each skill invoked whose instructions still govern the work, with a line telling the next session to invoke it again before continuing. This depends on the fork and the next session doing it, but it also covers a skill that option 1's size cap leaves out.
3. **Ask Claude Code for a result field** that keeps its own post-compaction attachments (for example a list such as `['invoked_skills', 'compact_file_reference']`). This would be the cleanest fix, but it is outside this project's control.

**What would start the work.** Alden asked for it on 2026-12-18; it is the next candidate after v1.0.0 merges. The first step is a probe: invoke a skill, compact through the hook, and record how the skill text appears in `e.messages` (its shape and `handle`) and what Claude Code's built-in compaction puts in `invoked_skills`. Then a live test: a workflow skill is invoked, the session is compacted, and the next turn must follow a step that only the skill's text contains.

## 3. Retired: show the thresholds from inside Claude Code

Built in v1.1.0 (2026-12-19): `/auto-compact:thresholds` shows the options in effect, the context size and the trigger state; changing values goes through `/config`, which already lists the plugin's options, so the command takes no arguments. The full entry is in git history before this change. The number is kept so that references to entry 4 stay valid.

## 4. Retired: say so on screen when auto-compact compacts

Built in v1.1.0 (2026-12-19): after a compaction the plugin's own trigger started and whose handoff stood, a notice shows in the band above the prompt. The full entry is in git history before this change. The number is kept so that other references stay valid.

## 5. The handoff may list a slash command that already ran as a pending question

**The problem.** A slash command the user types (such as `/auto-compact:thresholds` or `/auto-compact:pause`) appears in the transcript as a command row, followed by a second row holding the command's output (`<local-command-stdout>`). The model writing the handoff can read the command row as a request it has not carried out yet, and list it under Awaiting User. The next session might then ask the user a pointless question, or run the command again.

**What was seen.** Once. In the v1.1.0 live CLI run (2026-12-19, Claude Code 2.1.353, Haiku), `/auto-compact:thresholds` ran and printed its output before a plugin compaction. The handoff said under Awaiting User: "Do you still want /auto-compact:thresholds run (it shows the auto-compact thresholds, context size and trigger state)? I have not run it." **[observed]** This was the only live run so far in which a plugin command ran before a handoff. The earlier runs (L4, L6a) had none, so how often this happens is unknown. **[observed]** The handoff prompt (`hooks/lib/prompts.ts`) gives no guidance on command rows. **[read]**

**Decided for now.** v1.1.0 ships with this as a known limit (Alden, 2026-12-19). **Testing is required before deciding whether to build a fix.**

**A possible fix.** Add a short paragraph to the handoff prompt. It would explain that command rows are things the user did in the interface, not requests to the model. A command whose output is shown has already run, so what the next session needs is the result, if anything. It would give close calls: pause, the thresholds command, a command that failed, and a command row with no visible output. The cost is about 800 more characters in every handoff request. The draft text is in the maintainer's notes (`build/10_thresholds_and_notice/`, not in the repository).

**What would start the work.** A measurement run: repeat the steps (run `/auto-compact:thresholds`, then force a plugin compaction) about 5 times with Haiku and 3 times with Sonnet. The estimated total is about $0.40, with a cap of $0.50. Count how many handoffs list the command as pending, then decide from that count whether to build the fix.
