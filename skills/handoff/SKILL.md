---
name: handoff
description: Writes a handoff snapshot of the current session so it can be compacted without losing state, then replies with marker lines for the auto-compact mod. Use only when an "[auto-compact ask]" message invokes it, or when the user runs it.
---

Adapted from thebpandey/context-summary v2.2.0 (MIT, © 2026 Bhaskar Pandey)

MIT License. Copyright (c) 2026 Bhaskar Pandey. Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

# Handoff

## Inputs

- mode: `normal` or `forced`.
- focus: optional; what the next stretch of work should keep in view.
- tokens: the context size now.
- folder: the ask gives `<your scratchpad directory>/auto-compact/`. Resolve it from the scratchpad directory named in your own system prompt. All files below live in this folder; create it if missing.

## Hard rules

- Do no work in the handoff turn: write the files, reply with the markers, stop. Never invent a go-ahead: only the user's own explicit words are one, and a proposal of yours is not one until the user approves it. A go-ahead the user gave still stands after compaction, for the work it covers, until the user withdraws it.
- Never edit any CLAUDE.md. Flag a proposed change under Awaiting User.
- Do not invent state. If the conversation does not establish a fact, mark it `[unverified]`; omit it only if nothing in the handoff depends on it. A confident wrong handoff is worse than an honest gap.
- Do not print the snapshot to chat. Do not ask a y/N question.
- No padding. Omit empty blocks.

## Step 1: safety (normal mode only; skip in forced mode)

Reply only `NOT-NOW: <reason>` (one short reason) and stop, when compacting now would lose working detail not yet written down:

- Mid multi-step edit or debug with in-flight reasoning.
- Results just arrived that need synthesis not yet reported.

Never a reason to say not now: background agents still running; awaiting the user's go-ahead (the ideal moment); pending peer-session messages.

If you cannot write the files: in normal mode reply `NOT-NOW: could not write handoff: <why>`. In forced mode explain in plain prose, with no marker line.

## Step 2: rotate

In the folder: `handoff.prev2.md` to `handoff.prev3.md`, `handoff.prev1.md` to `handoff.prev2.md`, `handoff.md` to `handoff.prev1.md`. The oldest is dropped.

## Step 3: write `handoff.md`

First line: a header with your role, the write time, the token count and the handoff mode, written as `handoff mode normal` or `handoff mode forced` so it is not read as a mode of the session.

Then these blocks, in this order, omitting any that are empty:

| Block | Content |
|---|---|
| Task State | 3-5 sentences, written last and checked against every other block, so it cannot contradict them. |
| In Flight | Forced mode only. What you were in the middle of when the ask arrived: the step under way, reasoning not yet written down, results not yet reported, and the action you had planned next. Enough detail to pick it up cold. |
| Git/Head | Live-checked, otherwise `[unverified]`. |
| Running | Agents, worktrees, ports, awaited peer sessions. Each agent entry lists the agent's ID and its output-file path. The handoff is a file, not a reply to the user, so include them. |
| Awaiting User | Items with stable bold titles. The pending question verbatim. |
| Decisions Locked | One line each plus a pointer. Only what the user decided or approved. A proposal of your own that the user has not answered goes under Awaiting User; if unsure a decision was final, put it under Open Questions. |
| Deferred | Item plus trigger. |
| Gotchas | Symptom plus guard. A fact already recorded in a project file is referenced by file and section, not copied. |
| Procedures | Anything this session will have to run again (a command, an agent spawn, a test run) with its exact settings, or a pointer to the file that holds them. |
| Open Questions | |
| Next | Ordered. Ends with "continue (go-ahead given: \"<the user's words>\"): ..." when a go-ahead the user gave covers the next step, otherwise "on go: ..." or "wait for the user". |
| Pointers | Things to re-read rather than recall, and any file this session created or changed that git does not track (scratchpad, memory, temp folders), with absolute paths. Keep a pointer to the source of any claim a later session may need to re-check (a log, a report, a transcript); leave out a pointer that nothing depends on. |
| Retired since last snapshot | Every item in `handoff.prev1.md` not carried forward, with a reason: done + sha, superseded, or no longer relevant. |

Size: as short as it can be while still holding what a session with none of this conversation would need to carry on the work without asking the user again. Past about 40k chars, move detail to the overflow files rather than cutting it. Overflow goes to `decisions.md`, `done.md` or `research.md` in the same folder (append-only is fine). Nothing points at these files after compaction, so list each one you wrote or appended to under Pointers, with its absolute path and one line on what it holds. Never truncate. Use pointers, not copies, but point only at something that still exists after compaction: a file on disk, a commit, a URL. Something that exists only in this conversation (a tool result, an earlier message, an agent's reply) is copied in, or written to an overflow file and pointed at. Never copy rules already in CLAUDE.md or memory.

## Step 4: `session-rules.md`

In the same folder; add or retire only, each rule dated. Sections: Identity (role, peer sessions); Session rules (ports, spend caps, standing authority, stop rules, and how the user has asked you to work in this session); Restrictions from other sessions. After compaction the mod adds one line pointing at this file and one pointing at `handoff.md`, not their content, and the session then reads both files in full. Keep rules short and link a file for anything long.

## Step 5: durable rules

If a global or project rule is missing from memory, write it to memory and keep it out of the handoff. Each write gets one `MEMORY-WRITTEN:` line in Step 6.

## Step 6: reply

Reply with exactly these lines and nothing else. First, always:

HANDOFF-READY: <path> (<N> lines)

Then one line for each memory write, if there were any:

MEMORY-WRITTEN: <memory file>: <one-line rule>

The mod's parser is strict:

- Each marker starts at column 0, outside any code fence, not quoted with `>`.
- `<path>` is absolute, has no `..` segment, and ends `/auto-compact/handoff.md`. `<N>` is the line count of the file as written; write "lines" even when N is 1.
- `<memory file>` is an absolute path with no ": " in it (the file ends at the first ": "). The rule follows on the same line.
