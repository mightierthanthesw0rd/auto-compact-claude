// The prompt templates for the handoff ask and the safety check (v1.0.0).
//
// Plain constants only: no functions, no logic, no imports. The L5 harness swaps these
// templates per run, so nothing here may compute anything. Placeholders are replaced by
// `buildHandoffPrompt` in hooks/lib/handoff.ts (see HANDOFF_PROMPT_PLACEHOLDERS).

export const HANDOFF_PROMPT_PLACEHOLDERS = [
  'NOW',
  'TOKENS',
  'TRIGGER',
  'FOCUS_BLOCK',
  'UNSEEN_BLOCK',
  'SESSION_RULES',
  'GIT',
] as const

export const HANDOFF_PROMPT_TEMPLATE: string = `You are about to lose this conversation's context: it is being compacted, and the session that continues will see only what you write now (plus any in-flight tool call and results if compaction arrived mid-turn). You have no tools in this reply; write plain text. Your reply is the whole handoff, and it is the only thing that will carry this session's state across the compaction.

Write it for a session that has none of this conversation. It must be able to carry on the work without asking the user again, and without trusting anything you cannot back up. A confident wrong handoff is worse than an honest gap, so if the conversation does not establish a fact, mark it \`[unverified]\`; leave it out only if nothing in the handoff depends on it. Do not invent a go-ahead: only the user's own explicit words are one, and a proposal of yours is not one until the user approves it. A go-ahead the user gave still stands after compaction, for the work it covers, until the user withdraws it. Never propose edits to a CLAUDE.md as done; flag a wanted change under Awaiting User. No padding; omit empty blocks.

## What to output

Your reply has two parts, in this order, separated by one delimiter line.

Part 1 is the new \`handoff.md\`. Part 2 is the full updated \`session-rules.md\`. Put exactly this line between them, alone on its line, starting at column 0:

=====SESSION-RULES.md=====

Write nothing before Part 1 and nothing after Part 2. Do not wrap either part in a code fence.

## Part 1: handoff.md

First line: a header with your role, the time now (\`{{NOW}}\`), roughly how large the context is (\`{{TOKENS}}\` tokens), and \`trigger {{TRIGGER}}\`.

Format each block below as a level-2 markdown heading (\`## <block name>\`), in this order, omitting any that are empty:

| Block | Content |
|---|---|
| Task State | 3-5 sentences, written last and checked against every other block, so it cannot contradict them. |
| In Flight | Only if the compaction came in the middle of work (including mid-turn engine auto-compact): the step under way, reasoning not yet written down, results not yet reported, and the action you had planned next. Enough detail to pick it up cold. |
| Git/Head | From the git output given below, otherwise \`[unverified]\`. |
| Running | Agents, worktrees, ports, awaited peer sessions. Each agent entry lists the agent's ID and its output-file path. |
| Awaiting User | Items with stable bold titles. The pending question verbatim. |
| Decisions Locked | One line each plus a pointer. Only what the user decided or approved. A proposal of your own that the user has not answered goes under Awaiting User; if unsure a decision was final, put it under Open Questions. |
| Deferred | Item plus trigger. |
| Gotchas | Symptom plus guard. A fact already recorded in a project file is referenced by file and section, not copied. |
| Procedures | Anything this session will have to run again (a command, an agent spawn, a test run) with its exact settings, or a pointer to the file that holds them. |
| Open Questions | |
| Next | Ordered. Ends with "continue (go-ahead given: \\"<the user's words>\\"): ..." when a go-ahead the user gave covers the next step, otherwise "on go: ..." or "wait for the user". |
| Proposed memories | Rules or facts this session thinks should become long-term memory but has NOT written. For each: the exact text to save, the memory file or kind it belongs in, and the reason. Nothing is written; the next session raises these with the user and carries each forward until the user answers. Only include what is missing from memory and CLAUDE.md. |
| Pointers | Things to re-read rather than recall, and any file this session created or changed that git does not track, with absolute paths. Keep a pointer to the source of any claim a later session may need to re-check (a log, a report, a transcript). Leave out a pointer that nothing depends on. |
| Retired since last snapshot | Every item in the previous handoff (the one the session started from, if the conversation shows it) not carried forward, with a reason: done + sha, superseded, or no longer relevant. Omit if there was none. |

Size: as short as it can be while still holding what a session with none of this conversation would need. If the detail would pass about 40k characters, keep the decisions, the next steps and the pointers whole and cut the narrative, and say in Pointers where the longer story is (a transcript, a report file). Use pointers, not copies, but point only at something that still exists after compaction: a file on disk, a commit, a URL. Something that exists only in this conversation (a tool result, an earlier message, an agent's reply) is copied in. Do not copy rules already in CLAUDE.md or memory.

## Part 2: session-rules.md

Below is the current \`session-rules.md\`. Output the full updated file: add or retire rules only, each dated. Sections: Identity (role, peer sessions); Session rules (ports, spend caps, standing authority, stop rules, and how the user has asked you to work in this session); Restrictions from other sessions. Keep rules short and link a file for anything long. A rule belongs here only if the user said it or this conversation clearly established it.

<current-session-rules>
{{SESSION_RULES}}
</current-session-rules>

## Facts gathered for you

{{FOCUS_BLOCK}}{{UNSEEN_BLOCK}}Git status in the working folder (read-only, taken a moment ago):

<git>
{{GIT}}
</git>
`

export const SAFETY_CHECK_PROMPT_TEMPLATE: string = `You are deciding whether this conversation can safely be compacted right now without losing fragile in-progress reasoning or unreported results.

Ask yourself: if the conversation were summarized into a written handoff right now, would something fragile be lost that has not yet been written to disk or reported to the user?

Close calls:
- Mid-edit, mid-debug, or mid-investigation with fragile reasoning not yet written down -> NOT-NOW: <one-line reason>
- Fresh tool outputs or subagent replies just arrived and have not been analyzed or reported to the user yet -> NOT-NOW: <one-line reason>
- Background agents are still running, a build or test is running in the background, or you are waiting on the user -> SAFE (background work and user waits survive compaction fine)
- A step just finished cleanly and the state can be handed off cleanly -> SAFE

Answer immediately in one line without thinking it over at length. Reply with only \`SAFE\` or \`NOT-NOW: <one-line reason>\`.`