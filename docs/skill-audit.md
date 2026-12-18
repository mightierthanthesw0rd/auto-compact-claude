# Skill audit

> **Status (v1.0.0).** Superseded by the v1.0.0 redesign and kept as history. The handoff skill (`skills/handoff/SKILL.md`) was removed in v1.0.0: the handoff is now written by the fork prompt in `hooks/lib/prompts.ts`, and the ask-text file `hooks/lib/ask.ts` no longer exists either. The entries below record rulings about the v0.x skill only.

Proposed changes to the handoff skill (`skills/handoff/SKILL.md`) and to the text the plugin sends (`hooks/lib/ask.ts`). Nothing here is applied. The author approves or rejects each entry; each approved entry is then applied as its own change, and `node tests/check-skill.mjs` is run after it.

Line numbers refer to the two files at commit `4dc6004`. The skill is still identical to the recovered copy (`build/0_xfer_photos/handoff-SKILL.md`).

Entries 1 to 14 are the fourteen candidates of design item 17, under the same numbers. Candidates 1 and 4 each cover two unrelated places and are split into `a` and `b`. Entries 15 and 16 come from the read-through. That makes 18 entries. Two carry "recommend reject": 6 and 15.

## How to read an entry

- **Current text** and **New text** are exact. They are shown in fences here; the fence is not part of the text.
- **Touches code-pinned text?** The pinned text is what `tests/check-skill.mjs` looks for in the skill: the three reply markers (`HANDOFF-READY:`, `NOT-NOW:`, `MEMORY-WRITTEN:`), the folder name `auto-compact`, and the file names `handoff.md`, `session-rules.md` and `handoff.prev1.md`. "Yes" means the changed sentence contains one of them. No entry removes one, so the check passes after every entry.
- **Status** is `pending` until the author rules.
- Each claim in a reason is marked **observed** (seen in a run), **read** (read in the code or a source file) or **inferred**.

Three things apply to more than one entry:

- **The two `ask.ts` entries (1a, 15)** change text that the reference prints (ref A.5, B.1, B.2). The reference is never edited, so each one that is approved needs an entry in `docs/deviations.md`. No test pins this text yet; the ask tests will, so these are cheapest to decide now.
- **Several entries touch the same line** but different sentences of it, so they can be applied in any order: 2, 3, 5 and 6 on skill L62; 1b and 4b on skill L66. Entries 4a, 8, 13 and 14 each add one row to the table at skill L48-60.
- **Smaller models.** The author's default model is now Haiku 5.5. The only live run so far was on Opus 5.5, which followed the current skill and ask correctly (observed, `docs/host-facts.md` row 4). Nothing below has been observed on Haiku. Where an entry says a smaller model is more likely to do something, that is inferred.

---

## 1a. The compaction instructions say the handoff is re-injected

- **File:** `hooks/lib/ask.ts` L34
- **Current text:**
  ```text
  A handoff snapshot and the session rules will be re-injected after compaction, so keep the summary short. Preserve any pending question to the user verbatim. Never imply a go-ahead.
  ```
- **New text:**
  ```text
  After compaction the session is given the paths of a handoff snapshot and of the session rules, and reads both files from disk, so keep the summary short. Preserve any pending question to the user verbatim. Never imply a go-ahead.
  ```
- **Reason:** The sentence is false. After compaction the plugin adds one line per file that names the file and its write time; it never adds the file's content (read, `hooks/lib/inject-format.mjs` L28-29; observed in the first run, where the added text was 535 characters in two lines, host row 16). In that run the host did not re-attach the handoff file either (observed once, host row 18). The instruction to keep the summary short stays, because the session does read both files. The sentence appended at L36, which tells the summary to end with a fallback line, is not changed. No known effect on a smaller model.
- **Touches code-pinned text?** No. `check-skill.mjs` does not read `ask.ts`. Needs a deviations entry (ref L860 and L1282).
- **Status:** approved — applied 13d1426

## 1b. The skill says `session-rules.md` is injected in full

- **File:** `skills/handoff/SKILL.md` L66, last sentence
- **Current text:**
  ```text
  The injection budget after compaction is 10,000 chars in total, with `session-rules.md` injected first and in full, so keep rules short and link a file for anything long.
  ```
- **New text:**
  ```text
  After compaction the mod adds one line pointing at this file and one pointing at `handoff.md`, not their content, and the session then reads both files in full. Keep rules short and link a file for anything long.
  ```
- **Reason:** Same fact as 1a. The 10,000-character figure is now only a guard against very long paths (read, `inject-format.mjs` L7-8), so it tells the writer nothing useful. The advice to keep rules short still holds, because the file is read whole after every compaction. "The mod" is the skill's own word for the plugin (L3, L79).
- **Touches code-pinned text?** Yes. The current sentence names `session-rules.md`; the new text calls it "this file" and names `handoff.md`. The `session-rules.md` token survives elsewhere (the Step 4 heading, L64), so `check-skill.mjs` still passes.
- **Status:** approved — applied 28caafa

## 2. Overflow files are not required to be named in the handoff

- **File:** `skills/handoff/SKILL.md` L62, second sentence
- **Current text:**
  ```text
  Overflow goes to `decisions.md`, `done.md` or `research.md` in the same folder (append-only is fine; they are never injected).
  ```
- **New text:**
  ```text
  Overflow goes to `decisions.md`, `done.md` or `research.md` in the same folder (append-only is fine). Nothing points at these files after compaction, so list each one you wrote or appended to under Pointers, with its absolute path and one line on what it holds.
  ```
- **Reason:** After compaction the session is pointed at two files only. An overflow file the handoff does not name is lost in practice. In the trial of 2026-11-28, 13 of 25 answers came from overflow files and memory, and they were reachable only because the writer added a pointer the skill does not ask for (observed, one sample; `build/1_plans/concepts_brief.md` L71-85). "They are never injected" is dropped because, since decision 37, nothing is.
- **Touches code-pinned text?** No. The three overflow names are not checked.
- **Status:** approved — applied 401ff04

## 3. A pointer may name something that compaction destroys

- **File:** `skills/handoff/SKILL.md` L62, fourth sentence
- **Current text:**
  ```text
  Use pointers, not copies.
  ```
- **New text:**
  ```text
  Use pointers, not copies, but point only at something that still exists after compaction: a file on disk, a commit, a URL. Something that exists only in this conversation (a tool result, an earlier message, an agent's reply) is copied in, or written to an overflow file and pointed at.
  ```
- **Reason:** "See the test output above" points at text the compaction removes. The current sentence does not rule that out (read). Not seen to go wrong in the trial or the first run. The new text gives a list of what survives instead of leaving it to judgment, which is the easier form for a smaller model to follow (inferred).
- **Touches code-pinned text?** No.
- **Status:** approved — applied 7ed941a

## 4a. No place for options that were tried and rejected

- **File:** `skills/handoff/SKILL.md`, a new table row after L55
- **Current text** (the row it follows, unchanged):
  ```text
  | Deferred | Item plus trigger. |
  ```
- **New text** (the added row):
  ```text
  | Tried and Rejected | Option plus why it was dropped, one line each, so it is not tried again. |
  ```
- **Reason:** In the trial no block fit this, and the writer put it in an overflow file by stretching that file's purpose (observed, one sample). A session that forgets a rejected option tends to propose it again. Each of 4a, 8, 13 and 14 adds a row to a table of eleven. A smaller model is more likely to fill every row, or to write empty headings, as the table grows (inferred); the rule "omitting any that are empty" at L46 is the guard, and the Haiku pass will show whether it holds.
- **Touches code-pinned text?** No.
- **Status:** rejected (the author, 2026-11-29): re-proposal of rejected options was never observed; as worded the block acts as a permanent ban with no expiry; an important rejection fits Decisions Locked as "chose X over Y, because...". Revisit with a reason and a reconsider-condition if a re-proposal loop is seen.

## 4b. No place for how the user asked the session to work

- **File:** `skills/handoff/SKILL.md` L66, inside the second sentence
- **Current text:**
  ```text
  Session rules (ports, spend caps, standing authority, stop rules)
  ```
- **New text:**
  ```text
  Session rules (ports, spend caps, standing authority, stop rules, and how the user has asked you to work in this session)
  ```
- **Reason:** A preference stated in the session ("ask one question at a time", "plain words") is not a port, a cap, an authority or a stop rule, so the list does not invite it. In the trial the writer put such preferences here anyway (observed, one sample). This file is the right place: it is read first after every compaction.
- **Touches code-pinned text?** No. The line names `session-rules.md`, but not in the changed words.
- **Status:** approved — applied c8dcdef

## 5. The 40 to 60 line target

- **File:** `skills/handoff/SKILL.md` L62, first sentence
- **Current text:**
  ```text
  Size: target 40-60 lines; soft cap 80 lines or about 8k chars, whichever comes first.
  ```
- **New text:**
  ```text
  Size: as short as it can be while still holding what a session with none of this conversation would need to carry on the work without asking the user again. Past about 40k chars, move detail to the overflow files rather than cutting it.
  ```
- **Reason:** The line limits bind long before the character cap: the trial's handoff was 54 lines and 4,107 characters, about half the cap (observed). The line figures and the 8k cap both date from when the handoff's content was injected under a 10,000-character budget. Now the file is read from disk (read, `inject-format.mjs` L1-8), and 8k characters is about 2,000 tokens, under 1% of the soft threshold the author uses (250,000). The new text replaces the target with a test the writer can apply: what a session with none of this conversation would need. A test is easier to follow than a target and two caps, and a smaller model is more likely to cut content to reach a stated target (inferred). One figure is kept, as the point where detail moves to the overflow files and not as a limit on what is recorded. It is kept because `handoff.md` is rewritten whole at every compaction, while the overflow files are only added to, so a very long handoff means more rewriting and more chances to drop something (inferred). 40k characters is about 10,000 tokens. The author chose it on 2026-11-29 over the 20k first proposed, as a ceiling and not a target; the author also reports that the model does worse after a compaction, which argues for a fuller handoff. How long a 40k handoff takes to write has not been measured; messages typed during the ask turn are held until it ends. "No padding" at L25 still stops a short session from being stretched. Entries 4a, 8, 13 and 14 add blocks and need the room.
- **Touches code-pinned text?** No.
- **Status:** approved (the author, 2026-11-29, in `ac-plan-sesh`; wording and the 40k figure) — applied 6dda51e

## 6. A rule sent to memory also gets a line in `session-rules.md`

**Recommend reject.**

- **File:** `skills/handoff/SKILL.md` L70, and L62 last sentence
- **Current text:**
  ```text
  If a global or project rule is missing from memory, write it to memory and keep it out of the handoff. Each write gets one `MEMORY-WRITTEN:` line in Step 6.
  ```
  ```text
  Never copy rules already in CLAUDE.md or memory.
  ```
- **New text** (if approved despite the recommendation):
  ```text
  If a global or project rule is missing from memory, write it to memory and keep it out of the handoff. Also add one dated line to `session-rules.md` that names the rule and its memory file. Each write gets one `MEMORY-WRITTEN:` line in Step 6.
  ```
  ```text
  Never copy rules already in CLAUDE.md or memory, apart from the one line Step 5 asks for.
  ```
- **Reason for the candidate:** In the trial a rule that went to memory came back only because the reader opened the memory files (observed).
- **Reason to reject:** That reader was a subagent started with no memory. A real session gets its memory index back after a compaction without doing anything: in the planning session the index was back in context after a compaction on 2026-11-29 (observed). So the case the candidate guards against does not arise where memory is on, and the change adds a copy of something the same paragraph says not to copy. One gap remains: a model that writes the memory file but not its index line. The `MEMORY-WRITTEN` notice shows the user that file's name, which is the existing guard.
- **Touches code-pinned text?** Yes, if applied: L70 names `MEMORY-WRITTEN:` (kept) and the new text adds `session-rules.md`.
- **Status:** rejected (the author, 2026-11-29): memory returns after compaction on its own (observed twice); the change duplicates rules the skill says not to copy.

## 7. "Omit" is listed before "[unverified]"

- **File:** `skills/handoff/SKILL.md` L23
- **Current text:**
  ```text
  Do not invent state. If the conversation does not establish a fact, omit it or mark it `[unverified]`. A confident wrong handoff is worse than an honest gap.
  ```
- **New text:**
  ```text
  Do not invent state. If the conversation does not establish a fact, mark it `[unverified]`; omit it only if nothing in the handoff depends on it. A confident wrong handoff is worse than an honest gap.
  ```
- **Reason:** An omitted fact leaves no trace; a marked one tells the next session what to check. Given two options with no rule between them, a model tends to take the first, and a smaller model more so (inferred). The new text gives the rule.
- **Touches code-pinned text?** No.
- **Status:** approved — applied c2bc3ac

## 8. Forced mode has no block for work in flight

- **File:** `skills/handoff/SKILL.md`, a new table row after L50
- **Current text** (the row it follows, unchanged):
  ```text
  | Task State | 3-5 sentences, written last and checked against every other block, so it cannot contradict them. |
  ```
- **New text** (the added row):
  ```text
  | In Flight | Forced mode only. What you were in the middle of when the ask arrived: the step under way, reasoning not yet written down, results not yet reported, and the action you had planned next. Enough detail to pick it up cold. |
  ```
- **Reason:** In normal mode the skill refuses to compact in two cases: a multi-step edit or debug with reasoning not yet written down, and results not yet reported (L31-32). Forced mode skips that step (L27), so those are the cases it compacts through, and no block asks for that content (read). Forced mode applies at the hard threshold and for `/auto-compact:now` (read, ref L224). The row records the work; it does not resume it, so it does not conflict with "Never resume work" (L21). See 4a on adding rows.
- **Touches code-pinned text?** No.
- **Status:** approved (the author, 2026-11-29: own block, option a) — applied 96393cd

## 9. "mode" in the header is read as the session's mode

- **File:** `skills/handoff/SKILL.md` L44
- **Current text:**
  ```text
  First line: a header with your role, the write time, the token count and the mode.
  ```
- **New text:**
  ```text
  First line: a header with your role, the write time, the token count and the handoff mode, written as `handoff mode normal` or `handoff mode forced` so it is not read as a mode of the session.
  ```
- **Reason:** In the trial the reader with no context was confused by "mode normal" in the header (observed, one sample). The host has modes of its own (plan mode, permission modes), so the bare word is ambiguous.
- **Touches code-pinned text?** No. The header is written into `handoff.md`; the plugin never reads it (read, `inject-format.mjs` L3).
- **Status:** approved — applied 44688a9

## 10. The reply lines are shown as a numbered list in inline code

- **File:** `skills/handoff/SKILL.md` L74-77
- **Current text:**
  ```text
  Reply with exactly these lines and nothing else:

  1. `HANDOFF-READY: <path> (<N> lines)`
  2. Then zero or more, one per memory write: `MEMORY-WRITTEN: <memory file>: <one-line rule>`
  ```
- **New text** (in the skill these are bare lines, with no fence and no indent):
  ```text
  Reply with exactly these lines and nothing else. First, always:

  HANDOFF-READY: <path> (<N> lines)

  Then one line for each memory write, if there were any:

  MEMORY-WRITTEN: <memory file>: <one-line rule>
  ```
- **Reason:** A reply line copied with its list number or its backticks does not start at column 0, and the parser ignores it (read, `hooks/lib/markers.ts` L7-9). No compaction follows, and the only sign is the near-miss flag in the debug log. Opus 5.5 did not make this mistake in the first run, and the reply in the Desktop photograph was a correct bare line (observed), so on a large model this is tidying. A smaller model is more likely to copy the form it is shown (inferred), and the Haiku pass is where it would appear. The new text shows each line as it must be sent. It is not put in a code fence or indented, because a model that copied a fence or an indent would fail the same way. The skill's own text is never parsed for markers (read: the parsers read only the assistant's reply), and `<N>` is not a number, so a bare template line cannot be taken for a real marker.
- **Touches code-pinned text?** Yes. These are the reply lines. Both markers stay.
- **Status:** approved — applied c3a7895

## 11. Vocabulary from the original project

- **File:** `skills/handoff/SKILL.md` L52 (second sentence) and L56 (second sentence)
- **Current text:**
  ```text
  Each agent entry lists the agent's ID and its output-file path, for your own use; the rule against quoting agent IDs applies only to replies to the user.
  ```
  ```text
  A fact already recorded in the spec is referenced by section (for example "see spec 4.15"), not copied.
  ```
- **New text:**
  ```text
  Each agent entry lists the agent's ID and its output-file path.
  ```
  ```text
  A fact already recorded in a project file is referenced by file and section, not copied.
  ```
- **Reason:** Both sentences refer to things only the original project had: a rule against quoting agent IDs, and a document called "the spec" with a section 4.15 (read). In any other project the model has to guess what they mean, and a smaller model is more likely to act on the guess, for example by leaving agent IDs out (inferred). The instruction itself is kept in both cases.
- **Touches code-pinned text?** No.
- **Status:** approved with edits (the author, 2026-11-29): the L52 new text keeps the carve-out in short form: "Each agent entry lists the agent's ID and its output-file path. The handoff is a file, not a reply to the user, so include them." The L56 new text is as proposed. — applied b536688

## 12. "Leave out evidence pointers"

- **File:** `skills/handoff/SKILL.md` L59, second sentence
- **Current text:**
  ```text
  Leave out evidence pointers unless the next step needs them.
  ```
- **New text:**
  ```text
  Keep a pointer to the source of any claim a later session may need to re-check (a log, a report, a transcript); leave out a pointer that nothing depends on.
  ```
- **Reason:** The current rule keeps a source only for the next step. A claim checked three steps later then has no source, and the session must take it on trust or find the evidence again (inferred; not seen to go wrong). The new text keeps the aim of a short list.
- **Touches code-pinned text?** No.
- **Status:** approved — applied 7f9596a

## 13. No place for the files the session created

- **File:** `skills/handoff/SKILL.md`, a new table row after L59
- **Current text** (the row it follows; its text is as it stands now, and entry 12 changes its second sentence):
  ```text
  | Pointers | Things to re-read rather than recall. Leave out evidence pointers unless the next step needs them. |
  ```
- **New text** (the added row):
  ```text
  | Files | Files this session created or changed that git does not track (scratchpad, memory, temp folders), with absolute paths. |
  ```
- **Reason:** In the trial the reader could not list the files the session had created; it was the one item no block or overflow file held (observed, one sample). Files in git are found through the Git/Head block; files outside it have no other record once the conversation is summarized. See 4a on adding rows.
- **Touches code-pinned text?** No.
- **Status:** approved with edits (the author, 2026-11-29): no new block; folded into the Pointers row. Final Pointers row (with entry 12 applied): `| Pointers | Things to re-read rather than recall, and any file this session created or changed that git does not track (scratchpad, memory, temp folders), with absolute paths. Keep a pointer to the source of any claim a later session may need to re-check (a log, a report, a transcript); leave out a pointer that nothing depends on. |` — applied 02273a1

## 14. No place for a procedure the session must repeat

- **File:** `skills/handoff/SKILL.md`, a new table row after L56
- **Current text** (the row it follows; its text is as it stands now, and entry 11 changes its second sentence):
  ```text
  | Gotchas | Symptom plus guard. A fact already recorded in the spec is referenced by section (for example "see spec 4.15"), not copied. |
  ```
- **New text** (the added row):
  ```text
  | Procedures | Anything this session will have to run again (a command, an agent spawn, a test run) with its exact settings, or a pointer to the file that holds them. |
  ```
- **Reason:** A repeated procedure depends on exact settings, such as the model and effort passed to a reviewer, or a test command's flags. In the planning session these were kept in an overflow file by the writer's own choice; the skill asks for them nowhere (observed, one session). A summary keeps the gist of a procedure and loses the settings. See 4a on adding rows.
- **Touches code-pinned text?** No.
- **Status:** approved — applied a653fb4

## 15. The ask puts each marker and its explanation on one line

**Recommend reject for now.** From the read-through.

- **File:** `hooks/lib/ask.ts` L17
- **Current text:**
  ```text
  Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote:
  ```
- **New text:**
  ```text
  Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote. In the list below, the text from " - " onward explains the marker and is not part of it:
  ```
- **Reason for the entry:** The three lines that follow (L18, L21, L26) each give a marker and then an explanation after " - ", for example `HANDOFF-READY: <path> (<N> lines) - when the handoff is written.` A model that copied the explanation into its reply would send a `HANDOFF-READY` line that does not end in `lines)`, and the parser would ignore it (read, `markers.ts` L7). This bears directly on a smaller model.
- **Reason to reject for now:** It has not happened. Opus 5.5 replied with a correct line (observed), and the skill's last step states the reply lines again without explanations. The Haiku pass at STOP E tests exactly this, and the near-miss flag in the debug log shows it if it occurs. If it does, this is a one-sentence fix. Approving it now costs a deviations entry for a problem not seen.
- **Touches code-pinned text?** No. `check-skill.mjs` does not read `ask.ts`.
- **Status:** approved with edits (the author, 2026-11-29): restructured instead of the added sentence. Each marker's explanation goes on the line before it, so each template line stands alone and is exactly what is sent. ask.ts L17-26 become:
  ```text
  Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote.
  When the handoff is written, always this line (write "lines" even when N is 1):
  HANDOFF-READY: <path> (<N> lines)
  If this is not a safe moment to compact, give one short reason:
  NOT-NOW: <reason>
  One line per memory file you wrote or changed during the handoff:
  MEMORY-WRITTEN: <file>: <rule>
  Do not resume work after replying, and do not treat this as a go-ahead.
  ```
  In forced mode the two NOT-NOW lines are replaced by the existing single line `NOT-NOW is not allowed in forced mode: the handoff must be written now.` Needs a `docs/deviations.md` entry (ref A.5, B.1). — applied 666689c

## 16. The session's own proposals get listed as decisions

From the read-through.

- **File:** `skills/handoff/SKILL.md` L54
- **Current text:**
  ```text
  | Decisions Locked | One line each plus a pointer. If unsure a decision was final, put it under Open Questions. |
  ```
- **New text:**
  ```text
  | Decisions Locked | One line each plus a pointer. Only what the user decided or approved. A proposal of your own that the user has not answered goes under Awaiting User; if unsure a decision was final, put it under Open Questions. |
  ```
- **Reason:** In the trial the first handoff listed three of the writer's own proposals under Decisions Locked, and the reader reported them as decisions. The current rule did not stop it, because the writer was not unsure (observed, one sample; `concepts_brief.md` L83). A proposal that returns after compaction as a decision is acted on without the user's approval. "Did the user decide or approve it" is a test a model can apply without judging its own certainty, which matters more for a smaller model (inferred).
- **Touches code-pinned text?** No.
- **Status:** approved — applied 9146226

---

## Read and not proposed

- **"The mod" (L3, L79).** The design and the host's own message frame say "plugin". The meaning is clear either way.
- **No scratchpad directory (L17).** The skill does not say what to do when the system prompt names none. Whether such a session exists on this host is not known (host row 19 is pending). The existing rule for "cannot write the files" (L36) covers it.
- **The Retired block (L60)** does not say to read `handoff.prev1.md` first. The block cannot be written without reading it.
- **The line count `<N>` (L82)** is not checked by the plugin (read, `hooks/register.ts`: the file check looks at kind and size). Harmless.
- **The rest of the ask text** (`ask.ts` L11-27). Opus 5.5 followed it in the first run (observed). No change proposed before the Haiku pass.
