# Roadmap

Work the plugin may take on later. Each entry says what the problem is, what is known about it, what was decided for now, and what would start the work. Nothing here is a promise. An entry leaves this file when it is built (then it is recorded in `docs/deviations.md`) or dropped.

## 1. Retired: a compaction refused while nothing is running waits for the user

Removed on 2026-12-19 (Alden): the v1.0.0 redesign removed the problem. A refused compaction command now returns the trigger to idle (`core/trigger.ts`, the `command.finished` case) instead of leaving the run stuck in COMPACTING, and the held messages and wakes are gone; the next try waits for the next turn end, which is harmless while the session is idle. The full entry is in git history before this change. The number is kept so that references to entries 2 to 4 stay valid.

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

## 5. The handoff may misstate the plugin's own slash commands

**The problem.** When the user runs `/auto-compact:thresholds` or `/auto-compact:pause`, the handoff written at the next plugin compaction can get the command wrong. It may say the command was not run, ask whether it should still be run, or credit the user's next message to the command. The next session might then ask the user a pointless question or run the command again. Nothing else is affected: pause, the thresholds and the trigger state live in the plugin, not in the handoff. **Low priority.**

**The cause.** Both commands answer with `isTextDisplayOnly: true` (`claude-code/register.ts`, the pause and thresholds `command.run` hooks). Claude Code's plugin types say such an answer "is drawn and kept, and goes in no request". So the model sees the user's command row but never the output the user saw, and the handoff writer has to guess. **[read]** The handoffs that mention the command say exactly that: no output was visible to them. **[observed]**

**What was measured** (2026-12-19, Claude Code 2.1.353; scenario: run `/auto-compact:thresholds`, send one prompt, force a plugin compaction):
- v1.1.0 as shipped: 2 of 7 handoffs misstated the command. The first Haiku run said "I have not run it". The one Sonnet run said the command was not run, and that its arguments asked for the file reads that were really the next prompt. The other 5 Haiku runs did not mention it. **[observed]**
- With a paragraph added to the handoff prompt telling the writer that a command whose output is shown has already run: 3 of 4 handoffs were still wrong (both Sonnet runs said the output was not visible; one Haiku run listed "did it run?" as an open question), and they spent more lines on the command. The paragraph was dropped. Its premise was wrong because the output is never shown to the model. It also misread skills run as slash commands, which are followed by instructions rather than output. **[observed]**
- Evidence on the maintainer's machine (not in the repository): `build/10_thresholds_and_notice/live/`, `roadmap5-measure/` and `roadmap5-fix/`.

**Decided for now.** Left as a known limit (Alden, 2026-12-19): the stakes are a pointless question after a handoff.

**The likely fix.** Remove `isTextDisplayOnly` from both answers, so the output goes into the model's requests the way a built-in command's output does. An earlier plugin command (`/auto-compact:now`, `docs/host-facts.md` row 14) answered with text and no flag. Its output reached the model and started no turn, but that was on an older Claude Code build. **[observed then]** If that no longer holds, the alternative is to keep the flag and add a short `context` note, which Claude Code passes to the model but does not show the user.

**What would start the work.** A real session where the misstatement caused wrong work, or another change to these commands. Check with one live run that the unflagged answer starts no model turn, then repeat the scenario above (about $0.50 with 2 Sonnet and 2 Haiku runs).
