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

## 3. Show and change the thresholds from inside Claude Code

**The problem.** The person can't see the soft and hard thresholds without leaving the session. The values live in user settings (`pluginConfigs["auto-compact@auto-compact-claude"].options`; see the README's Options section), and the only place they show in effect is the `load` line in the debug log. Changing them means editing `settings.json` by hand or running `claude plugin configure` in a shell. Nothing in the session says how close the context is to either threshold until the countdown banner appears.

**What is known.** The plugin has one command today, `/auto-compact:pause`, and it is handled entirely by the mod (`commands/pause.md` tells the model to do nothing), so a mod-handled command is a pattern that already works. **[read]** The plugin reads its options at load. Whether a value changed mid-session takes effect without a reload, and whether a mod can write its own options back to user settings, are not yet checked. **[unverified]**

**What it would do.**
1. **Show.** A command, for example `/auto-compact:thresholds`, replies with the values in effect (`softThreshold`, `hardThreshold`, and the related `countdownSeconds` and `loopGuardTokens`), the current context size and how far it is from each threshold, and whether each value came from settings or is the default.
2. **Change.** The same command with arguments, for example `/auto-compact:thresholds soft=250000 hard=380000`, sets new values, and `/auto-compact:thresholds reset` puts them back to the defaults. It applies the same checks as the settings (a number of at least 1; a missing or out-of-range value falls back to its default) and says so when `hardThreshold` is at or below `softThreshold`, since every auto-compaction then skips the safety check.
3. **Scope.** Open choice: a change could last for this session only (like a pause) or be saved to user settings so new sessions use it. Saving is more useful; a session-only change is simpler and cannot leave settings in a bad state.

**Decided for now.** Nothing; requested by Alden on 2026-12-18.

**What would start the work.** A short probe of the host's mod API: how a command passes arguments to the mod, whether the mod can read and write its own options, and whether a changed option reaches the running trigger without a reload. The answers decide the scope choice above.

## 4. Say so on screen when auto-compact compacts, in the Desktop app

**The problem.** When the plugin compacts a session in Claude Code Desktop, the person sees a `/compact` message they never typed, then the "Compacted session" line. Nothing says that auto-compact sent it, or why. A person who doesn't know the plugin is installed, or forgot, has no way to tell where the command came from (Alden, 2026-12-18).

**What was seen.** Live run L4, 2026-12-18, Claude Code Desktop (2.1.353), Haiku, with the countdown off (`countdownSeconds` 0) and tiny thresholds. The plugin compacted after the first turn by itself: the turn ended at 23:09:37.5 and the `/compact` was queued about a second later. On screen there was a `/compact` message bubble and the "Compacted session · from 77.5K tokens" line, and nothing else. **[observed]** The transcript and screenshot are kept on the maintainer's machine in `build/9_live_test_evidence/L4-desktop/`.

**What is known.**
- The plugin shows a toast only when a handoff fails or falls back (`hooks/register.ts`); a compaction that works shows nothing of its own. **[read]**
- In the CLI, a countdown banner shows before the compaction (README, "How it works", step 2). Whether that banner shows in the Desktop app is not tested: L4 ran with the countdown off. **[unverified]**
- The command bubble is drawn by Desktop. Whether a plugin can label it, or start the compaction without one, is not known. **[unverified]**

**What it would do.** After a compaction the plugin started, show a short notice, for example a toast `auto-compact: compacted at 312k tokens; handoff saved` that names the handoff file. The notice could cover every surface, not only Desktop. If Desktop does not draw the countdown banner, show the countdown there another way, for example as a toast.

**Decided for now.** Nothing; requested by Alden on 2026-12-18.

**What would start the work.** A Desktop run with the default countdown (20 s), to see whether the banner and toasts show there, and a look at the host's types for a way to label a command a plugin runs.
