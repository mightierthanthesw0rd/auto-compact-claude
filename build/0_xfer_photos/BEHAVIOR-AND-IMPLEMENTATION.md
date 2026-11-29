# auto-compact: complete behavior and implementation reference

Written 2026-11-28 from the repository at commit `48c61fb` (branch `main`). It describes the code as it is, not as it was planned.

**Purpose.** This document should be enough to rebuild the plugin exactly: every behavior, every case, the reasons each piece exists, and every fix that was not obvious. Part 1 says what the mod does. Part 2 says how, and why it was built that way. The appendices hold the small files whose exact text matters, copied verbatim from the repo.

**Sources of truth, in order.** (1) The code under `hooks/`, `skills/`, `commands/` and `.claude-plugin/plugin.json`. (2) The tests under `tests/`. (3) `plans/2026-10-22-auto-compact-design.md` (the "spec": decisions and the end-to-end results). (4) `plans/2026-10-22-auto-compact-implementation.md` (the build plan). (5) `README.md` (user-facing summary) and `INSTALL.html`. Where this document and the code disagree, the code wins and this document is wrong.

**What I did and did not check while writing this.** I read every source file, the tests' structure, the spec, the plan and the source diffs of the fix commits. I did not run `claude plugin test`, did not run the plugin, and did not re-check any claim about Claude Code's own behavior. Statements about the host (what the engine does) come from the spec's recorded checks and are marked where the spec itself marks them unverified. Section 2.17 lists what is unverified.

**Conventions.** "Alden" is the plugin's owner; code comments and the spec use his name; the runtime text the model and user see says "the user". `decision N` and `R<N>` refer to numbered rulings in the spec's decision log or in code comments (index in Appendix C). Token counts are the host's `usage().context.tokens`.

---

# Part 1. Behavior

## 1.1 What it does, in one paragraph

When the main agent finishes a turn and the context is at or above a threshold, the mod shows a countdown banner, then sends the model a message (the "ask") telling it to run the `auto-compact:handoff` skill. The skill writes a handoff snapshot to the session's scratchpad and replies with marker lines. The mod reads the markers, checks the handoff file exists and is not empty, waits one second, and calls the host's compaction. After compaction a SessionStart command hook adds pointer lines telling the model to read the session's rules and handoff files. Nothing in this flow ever resumes work or implies a go-ahead.

## 1.2 Invariants (true in every case)

1. **Never resumes.** The mod sends no prompt after compaction except Alden's own held messages (1.10). The ask, the compact instructions and the skill all say not to resume and not to treat anything as a go-ahead; only the user's explicit "go ahead" is one.
2. **Main agent only.** Only turn events with `agentId === undefined` matter. A subagent's turn start or end changes nothing.
3. **Turn ends are the only trigger.** Only a `turn.complete` with `reason: 'answer'` from the main agent is evaluated. `aborted`, `refusal` and `error` turn ends never trigger an ask, a marker, a countdown or a retry. (One exception in effect: a held-prompt release, 1.10, runs on any main-agent turn end of the ask turn.)
4. **Never compacts without a verified handoff**, with one exception: forced mode after two failed attempts compacts with the last good snapshot from earlier in the same process (1.9).
5. **Never throws into the host.** Every hook handler catches, logs, and routes the error through the reducer (1.13). Every handler calls `next(e)` so other plugins and the engine are unaffected.
6. **One state machine per session process**, in memory. Nothing is persisted. A config change or plugin reload creates a fresh machine (including clearing a pause).
7. **A false handoff marker is the worst failure**, because it compacts a live session. Marker parsing is strict (1.8) and the handoff path is validated (1.8) for that reason.

## 1.3 Vocabulary

| Term | Meaning |
|---|---|
| Turn end | The host's `turn.complete` event. Carries `reason`, `answer` (the final visible text), `agentId` (absent for the main agent). |
| Tokens | `$.session.usage().context.tokens`: input + cache-write + cache-read of the last response. Absent (`undefined`) in a fresh or just-compacted session until the next response. |
| Soft / hard threshold | Defaults 150,000 / 300,000 tokens. |
| Ask | The message the mod sends the model (exact text in Appendix B.1). Its first line is the tag `[auto-compact ask]`. |
| Run | One attempt from "ask decided" to "run ended" (compaction success, skip, not-now, failure, pause, reset). `settle` (2.6.9) ends runs. |
| Normal / forced mode | Normal: the model may answer NOT-NOW. Forced: it may not. Forced applies at or above the hard threshold and for `/auto-compact:now`. |
| Handoff | `<scratchpad>/auto-compact/handoff.md`, written by the skill. |
| Marker | A line the model replies with: `HANDOFF-READY`, `NOT-NOW`, `MEMORY-WRITTEN` (1.8). |
| Held prompt | A message Alden types during the ask turn, which the mod drops and replays after the run (1.10). |
| Loop guard | After a compaction, no new ask until tokens grow 50,000 past the first post-compaction reading (1.7.1). |

## 1.4 Phases

Six phases. Four form the main cycle; two are side phases.

```
                 turn end, tokens >= soft            5 s timer fires
   WATCH ─────────────────────────────────► COUNTDOWN ──────────────────► ASKING
     ▲  ▲                                       │ main-agent turn.start        │
     │  └──────────────── cancelled ────────────┘                              │ HANDOFF-READY (valid path)
     │                                                                          ▼
     │                  compaction success                              COMPACTING ◄── (verify file, wait 1 s, compact)
     └──────────────────────────────────────────────────────────────────────────┘
                                                                              │ skip
   BACKOFF ◄──── NOT-NOW, 2 marker-less turn ends, bad path,                  │
     │           failed file check, refused ask, compaction skip ◄────────────┘
     │ turn ends: re-ask when due (3 turns / 5 min) or at hard
     └──────────────► COUNTDOWN (or straight on)

   PAUSED: reached by /auto-compact:pause or 3 consecutive failures; left only by /auto-compact:pause.
```

<!-- UNSURE: the ASCII phase diagram above is a reconstruction from a skewed photo; arrow routing may differ slightly from the original. Labels are as read. -->

| Phase | Meaning | Banner shown |
|---|---|---|
| WATCH | Idle. Each main-agent turn end is checked against the thresholds (and the loop guard). | none |
| COUNTDOWN | Waiting `countdownSeconds` before asking. | `*** Auto-compaction in Ns ***` |
| ASKING | The ask is out (or about to be); waiting for the model's reply markers. | `*** Auto-compacting: messages will queue ***` |
| COMPACTING | The handoff is being verified, or the compaction is scheduled/in flight/awaiting retry. | `*** Auto-compacting: messages will queue ***` |
| BACKOFF | After a not-now or a skipped/failed run: waiting for the retry rule. Behaves like WATCH with a retry clock. | none |
| PAUSED | Ignores turn ends entirely (except showing memory notices). | none |

## 1.5 Configuration

Five options (`plugin.json` `userConfig`, all `type: number`). Defaults: `softThreshold` 150000, `hardThreshold` 300000, `retryTurns` 3, `retryMinutes` 5, `countdownSeconds` 5.

`normalizeConfig` rules, applied on every plugin load:

- A value is kept only if it is a JS `number`, finite, and greater than 0 (non-integers are kept as given). Anything else (a string, `NaN`, 0, a negative, a missing value) falls back to its default. `countdownSeconds` also accepts exactly 0.
- `hardThreshold = max(hardThreshold, softThreshold)`. A hard value below soft is treated as equal to soft, so every ask at or above soft is forced. (It is not "always forced" below soft; below soft nothing happens.)
- Config is read once, at `register()`. A change reaches a running session only when the host reloads the plugin, which also resets the in-memory state.
- `LOOP_GUARD_TOKENS` (50,000), `INJECT_BUDGET_CHARS` (10,000), `COMPACT_DELAY_MS` (1,000) are code constants, not options.

`countdownSeconds: 0` still passes through the COUNTDOWN phase: the reducer emits the banner (`*** Auto-compaction in 0s ***`) and a 0 ms timer, and the ask is sent when that timer fires. "Skips the countdown" is true in effect, not in the state machine. (Read from the code; no test or live run covers 0.)

## 1.6 The turn-end pipeline (exact order)

Every main-agent turn end, whatever the phase, goes through these steps in `onTurnComplete` and `onTurnEnd`.

**Step 0: the ask turn's own end (decision 35).** If the turn end is from the main agent and `askTurnId` is set, the turn that just ended is taken to be the ask turn. `askTurnId` is cleared, steps 1 to 6 run on that state, and then: if the resulting phase is not COMPACTING, the held prompts are released (1.10); if it is COMPACTING they stay held until the run ends. This applies to any `reason`, so an aborted, refused or errored ask turn still releases (R20).

**Step 1: filter.** If not main agent, or `reason !== 'answer'`: return the state untouched, no effects. A missing token count never stops marker handling in any phase; it only skips the WATCH token gate and the BACKOFF threshold check.

**Step 2: parse markers** from `answer` (1.8). For every `MEMORY-WRITTEN` line: append it to `memoryNotices` and emit one `memoryNotice` effect; then, if there was at least one, one `memoryBand` effect with the full list. These memory effects surface in every phase, including PAUSED, and are appended after the phase's own effects.

`failures` is reset to 0 here only if a `HANDOFF-READY` or `NOT-NOW` marker was parsed and the phase is not PAUSED (R12). It does not matter whether the marker is then acted on. A plain turn end, or one with only MEMORY-WRITTEN lines, keeps the count.

**Step 3: PAUSED.** Stop. Only the memory effects.

**Step 3a: COMPACTING with `compact === 'rejected'`.** The host refused the compaction because a turn was running. Set `compact: 'scheduled'` and emit `scheduleCompact(1000 ms)`. This happens before any marker handling.

**Step 4: HANDOFF-READY, in every phase except COMPACTING** (PAUSED was handled in step 3): see 1.7.4. In COMPACTING (other than the rejected case) a turn end changes nothing but memory notices.

**Step 5: NOT-NOW.** Allowed only when `mode !== 'forced'` and the phase is ASKING, WATCH or BACKOFF. Result: settle to BACKOFF (backoff clock starts at this turn end's time), toast `Not now: <reason>`. In forced mode, or in COUNTDOWN or COMPACTING, it falls through to step 6 as "no marker". Note that a NOT-NOW seen in WATCH or BACKOFF (a stray late reply) also moves to BACKOFF, restarting its clock.

**Step 6: no usable marker.** By phase:

- ASKING: count `noMarkerTurns` (1.7.3).
- BACKOFF: count the turn and check the retry rule (1.7.5).
- WATCH: if tokens are `undefined`, do nothing; else apply the token gate and loop guard (1.7.1).
- COUNTDOWN, COMPACTING: nothing.

## 1.7 Phase behavior in detail

### 1.7.1 WATCH

On a main-agent answer turn end with a token count:

1. **Loop guard.** If `guard` is set (it is set only by a successful compaction):
   - `guard.baseline === null` → store this reading as the baseline and **never ask on this turn end**, even if the reading is at or above a threshold.
   - Otherwise, if `tokens < baseline + 50,000` → do nothing.
   - Otherwise fall through (the guard stays set until a countdown starts).
   The guard also holds back a hard-threshold ask: if the context is still huge after a compaction, the mod waits for +50,000 growth rather than looping.
2. `tokens < softThreshold` → nothing.
3. Otherwise start a countdown: mode `forced` if `tokens >= hardThreshold`, else `normal`.

Starting a countdown (`startCountdown`) sets phase COUNTDOWN, the mode, clears `guard` and `backoff`, records `tokensAtAsk = tokens`, and emits `banner(*** Auto-compaction in Ns ***)` then `startCountdown(N*1000 ms)`.

With no token count, WATCH skips the gate (this is the state right after a compaction or in a fresh session).

### 1.7.2 COUNTDOWN

- **Timer fires** (`countdown.done`): if still COUNTDOWN → ASKING. In forced mode `askAttempts` becomes `min(askAttempts+1, 2)`; the ask's `attempt` is 2 only if that reaches 2, else 1 (a forced countdown starts with `askAttempts` 0, so it is attempt 1). Effects in order: `banner(compacting)`, `submitAsk(mode, focus?, tokensAtAsk, attempt)`. `noMarkerTurns` resets to 0. A `countdown.done` in any other phase is ignored (a stale timer).
- **A main-agent turn starts during the countdown** (decision 41): the countdown is cancelled for any cause (Alden's message, a background task's notification, another plugin's message). The run ends back in WATCH through `settle` (lead effects `cancelTimers`, `banner(null)`), and the next turn end is evaluated afresh. Because starting the countdown had cleared the loop guard and the backoff, a countdown that began from BACKOFF asks again at the next turn end above soft. A subagent's turn start changes nothing.
- A `HANDOFF-READY` seen in COUNTDOWN goes to COMPACTING with `cancelTimers` first (1.7.4). (In practice a turn end during COUNTDOWN needs a turn that started before the countdown.)
- `/auto-compact:now` in COUNTDOWN only replies "Auto-compact is already running."
- Pause or handler error in COUNTDOWN cancels the timer and clears the banner.

### 1.7.3 ASKING

The ask has been sent. The model's reply arrives at a main-agent turn end, **possibly one or more turns later**, because a user message can land before the queued ask. For that reason marker detection never depends on the phase.

At each main-agent answer turn end (after steps 1 to 3a):

| Reply contains | Result |
|---|---|
| Valid `HANDOFF-READY` | → COMPACTING, verifying the file (1.7.4). |
| `HANDOFF-READY` with a bad path, **normal** mode | settle to BACKOFF, toast `Handoff path rejected, not an auto-compact handoff file: <path>`. |
| `HANDOFF-READY` with a bad path, **forced** mode, in ASKING | a failed attempt (1.9, R8). |
| `NOT-NOW`, normal mode | settle to BACKOFF, toast `Not now: <reason>`. |
| `NOT-NOW`, forced mode | counted as no marker. |
| No marker | `noMarkerTurns += 1`. On the first, stay ASKING with no effects. On the second: **normal** mode → settle to BACKOFF with log `auto-compact: no marker after 2 turn ends; treated as not-now` (log only, no toast); **forced** mode → a failed attempt (1.9). |

`noMarkerTurns` is reset to 0 by `countdown.done`, a valid HANDOFF-READY, and every settle.

### 1.7.4 COMPACTING

**Entering.** A valid `HANDOFF-READY` from WATCH, COUNTDOWN, ASKING or BACKOFF (never from PAUSED, never when already COMPACTING). "Valid" means `isHandoffPath(path)` (1.8). Effects: `cancelTimers` if leaving COUNTDOWN; `banner(compacting)` unless the phase was ASKING (the banner is already up); `verifyHandoff(path)`. State: phase COMPACTING, `compact: 'verifying'`, `rejections: 0`, `mode: mode ?? 'normal'`, `noMarkerTurns: 0`, `backoff: null`. The handoff marker is honored even from WATCH or BACKOFF, so a handoff the user asked for by hand (running the skill themselves) also compacts the session.

`<N> lines` in the marker is parsed but never used or checked.

**Verifying** (`handoff.check`, produced by the adapter's `$.fs.stat`): ok means `kind === 'file'` and `size > 0`. A missing file (stat rejects) counts as not ok, not an error.
- Not ok, normal mode → settle to BACKOFF, toast `Handoff file missing or empty: <path>`.
- Not ok, forced mode → a failed attempt (1.9).
- Ok → `compact: 'scheduled'`, `lastGoodHandoff = path`, effects `rememberHandoff(path)` then `scheduleCompact(1000 ms)`. `rememberHandoff` stores the folder for the compact instructions (1.7.4, below).

**Compacting.** After 1,000 ms (`COMPACT_DELAY_MS`) a timer calls `$.session.compact({ instructions })`. The call is made from a timer, not inside the turn handler. The instructions (Appendix B.2) tell the compactor to keep the summary short, preserve any pending question verbatim, never imply a go-ahead, and, once a handoff has been verified in this process, to end the summary with a pointer line telling the model to read `session-rules.md` then `handoff.md` if no `[auto-compact] handoff.md` line is in its context (decision 22b, R13). That line is the fallback if the post-compaction injection does not arrive.

**Outcomes** (`compact.result`, only acted on in COMPACTING or PAUSED):

| Result | Action |
|---|---|
| Success `{tokensBefore, tokensAfter}` | `failures = 0`, `compactFailures = 0`, settle to WATCH with the loop guard armed (`guard = {baseline: null}`). Effects: `banner(null)`, toast `Auto-compacted <before> -> <after>` (a missing count prints `?`), then any held prompts released. |
| `{skip: reason}` (a host hook vetoed) | settle to BACKOFF (clock starts now), toast `Auto-compact skipped: <reason>`. Does **not** arm the guard. Neither counts as a failed compaction nor clears that count. |
| Rejected (the host refuses while a turn runs) | `rejections += 1` and `compact: 'rejected'`; the compaction is retried at the **next main-agent answer turn end** (step 3a). The third rejection in one run is a failure, see 1.13. |
| Any result while PAUSED | A success or skip toasts only; state unchanged. A rejection is ignored. (A compaction already in flight when Alden paused.) |
| Any result in another phase | Ignored. |

During COMPACTING the host queues messages Alden types (the banner says so). Prompts held during the ask turn stay held through COMPACTING (1.10).

### 1.7.5 BACKOFF

Entered after a not-now, a no-marker timeout, a bad path, a failed handoff check, a refused ask, a skipped compaction, or a forced run with no good snapshot. `backoff = {sinceMs, turns: 0}`.

On every main-agent answer turn end in BACKOFF (after markers; a valid HANDOFF-READY would already have left BACKOFF):

1. `turns += 1`. (This counts turn ends even when tokens are below soft.)
2. No token count → stay, count only.
3. `tokens >= hardThreshold` → start a **forced** countdown at once. The hard threshold overrides backoff, even on the first turn end after a not-now.
4. `due = turns >= retryTurns || (nowMs - sinceMs) >= retryMinutes * 60,000`. If `tokens >= softThreshold && due` → start a **normal** countdown.
5. Otherwise stay in BACKOFF with the new turn count.

Backoff is evaluated only at turn ends, so "5 minutes" means "the first turn end at least 5 minutes after". The loop guard does not apply in BACKOFF.

### 1.7.6 PAUSED

Entered by `/auto-compact:pause`, by three consecutive handler failures, or by three failed compactions in a row (1.13). In PAUSED: turn ends trigger nothing (only memory notices are shown), `HANDOFF-READY` is ignored (a handoff written by the ask turn that was in flight is **not** compacted), and a late `countdown.done` or `handoff.check` is ignored. Left only by `/auto-compact:pause` (resume). `/auto-compact:now` still runs (1.12).

## 1.8 Markers and the handoff path

The model's reply is the turn's `answer`. It is read line by line (split on `\r?\n`, each line `trimEnd()`ed):

- A line starting with three backticks toggles a code fence; lines inside a fence are skipped, and so are fence lines themselves.
- A line starting with `>` is skipped (a quote).
- Matching is anchored at column 0 (no leading whitespace is tolerated), so a marker mid-sentence never matches.

| Marker | Pattern | Notes |
|---|---|---|
| Handoff ready | `^HANDOFF-READY: (.+) \((\d+) lines\)$` | Path is greedy, so it may contain spaces. "lines" must appear even when N is 1. First one wins. |
| Not now | `^NOT-NOW: (.+)$` | First one wins. Ignored if a HANDOFF-READY is present. Reason cut to 300 characters (so the toast cannot flood). |
| Memory written | `^MEMORY-WRITTEN: (.+?): (.+)$` | Lazy: the file ends at the first `: `, so the rule may contain colons. All of them are collected, in order. |

`isHandoffPath(path)` is true only if the path starts with `/`, has no `..` segment, its last segment is exactly `handoff.md` and its parent directory is exactly `auto-compact`. So `/t/auto-compact/handoff.md` is valid; `handoff.md`, `/t/handoff.md`, `/t/auto-compact/handoff.prev1.md` and `/t/auto-compact/../x/handoff.md` are not.

The same line rule and the same path rule exist twice: in `hooks/lib/markers.ts` (TypeScript, used by the mod) and in `hooks/lib/inject-format.mjs` (plain JavaScript, used by the node hook, which cannot load TypeScript). A commit (`2191036`) had to make the hook's copy match after they drifted (2.13).

## 1.9 Forced mode and failed attempts

Forced mode (at or above hard, or `/auto-compact:now`) forbids NOT-NOW. The ask says so, the skill skips its safety step, and the reducer treats a NOT-NOW as no marker.

A **failed forced attempt** is any of: a bad HANDOFF-READY path while ASKING; a handoff file that is missing or empty; the second marker-less turn end. All go through one function, `forcedFailure`, so the paths cannot drift:

1. **First failure** (`askAttempts < 2`): back to ASKING, `askAttempts = 2`, `noMarkerTurns = 0`, `compact: 'idle'`. Effect: `submitAsk(forced, focus, tokensAtAsk, attempt 2)`. The compacting banner is still up and no countdown runs. The ask text gains the line `Attempt 2 of 2: the previous forced handoff attempt failed.` Held prompts are released here, because the re-ask is a new ask turn.
2. **Second failure**, with a `lastGoodHandoff` from earlier in the process: COMPACTING with `compact: 'scheduled'`, toast `Forced handoff failed twice; compacting with the last good snapshot: <path>`, then `scheduleCompact`. Held prompts stay held (the run is compacting).
3. **Second failure, no earlier snapshot**: settle to BACKOFF, toast `Forced handoff failed twice and there is no good snapshot; not compacting`.

`lastGoodHandoff` is set by every handoff check that passes, and cleared only by a `reset` (/clear, resume) or a plugin reload. It is a path remembered in memory; it is not re-verified before use.

The forced fallback is why a failed `handoff.md` can still compact: the old file on disk (or `handoff.prev1.md` after the skill's rotation) is what the post-compaction hook points at (1.15).

## 1.10 Messages typed during the ask turn (held prompts)

**Problem it solves.** A message Alden types while the ask turn runs used to be delivered by the host into that running turn (as a queued command), so the handoff and the summary recorded it as pending and it stayed unanswered after compaction until his next message (e2e session A). Decision 35 holds it instead.

**Recording the ask turn.** The ask's `turn.start` text is the ask prefixed by the host with `The auto-compact plugin sent a message:` and a newline, so the tag `[auto-compact ask]` must be matched on any of the first three lines, not only the first. That turn's `turnId` becomes `askTurnId`, and `dropNoticed` is reset to false (1.14). There is no origin field on turn events, so identification is by text.

**The hold rule** (on the `prompt.submit` hook): a prompt is held only if **all** of: it carries a `turnId` equal to `askTurnId` (so it was typed while the ask turn was running; an idle prompt has no turnId); its origin is the composer (`fromComposer`); it is not a slash command; it has no attachments; and it is not a meta prompt. Anything else passes through untouched, including every prompt outside the ask turn.

**Holding.** The reducer appends the text to `held`, and emits `holdPrompt` and the toast `Held until after compaction: <first 60 characters>`. The adapter answers the hook with `{ drop: "held by auto-compact until the compaction finishes" }`, and then (decision 38) from a 0 ms timer reads the prompt box and, if it contains **exactly** the held text, empties it, so the text is not sent twice. Anything else in the box is left alone.

**Release.** Held prompts go out as **one** message, joined by a blank line in the order typed, sent as Alden's own (`asUser: true`, so the turn's text is bare and counts as his message). Release happens, after the run's own toast, when: a run settles (compaction success, skip, not-now, no-marker timeout, bad path, failed check, handler error, pause, the compaction-failure path, a refused ask); the ask turn ends and the run is not COMPACTING (including aborted, refused or errored ask turns, R20); `/auto-compact:pause` pauses or resumes; the forced re-ask starts (attempt 2). They are **not** released: while COMPACTING (including after the forced fallback to the last snapshot); on a single compaction rejection; by `/auto-compact:pause` during a run that started from PAUSED (it only replies; that run may still compact).

**Discard.** On /clear or resume (1.14) held prompts are dropped, one toast each: `Held message discarded (session changed): <first 60 characters>`.

**Failed replay.** If the replay's submit rejects, the text is toasted `Held message not delivered: <first 60 characters>` before the error path runs, so it is never silently lost (R21). If the host refuses it with `{drop}`, it toasts the same and logs `auto-compact: held message not sent: <reason>`, with no state change.

## 1.11 Memory-write notices

When the skill writes a durable rule to the user's memory, it reports one `MEMORY-WRITTEN: <memory file>: <one-line rule>` line per write. The mod always: writes a log line and a toast, both `[auto-compact ▸ memory] <file>: <rule>` (the permanent record: the log row survives compaction); and shows a band above the prompt, one row per notice in green (`success` colour), `Memory written: <file>: <rule>`. The band lists all notices since the user last spoke and stays until Alden's next main-agent message: any main-agent `turn.start` whose text is not a plugin message clears it. A plugin message is the plugin's own ask (tag on any of the first 3 lines) or any text whose first line matches `^The .+ plugin sent a message:$`. Notices surface in every phase including PAUSED. The band's colours were never confirmed live (spec item 10: "not reproduced"); the log line and toast are unconditional.

<!-- UNSURE: the glyph between "auto-compact" and "memory" in the log/toast prefix is hard to read in the photo; transcribed as ▸. -->

## 1.12 Commands

Both are plugin Markdown commands (stubs that say "Handled by the auto-compact mod. Do nothing and reply with nothing.") with a mod `command.run` hook that answers `{ text }` without calling `next`, so the stub prompt never reaches the model.

**`/auto-compact:now [focus]`**

- If the phase is COUNTDOWN, ASKING or COMPACTING: reply `Auto-compact is already running.` and change nothing.
- Otherwise (WATCH, BACKOFF or PAUSED): go straight to ASKING in forced mode, `askAttempts = 1`, no countdown, `guard = null`, `backoff = null`, `tokensAtAsk` from the current usage (null if absent, printed `unknown`), focus set from the trimmed argument if non-empty. Effects: `banner(compacting)`, `submitAsk(forced, focus, tokens, 1)`, then the reply: `Auto-compact started (forced).`, or from PAUSED `Auto-compact started (forced); it stays paused afterwards.`
- From PAUSED, `returnToPaused = true`: every way the run can end (success, skip, failure, error, reset) settles to PAUSED instead of WATCH or BACKOFF.
- It ignores thresholds and the loop guard. The usual forced rules (1.9) apply.

**`/auto-compact:pause`** (toggle)

- During a run started from PAUSED (`returnToPaused`): only replies `Auto-compact is running a requested compaction and stays paused afterwards.`; held prompts stay held.
- From PAUSED: resume to WATCH, reset `failures` and `compactFailures` to 0, release held prompts, reply `Auto-compact resumed`.
- Otherwise: settle to PAUSED with `clearUi` (cancel timers, banner off), reply `Auto-compact paused`; held prompts are released.
- A pause does not discard the state of a compaction already in flight; its result only toasts (1.7.4). It does not cancel an ask that was already sent; that ask's turn runs, and its HANDOFF-READY is then ignored in PAUSED.
- The pause is per process and in memory. It survives /clear (1.14) but not a restart or a plugin reload.

## 1.13 Failure counting and auto-pause

Three counters with different reset rules. They exist separately because one cannot do both jobs (2.13, item 5).

| Counter | Increments | Resets to 0 | At 3 |
|---|---|---|---|
| `failures` (consecutive handler errors) | Every `handler.error` (a handler threw, a submit rejected, `usage()` failed, etc.), and the third-rejection compaction failure | A parsed HANDOFF-READY or NOT-NOW on a handled turn end outside PAUSED (R12); a compaction success; resume; reset (not when the machine is paused, 1.14) | Pause with toast `Auto-compact paused after N consecutive errors: <message>` |
| `rejections` (compaction rejected within one run) | Each `{rejected: true}` result | Every settle, entering COMPACTING, the forced fallback compaction | The third is a handler failure and a failed compaction (below) |
| `compactFailures` (failed compactions across runs) | When a run's compaction is rejected a third time; held at 3 (`min(n+1, 3)`) so a `/now` from an auto-pause that fails again does not grow it | Only a compaction success, resume or reset (not when paused). A skip leaves it. A HANDOFF-READY does not reset it (decision 25) | Pause with toast `Auto-compact paused: compaction failed in 3 runs in a row: <message>`; `failures` also increments |

On the third rejection in a run: if `compactFailures` reaches 3 → settle to PAUSED (cleared UI, that toast). Otherwise → a handler error with message `compaction failed 3 times: <message>`, which toasts `Auto-compact error: compaction failed 3 times: <message>`, ends the run back in WATCH (PAUSED if `returnToPaused`) and counts toward `failures`.

**Handler error behavior** (`handler.error`): `failures += 1`; at 3 → PAUSED; otherwise → settle to WATCH (or PAUSED if the phase was already PAUSED or the run began from PAUSED) with `cancelTimers`, `banner(null)`, toast `Auto-compact error: <message>`. The adapter also writes the log line `auto-compact error: <message>` first.

**Why `failures` does not reset on every turn end (R12).** The first version reset it on every handled turn end. A persistently failing ask (for example `prompt.submit` rejecting) would then never reach three, because ordinary turn ends in between kept zeroing it. Now only evidence that the cycle works (a marker that proves the model answered the ask, or a compaction) resets it.

**Why `compactFailures` exists (decision 25).** Every run begins with a HANDOFF-READY, which resets `failures`. If compaction itself keeps failing, each run would reset `failures` and the mod would write a handoff and retry forever. `compactFailures` is reset only by a compaction that works.

**Why `rejections` exists (R17, commit `21f2d0a`).** The first version retried a rejected compaction at every turn end without limit.

## 1.14 Reset (/clear and resume)

On `session.end` with reason `clear` or `resume`, the adapter clears its remembered handoff folder and dispatches `reset`: held prompts are discarded (toast each), `askTurnId` and `dropNoticed` are cleared, and the machine goes back to WATCH with a fresh `initialState()`, cancelling timers, clearing the banner and clearing the memory band if it was showing. A paused machine **stays paused** (nothing else is reset, including its counters). A run that began from PAUSED returns to PAUSED. Any other `session.end` reason changes nothing. Reason for including resume (commit `2976e95`): after a resume the process keeps going under another session, so the old session's countdown, handoff path and state are stale.

## 1.15 After compaction: the injection hook

Run by the host as a SessionStart command hook with matcher `compact` (so it only runs after a compaction). It adds one **pointer line per file that exists**, never the file's content (decision 37):

```
[auto-compact] session-rules.md (<path>, written <ISO mtime>): read it before acting unless its full content is already in your context
[auto-compact] handoff.md (<path>, written <ISO mtime>): read it before acting unless its full content is already in your context
```

The rules line comes first. The hook acts only if the input's `source` is `compact` and it has no `agent_id` (so not for a subagent). It finds the session's folder from the **last valid HANDOFF-READY marker in the transcript** (`transcript_path`, JSONL): only `assistant` rows that are not sidechain, only `text` content items, the same fence/quote/column-0 rules as the mod, and the path must be a valid handoff path. The directory is that path up to its last `/`.

| Situation | Text injected |
|---|---|
| No valid marker in the transcript | `no auto-compact handoff for this session` |
| Marker found, handoff.md exists | rules line (if the file exists), then the handoff line |
| Marker found, handoff.md missing | rules line (if exists), then `handoff missing at <path>; previous snapshot: <dir>/handoff.prev1.md` (the second part only if `handoff.prev1.md` exists) |
| An empty handoff.md | still a pointer line (existence only, never content) |
| A file whose mtime is not a valid date, or whose stat throws | treated as absent |
| `source` not `compact`, or `agent_id` set | nothing printed |
| Any error (bad stdin, unreadable transcript) | `no auto-compact handoff for this session (<message>)`, message cut to fit |

The joined text is cut to 10,000 characters (`INJECT_BUDGET_CHARS`), never in the middle of a surrogate pair. With pointer lines only, this guard matters only for extremely long paths. The hook always exits 0.

**Why pointers and not content (decision 37).** Claude Code re-attaches recently written files after every compaction by itself, and writes those rows only after the SessionStart hooks have finished, so the hook can never prove a file was already attached. Injecting content would duplicate it; skipping it blindly would risk losing it. A pointer line is cheap, always safe, and makes staleness visible (the mtime) if the host's own backstop compaction ran without a fresh handoff.

## 1.16 Refused submissions (decision 53)

`$.prompt.submit` can resolve `{ drop: reason }` instead of rejecting when the prompt did not enter (a settings hook's block, a Stop that stands, a host limit). For the **ask**, in any mode including `/auto-compact:now`:

- If the run is still ASKING and the ask's turn has not started (`askTurnId === null`): settle to BACKOFF as after a not-now (banner cleared; a run from PAUSED returns to PAUSED; `askAttempts` cleared). The usual retry rules then ask again, and the hard threshold still forces one. Always log `auto-compact: ask not sent: <reason>`; toast `Auto-compact: ask not sent: <reason>` only for the first drop since an ask was last delivered (`dropNoticed`). It is **not** a handler error (`failures` untouched) and **not** a failed forced attempt (no re-ask, no compaction with the last good snapshot).
- Any other drop (not ASKING, or the ask turn already started: after a pause, a reset, or the turn itself) is stale and ignored.

## 1.17 The handoff skill's behavior

The skill (`auto-compact:handoff`, `skills/handoff/SKILL.md`, full text in Appendix A.10) is what the ask tells the model to invoke. The model does the judging and writing; the mod only reads the reply markers. In order:

1. **Inputs from the ask**: mode, focus, token count, and the folder `<your scratchpad directory>/auto-compact/` (the model resolves it from the scratchpad directory in its own system prompt; the mod cannot know it).
2. **Safety (normal mode only).** Reply only `NOT-NOW: <reason>` and stop when compacting now would lose working detail not yet written down: mid multi-step edit or debug with in-flight reasoning, or results that just arrived and need synthesis not yet reported. These are **never** reasons: background agents still running, awaiting the user's go-ahead (the ideal moment), pending peer-session messages. If the files cannot be written: normal mode replies `NOT-NOW: could not write handoff: <why>`; forced mode explains in plain prose with no marker (the mod then counts a marker-less turn).
3. **Rotate**: `handoff.prev2.md`→`prev3`, `prev1`→`prev2`, `handoff.md`→`prev1`; the oldest is dropped.
4. **Write `handoff.md`**: header line (role, write time, token count, mode), then these blocks in order, omitting empty ones: Task State (3 to 5 sentences, written last and checked against every other block), Git/Head (live-checked or `[unverified]`), Running (agents with ID and output path, worktrees, ports, awaited peers), Awaiting User (stable bold titles; the pending question verbatim), Decisions Locked (one line each plus a pointer; if unsure it was final, under Open Questions), Deferred (item plus trigger), Gotchas (symptom plus guard; a fact in the spec is referenced by section, not copied), Open Questions, Next (ordered; ends with "on go: ..." or "wait for the user"), Pointers, Retired since last snapshot (every item in `prev1` not carried forward, with reason: done + sha, superseded, or no longer relevant; this enforces no silent drops). Size: target 40 to 60 lines, soft cap 80 lines or about 8k characters; overflow to `decisions.md`, `done.md`, `research.md`; never truncate; pointers not copies; never copy rules already in CLAUDE.md or memory.
5. **Write `session-rules.md`** in the same folder: add or retire only (never re-summarize), each rule dated, sections Identity, Session rules, Restrictions from other sessions.
6. **Durable rules**: a global or project rule missing from memory goes to memory, not the handoff; each write becomes one `MEMORY-WRITTEN` line. It never edits any CLAUDE.md; a proposed change goes under Awaiting User.
7. **Reply**: exactly `HANDOFF-READY: <path> (<N> lines)` then zero or more `MEMORY-WRITTEN: <memory file>: <one-line rule>` lines, nothing else, each at column 0, outside code fences, not quoted. `<path>` absolute, no `..`, ends `/auto-compact/handoff.md`; `<N>` the file's line count as written; the word "lines" even when N is 1; `<memory file>` an absolute path with no `: ` in it.
8. **Hard rules**: never resume work; never treat anything as a go-ahead; never invent state (omit or mark `[unverified]`); never print the snapshot to chat; no y/N prompt; no padding.

## 1.18 Complete case catalogue

Read as "situation → result". `settle(X)` is the single run-ending function (2.6.9).

**Turn ends (main agent, reason `answer`)**

| Phase | Tokens / reply | Result |
|---|---|---|
| WATCH | no token count | nothing |
| WATCH | below soft | nothing |
| WATCH | guard set, baseline null | store baseline; no ask |
| WATCH | guard set, below baseline + 50k | nothing |
| WATCH | at or above soft (guard clear or passed), below hard | normal countdown |
| WATCH | at or above hard (guard clear or passed) | forced countdown |
| WATCH | valid HANDOFF-READY | COMPACTING (mode normal) |
| WATCH | bad-path HANDOFF-READY | BACKOFF, path toast |
| WATCH | NOT-NOW | BACKOFF, `Not now:` toast |
| COUNTDOWN | valid HANDOFF-READY | cancel timer, COMPACTING |
| COUNTDOWN | other | nothing |
| ASKING | valid HANDOFF-READY | COMPACTING |
| ASKING normal | NOT-NOW | BACKOFF |
| ASKING normal | no marker (1st / 2nd) | stay / BACKOFF with log |
| ASKING normal | bad path | BACKOFF, path toast |
| ASKING forced | NOT-NOW or no marker (1st / 2nd) | stay / failed attempt |
| ASKING forced | bad path | failed attempt |
| COMPACTING, `compact` = `rejected` | anything | reschedule compaction |
| COMPACTING, other | anything | memory notices only |
| BACKOFF | at or above hard | forced countdown |
| BACKOFF | at or above soft and (turns ≥ retryTurns or ≥ retryMinutes elapsed) | normal countdown |
| BACKOFF | otherwise | count the turn, stay |
| BACKOFF | valid HANDOFF-READY | COMPACTING |
| PAUSED | anything | memory notices only |
| any | subagent, or reason ≠ answer | nothing (except ask-turn release, 1.6 step 0) |

**Other events**

| Event | Result |
|---|---|
| `countdown.done`, phase ≠ COUNTDOWN | ignored |
| `turn.start` main agent in COUNTDOWN | settle(WATCH) |
| `turn.start` main agent = our ask | record `askTurnId`, `dropNoticed = false` |
| `turn.start` main agent, Alden's message | clear memory band if showing |
| `turn.start` main agent, another plugin's message | no band change |
| `turn.start` subagent | nothing |
| `prompt.submit` over the ask turn, composer, plain text | hold |
| `prompt.submit` otherwise | passes |
| `handoff.check` not in COMPACTING/verifying | ignored |
| `compact.result` in a phase other than COMPACTING/PAUSED | ignored |
| `ask.dropped` and run is ASKING with ask turn not started | settle(BACKOFF) |
| `ask.dropped` otherwise | ignored |
| `/auto-compact:now` in WATCH or BACKOFF | forced ask, no countdown |
| `/auto-compact:now` in PAUSED | forced ask; run returns to PAUSED |
| `/auto-compact:now` in COUNTDOWN, ASKING or COMPACTING | reply "already running" |
| `/auto-compact:pause` | toggle (1.12) |
| `handler.error` | 1.13 |
| `session.end` clear or resume | reset (1.14) |

## 1.19 What it does not do, and known limits

- No auto-resume, ever. No go-ahead. No subagent compaction. No change to the host's own auto-compact (about 967k tokens on a 1M-context model), which stays as the last-resort backstop. Spec section 10 lists the out-of-scope items.
- **Does not load** in `claude -p`, `--bare`, `--safe-mode`, untrusted folders, `dontAsk` permission mode, or with `disableAllHooks`.
- **CLI only for now.** In one Claude Desktop session the handoff was written twice but the session was not compacted; it compacted normally once resumed in the CLI. The cause is unknown.
- **Plan mode / unwritable files**: the mod cannot see plan mode. In normal mode the model replies `NOT-NOW: could not write handoff: <why>` (BACKOFF). In forced mode it may surface a plan-approval box, and the failed-attempt rules apply.
- The scratchpad lives under the system temp folder; a reboot may clear it. Accepted.
- State is memory-only: a restart loses a pause, the guard, the backoff and `lastGoodHandoff` (the files on disk survive; the compact-instruction pointer line is omitted until a handoff has been verified in the new process).

---

# Part 2. Implementation

## 2.1 Repository layout

```
claude-mods/
  .claude-plugin/marketplace.json       local marketplace "claude-mods" -> ./auto-compact
  auto-compact/
    .claude-plugin/plugin.json          manifest + userConfig (Appendix A.1)
    .claude-plugin/types/               generated by the host: type definitions and tsconfig (gitignored)
    tsconfig.json                       {"extends": "./.claude-plugin/types/tsconfig.json"} (gitignored via .gitignore)
    types/index.d.ts                    PluginState typing for the two UI atoms (A.2)
    hooks/hooks.json                    modules + SessionStart command hook (A.3)
    hooks/register.ts                   the ADAPTER (the mod): engine events in, effects out
    hooks/lib/reducer.ts                the pure state machine
    hooks/lib/markers.ts                marker parser and path rule (A.6)
    hooks/lib/ask.ts                    ask and compact-instruction text (A.5)
    hooks/lib/constants.ts              constants and banner text (A.4)
    hooks/lib/inject-format.mjs         injection logic, dependency-free JS (A.8)
    hooks/inject-hook.mjs               the command hook's entry point (A.7)
    commands/now.md, commands/pause.md  stub commands (A.9)
    skills/handoff/SKILL.md             the handoff skill (A.10)
    tests/                              unit and adapter tests, e2e fixtures
    plans/                              spec and build plan
    README.md, INSTALL.html             user docs
```

<!-- UNSURE: the repository layout above is a column-aligned tree in the photo; the per-file descriptions are matched to files by row position. -->

## 2.2 Platform facts the design depends on

Verified by the spec from the mod type definitions (Claude Code build 2.1.304; later builds up to 2.1.310 exercised in e2e) and docs. The plugin is a "mod": a TypeScript module the host loads, registering hooks on engine events; `$` is the engine handle passed to each hook.

| API | Used for | Facts that shaped the design |
|---|---|---|
| `on('turn.complete', ($, e, next) => ...)` | Trigger | `e.reason` is `answer`/`aborted`/`refusal`/`error`; `e.answer` is the final visible text; `e.agentId` is absent for the main agent. |
| `on('turn.start', ...)` | Cancel countdown, record ask turn, clear band | Has `text`, `turnId`, optional `agentId`. **No origin field**, so the ask is identified by its text. The host prefixes a plugin's message with `The <plugin> plugin sent a message:` and a newline. |
| `on('prompt.submit', ...)` | Hold | Event has `origin` (kind `composer` for typed text), `turnId` (the running turn, absent when idle), `command`, `attachments`, `isMeta`. A hook can return `{ drop: reason }` to stop it. (The plan says a plugin's own `$.prompt.submit` does not run its own hook; the spec marks that "unverified at run time".) |
| `$.prompt.submit({ text, asUser? })` | Send the ask and replays | Waits for idle, then starts a turn; resolves when the turn **starts or is queued**, not when it ends: never await it in a handler that runs while the model works. Without `asUser` the text is framed as from the plugin. Can resolve `{ drop }`. The host **refuses it inside a `command.run` hook**. |
| `$.prompt.read()`, `$.prompt.fill({text, mode})` | Empty the box after a hold | `fill` can answer `{ isFilled: false }`. |
| `$.session.usage()` | Token count | `context.tokens` may be absent. |
| `$.session.compact({ instructions })` | Compaction | Same as `/compact`, between turns. Resolves `{ skip }` if a host hook vetoed. **Rejects while a turn runs.** Success carries `tokensBefore`, `tokensAfter`. |
| `$.fs.stat(path)` | Verify handoff | Rejects on a missing file. Result has `kind`, `size`, `mtimeMs`. |
| `$.clock.now()`, `$.clock.after(ms, fn)` | Time, timers | `after` returns a `Timer` with `cancel()`. |
| `$.ui.toast`, `$.ui.log` | Messages | No colour option on either. `log` takes `{ to: 'debug' }`. |
| `atom`, `read`, `update` from `'claude-code'`; `on('ui.render', { component: 'AbovePrompt' })` | Banner and memory band | Atoms are keyed `{ plugin: 'auto-compact', key }`; typed by `types/index.d.ts`. The render hook returns an element tree built with `h`. |
| `on('command.run', { command: 'auto-compact:now' })` | Commands | `$.command.register` names cannot contain `:`, so the namespaced Markdown commands in `commands/` exist as stubs and the hook intercepts them (open item 12, verified). |
| `on('session.end', ...)` | Reset | `e.reason` includes `clear`, `resume`. |
| SessionStart command hook, matcher `compact` | Injection | Input carries `source`, `agent_id` (absent for the main thread), `transcript_path`. Output: `{hookEventName:'SessionStart',additionalContext}`. Cap 10,000 characters per string (verified in e2e). |
| Hook time limit | | 10 s excluding time in `next`/`$` calls: hence nothing slow is awaited in a handler. |

## 2.3 Architecture: a pure reducer and a thin adapter

`reduce(state, event, cfg) → { state, effects[] }` in `hooks/lib/reducer.ts` makes **every** decision. It has no engine access, no clock, no randomness, and never throws. `hooks/register.ts` translates engine events into reducer events and runs the returned effects through `$`. A rule in the plan: *any `if` on state in the adapter belongs in the reducer instead (add a reducer test first).*

Why:
- The behavior has many phases and counters; a pure function can be tested exhaustively with plain objects (`tests/reducer-*.test.ts`) with no engine, timers or mocks.
- The engine's test kit has no filesystem, network or process, so the logic that matters most had to be testable without them.
- Effects as data make ordering explicit and assertable (for example `[banner null, toast, submitUser]`).

Module-level variables in `register.ts` hold the one machine (`cfg`, `current`, `timers`, `handoffDir`). The engine requires `$` to be passed only to functions declared at the top level of the module, so every helper is a top-level function taking `$` as its first parameter.

## 2.4 Types

```ts
type Mode = 'normal' | 'forced'
type Phase = 'WATCH' | 'COUNTDOWN' | 'ASKING' | 'COMPACTING' | 'BACKOFF' | 'PAUSED'
type Config = { softThreshold, hardThreshold, retryTurns, retryMinutes, countdownSeconds: number }

type State = {
  phase: Phase; mode: Mode | null; focus?: string
  askAttempts: number              // forced mode, 0..2
  noMarkerTurns: number            // while ASKING
  backoff: { sinceMs: number; turns: number } | null
  guard: { baseline: number | null } | null     // loop guard; null = inactive
  tokensAtAsk: number | null       // tokens when the ask was triggered
  failures: number                 // consecutive handler errors
  lastGoodHandoff: string | null
  compact: 'idle' | 'verifying' | 'scheduled' | 'rejected'
  rejections: number               // compaction rejections within this run
  compactFailures: number          // failed compactions across runs (decision 25)
  returnToPaused: boolean          // /now ran from PAUSED: every settle goes back to PAUSED
  memoryNotices: { file: string; rule: string }[]
  askTurnId: string | null         // the main-agent turn running the ask (decision 35)
  held: string[]                   // Alden's prompts typed over the ask turn
  dropNoticed: boolean             // a refused ask was toasted and none delivered since (decision 53)
}
```

`initialState()`: phase WATCH, everything else zero/null/false/empty, `compact: 'idle'`.

**Events**

| Event | Fields | Produced by |
|---|---|---|
| `turn.complete` | `nowMs, isMainAgent, reason, tokens?, answer` | `turn.complete` hook |
| `countdown.done` | | countdown timer |
| `handoff.check` | `path, ok, nowMs` | after `$.fs.stat` |
| `compact.result` | `nowMs, result: {tokensBefore?, tokensAfter?} \| {skip} \| {rejected: true, message?}` | the compaction timer |
| `command.now` | `nowMs, focus?, tokens?` | `/auto-compact:now` |
| `command.pause` | | `/auto-compact:pause` |
| `turn.start` | `isMainAgent, text, turnId` | `turn.start` hook |
| `prompt.submit` | `text, turnId?, fromComposer, isCommand, hasAttachments, isMeta` | `prompt.submit` hook |
| `ask.dropped` | `reason, nowMs` | a `{drop}` result for the ask |
| `handler.error` | `message` | any caught error |
| `reset` | | `session.end` clear/resume |

**Effects** (run in array order)

| Effect | Adapter action |
|---|---|
| `banner {text\|null}` | `update` the banner atom |
| `startCountdown {ms}` | `timers.push($.clock.after(ms, countdownDone))` |
| `cancelTimers` | cancel every timer in `timers`, empty it |
| `submitAsk {mode, focus?, tokens, attempt}` | build the ask text, send it from a 0 ms timer (2.5) |
| `verifyHandoff {path}` | `$.fs.stat`, then dispatch `handoff.check` |
| `scheduleCompact {delayMs}` | `timers.push($.clock.after(delayMs, compactNow))` |
| `toast {text}` / `log {text}` | `$.ui.toast` / `$.ui.log` |
| `memoryNotice {file, rule}` | `$.ui.log` and `$.ui.toast` of `[auto-compact ▸ memory] file: rule` |
| `memoryBand {notices}` | `update` the notices atom (`[]` clears) |
| `rememberHandoff {path}` | `handoffDir = dirname(path)` |
| `reply {text}` | nothing in `runEffect`; the command hook reads it from the returned effects |
| `holdPrompt` | nothing in `runEffect`; `screenPrompt` reads it from the effects before they run |
| `submitUser {text}` | replay held text from a 0 ms timer, `asUser: true` |

## 2.5 The adapter, piece by piece

**`dispatch($, event, seen?)`**: `r = reduce(current, event, cfg)`; `current = r.state` **before** running effects (so a nested dispatch from an effect, such as `handoff.check` fired by `verifyHandoff`, builds on the new state); call `seen(effects)` before any effect runs (so a caller learns the effects even if one then throws; `screenPrompt` relies on it); then `await runEffect` for each effect in order.

**`fail($, err)`**: logs `auto-compact error: <message>`, dispatches `handler.error`, and swallows anything that throws in turn: a hook must not throw.

**Hooks registered in `register(on, options)`**

1. Startup: `cfg = normalizeConfig(options ?? {})`; reset `current`, `timers`, `handoffDir`.
2. `turn.complete`: `usage = await $.session.usage()`; dispatch `turn.complete` with `isMainAgent = e.agentId === undefined`, `tokens = usage.context.tokens`, `nowMs = await $.clock.now()`; on error `fail`; always `return next(e)`.
3. `turn.start`: dispatch `turn.start` (`text`, `turnId`); `return next(e)`.
4. `prompt.submit`: `screenPrompt` dispatches `prompt.submit` and returns whether a `holdPrompt` effect came back. If held: `clearHeldLater($, e.text)` and `return { drop: HOLD_REASON }`; else `return next(e)`.
5. `session.end`: on `clear` or `resume`: `handoffDir = null`, dispatch `reset`; `return next(e)`.
6. `command.run` for `auto-compact:now` and `auto-compact:pause`: dispatch the command event, return `{ text: <reply effect's text> }` without `next` (the stub never reaches the model). `runNow` reads `$.session.usage()` for tokens and `args.trim()` for focus.
7. `ui.render` for `AbovePrompt`: read both atoms; if `e.props.hasSurvey` or both empty → `next(e)`; else a column `Box` with the banner `Text` (colour `warning`) and one `Text` (colour `success`) per notice `Memory written: <file>: <rule>`.

**`submitAsk`**: builds the text with `buildAsk({...effect, softThreshold, hardThreshold})` and sends it from `$.clock.after(0, ...)`. Not awaited, because `prompt.submit` resolves only when the turn starts; deferred to a timer because the host **refuses `prompt.submit` made inside a `command.run` hook** and `/auto-compact:now` reaches here from one. The timer is deliberately **not** pushed to `timers`: once the reducer has decided to ask, the ask goes out, as an undeferred submit would.

**`send($, {text, asUser?})`**: `$.prompt.submit(input).then(settled, failed)`.
- `settled`: if the result has a string `drop`: for the ask, dispatch `ask.dropped` (the reducer decides, 1.16); for a replay, toast `Held message not delivered: …` and log `auto-compact: held message not sent: <reason>`, no state change.
- `failed` (rejection or a synchronous throw): for a replay, toast `Held message not delivered: …` first (the text must never be silently lost, R21), then `fail`.

A refused submit resolves; it does not reject. That is why `.then(settled, failed)` rather than `.catch`.

**`clearHeld`** (decision 38): `$.prompt.read()`; if `box.text === text`, `$.prompt.fill({ text: '', mode: 'replace' })`. Cosmetic: any failure is one log line (`auto-compact: prompt box not emptied after a hold: <message>`), never the error path; `isFilled: false` is ignored. Scheduled from a 0 ms timer, not awaited, not in `timers`.

**`compactNow`**: `$.session.compact({ instructions: buildCompactInstructions(handoffDir ?? undefined) })`. A string `skip` in the result → `{skip}`; otherwise `{tokensBefore, tokensAfter}`. A throw is logged (`auto-compact: compaction rejected: <message>`, to debug) and becomes `{rejected: true, message}`. Dispatch `compact.result` with `nowMs`.

**`verifyHandoff`**: `ok = stat.kind === 'file' && stat.size > 0`; a rejection is `ok = false`. Dispatch `handoff.check`.

**`dirname`**: last `/` index; `/x` → `/`; no slash → `.`.

## 2.6 The reducer, function by function

Constants: `LOOP_GUARD_TOKENS` 50,000; `COMPACT_DELAY_MS` 1,000; `ASK_TAG` `[auto-compact ask]`; banner texts (A.4).

### 2.6.1 `reduce`
A `switch` on `event.type` dispatching to the handlers below; unknown types return the state unchanged.

### 2.6.2 `onTurnComplete`, `onTurnEnd`
As 1.6. Implementation notes: `done(r)` appends `memoryEffects` after any result's effects; `base` is `state` with `failures` (R12) and `memoryNotices` updated, and every later step starts from `base`. `notNowAllowed = base.mode !== 'forced' && phase ∈ {ASKING, WATCH, BACKOFF}`.

### 2.6.3 `onHandoffReady(state, path, nowMs)`
Invalid path: forced and ASKING → `forcedFailure`; else `settle(BACKOFF)` with the path toast. Valid: effects `[cancelTimers if COUNTDOWN] [banner(compacting) unless ASKING] verifyHandoff`; state per 1.7.4. It does not clear `askAttempts`, `focus`, `tokensAtAsk`, `returnToPaused`, `guard` or `held`.

### 2.6.4 `onAskingNoMarker`, `onBackoffTurn`, `onWatchTurn`, `startCountdown`
As 1.7.

### 2.6.5 `forcedFailure(state, _cfg, nowMs)`
As 1.9. The unused `cfg` parameter is kept because the build brief specified the signature.

### 2.6.6 `onCountdownDone`, `onHandoffCheck`
As 1.7.2 and 1.7.4. `onHandoffCheck` returns the state untouched unless `phase === 'COMPACTING' && compact === 'verifying'`.

### 2.6.7 `onTurnStart`, `onPromptSubmit`, `onAskDropped`
As 1.7.2, 1.10, 1.16. In `onTurnStart` the countdown cancel (`settle(WATCH)`) comes **first**, and the ask-recording and band-clearing duties then run on the settled state so the cancel never swallows them (a held "ask" can in principle never start in COUNTDOWN, since `countdown.done` moves to ASKING before the ask is sent, but the order is kept defensively).

### 2.6.8 `onCompactResult`, `onNow`, `onPause`, `onHandlerError`, `onReset`
As 1.7.4, 1.12, 1.13, 1.14.

### 2.6.9 `settle(state, target, opts)`: the one place a run ends
(R10, R11.) Every path that ends a run calls it so the clean-up cannot drift: compaction success or skip, a not-now, the second marker-less turn, a bad path, a failed check, a refused ask, a handler error, pause, reset, a cancelled countdown.

- Effective phase: `PAUSED` if `returnToPaused` else `target`. The flag is cleared.
- Clears the run: `mode`, `focus`, `askAttempts`, `noMarkerTurns`, `compact`, `rejections`, `tokensAtAsk`. `failures`, `compactFailures`, `lastGoodHandoff`, `memoryNotices`, `askTurnId` survive.
- `backoff`: `{sinceMs: opts.nowMs ?? 0, turns: 0}` if the phase is BACKOFF, else `null`.
- `opts.compacted`: arm the guard, `guard = {baseline: null}`.
- Lead effects, in order: `cancelTimers` if `clearUi` or the old phase was COUNTDOWN; `banner(null)` if `clearUi` or the old phase was ASKING, COUNTDOWN or COMPACTING; then the case's own effects; then `release` (held prompts as one `submitUser`).

### 2.6.10 `release(r)` and `first60`
`release` joins `held` with `\n\n`, appends one `submitUser` effect after the result's other effects, and clears `held`. `first60` takes the first 60 code points (`Array.from(text).slice(0, 60)`), so a surrogate pair is never split; the adapter imports it too.

## 2.7 Marker parser
`hooks/lib/markers.ts` (A.6): single pass, fence/quote skipping, first HANDOFF-READY wins, NOT-NOW recorded only if no HANDOFF-READY was found, reason cut to 300 (`REASON_CAP`).

## 2.8 Ask and compact-instruction builders
`hooks/lib/ask.ts` (A.5). `buildAsk` builds the message line by line; the exact output for each mode is in Appendix B.1. It names the Skill invocation, the folder placeholder `<your scratchpad directory>/auto-compact/` (the mod cannot know the scratchpad; the model resolves it), the marker grammar, and, in forced mode, the line `NOT-NOW is not allowed in forced mode: the handoff must be written now.` instead of the NOT-NOW line. `buildCompactInstructions(dir?)` appends the verbatim pointer-line request only when a folder is known.

## 2.9 Injection hook
Two files. `hooks/inject-hook.mjs` (A.7) reads stdin, calls `injectionFor`, prints one JSON line, and always sets exit code 0; on any error it prints the error note. `hooks/lib/inject-format.mjs` (A.8) has the pure logic with injected I/O (`readText`, `exists`, `mtimeMs`) so tests can fake the filesystem. `findHandoffPath` implements the transcript scan; `injectionFor` implements the table in 1.15; `buildInjection` joins the lines and cuts to the budget; `cut` never ends in half a surrogate pair; `errorNote` cuts the message so the whole note fits.

## 2.10 Manifest and wiring
- `plugin.json` (A.1): five `userConfig` number fields; `"types": "./types/index.d.ts"`.
- `hooks.json` (A.3): `"modules": ["./register.ts"]` plus one SessionStart command hook, matcher `compact`, `node "${CLAUDE_PLUGIN_ROOT}/hooks/inject-hook.mjs"`, `shell: bash`, `async: false`, `timeout: 30`.
- `types/index.d.ts` (A.2) declares the two atoms' value types.
- `.claude-plugin/marketplace.json` at the repo root (A.11) makes the local marketplace `claude-mods`.
- Install: `claude plugin marketplace add ~/git-projects/claude-mods`, then `claude plugin install auto-compact@claude-mods`. During development: `claude --plugin-dir <path>/auto-compact` (the option key is then `auto-compact@inline`). `INSTALL.html` is the step-by-step user guide with a check after each step.

## 2.11 Why the injection is a command hook (decision 21)
The first design had the injection as a `classic.SessionStart` function hook inside the mod, with the handoff folder in the mod's `$.store`. It was replaced because the managed security plugin skips user-tier mod hooks on `classic.SessionStart`, so the mod's hook would silently not run. A plain plugin command hook is the documented route and is not skipped. Consequences: the code must run under `node` with no TypeScript and no imports from the mod (hence `.mjs` and the duplicated marker rules), and the hook has no access to the mod's memory, so it recovers the folder from the transcript instead (the mod API exposes no scratchpad path, and the mod no longer writes `$.store`).

## 2.12 UI
Two atoms, `banner` (string or null) and `memoryNotices` (list). A single `AbovePrompt` render hook draws them. It yields to the host (`next(e)`) when a survey is showing or both are empty, so it never covers anything it does not have to. Banner colour `warning`, notice colour `success`.

## 2.13 Non-obvious fixes and why each exists

Ordered by how likely a rebuilder is to get it wrong.

1. **A missing token count must not block marker handling** (`12cc964`). The first version ignored any turn end with no token count in WATCH. But markers can arrive at a turn end with no count (a fresh or just-compacted session), and a HANDOFF-READY there must still be honored. Now the missing count skips only the WATCH threshold gate and the BACKOFF threshold check.
2. **`failures` resets only on evidence the cycle works** (`9d802ef`, R12). See 1.13. Without this, a persistently failing ask never pauses.
3. **A run's compaction is retried at most three times, and three failed runs pause** (`21f2d0a` for `rejections`/R17; `f9d3107` and `8c4f835` for `compactFailures`/decision 25). See 1.13. The `min(n+1, 3)` hold at 3 (`8c4f835`) stops a `/now` from an auto-pause that fails again from growing the count past the pause point. Every run's HANDOFF-READY resets `failures`, which is why a second counter was unavoidable.
4. **Marker detection is independent of the phase.** The ask can be queued behind a user message, so its reply may land at a later turn end, after two marker-less turns already moved the run to BACKOFF. A late HANDOFF-READY still compacts (from any phase but PAUSED).
5. **Plugin messages must not clear the memory band** (`386fe72`). The band is meant to stay until Alden's next message. The first version compared only whether the text started with the tag, but the host prefixes plugin messages with `The auto-compact plugin sent a message:`, so the ask itself cleared the band. Now the tag may be on any of the first three lines, and any `The <name> plugin sent a message:` first line counts as a plugin message. (Same root cause makes the ask's `turnId` recording work: spec item 1.)
6. **The injection hook ran under no path check** (`77aca1a`). It first ran `main()` only if `import.meta.url` equalled `process.argv[1]`; under a symlink or macOS's `/tmp` → `/private/tmp` alias that comparison fails and the hook silently did nothing. Now it runs unconditionally, since nothing imports the file.
7. **The hook's marker rule must equal the mod's** (`2191036`). The hook's transcript scan first split on `\n` only and ignored fences and quotes, so a marker quoted in a code block or a `>` quote could (by reading the code, not a recorded incident) point the hook at the wrong folder. It now applies the same `trimEnd`, fence, and `>` rules as `parseMarkers`, with the fence state reset at the start of each text item.
8. **Never cut a surrogate pair** (`77a41e9`). Cutting the injection with a plain `slice` could end in half a surrogate pair (a lone surrogate in the output). `cut` drops a trailing high surrogate.
9. **Reset on resume as well as /clear** (`2976e95`). See 1.14.
10. **Hold messages typed during the ask turn** (`2b73662`), then **fix the review findings** (`095f66a`): the replay's toast on failure (R21) and exporting `first60` so the adapter's toast matches the reducer's.
11. **Empty the prompt box after a hold** (`6ca1261`, decision 38). Live finding (session D): the held text stayed in the prompt box, so Alden's next typed message was glued to it (`note held: what is 17 times 3?Quote, verbatim, ...`) and the text went out twice. The fix empties the box only if it holds exactly the held text, and does so from a 0 ms timer, **after** the hook has answered `{drop}`: a fill inside the hook could be undone when the engine puts the draft back. Re-run: the box was emptied 9 ms after the drop and the next message was clean (one sample; the `prompt.change` fallback was not needed).
12. **Inject pointers, not content** (`0c3f06e`, decision 37). The earlier approach (injecting file content within a 10,000-character budget, then a version that skipped files Claude Code had "already re-attached", decision 23, commits `a8e7379` and `e8a6f54`) was dropped. Probe results: Claude Code writes the compaction boundary and the re-attached rows **after** SessionStart hooks finish, so the skip could never fire (in both live compactions checked, the hook injected both files in full) and the proof logic was dead weight. The code is deleted; the spec keeps decision 23 marked superseded.
13. **Cancel the countdown when a turn starts** (`f3a414c`, decision 41). Live finding (session E, `countdownSeconds` 20): a background task's notification started a main-agent turn during the countdown, and the ask would have been queued behind it. The countdown is now cancelled by any main-agent turn start; the next turn end starts a fresh countdown (verified: the new ask went out 20.0 s after that turn ended).
14. **A refused ask must be handled** (`094a058`, decision 53). `$.prompt.submit` can resolve `{drop}` instead of rejecting, and the old code only had `.catch(failed)`, so a refused ask was silently ignored: no turn ever started for it, yet the run stayed in ASKING with the "messages will queue" banner up. (Inferred from the pre-fix code: only later marker-less turn ends would have moved it on, and in forced mode they would have counted as failed attempts.) Now the reducer settles it to BACKOFF (1.16). It required changing `.catch` to `.then(settled, failed)`.
15. **Defer the ask out of `command.run`** (in `register.ts` from the start; documented in its comment): the host refuses `prompt.submit` inside a `command.run` hook, so `/auto-compact:now` and a pause that releases held prompts submit from a 0 ms timer.
16. **Compact from a timer, not from the turn handler**, 1 s after the handoff check (spec 6.5). The e2e run called `session.compact` after the timer eight times and none was rejected (open item 5). Rejection is still handled (retry at the next turn end) because a turn (for example a background notification) can start in the gap.
17. **User-neutral runtime text** (`a1b4915`, decision 43). The skill, ask, compact instructions and INSTALL.html say "the user" (the block is `Awaiting User`) so the plugin can be shared; code comments and the spec keep Alden's name.
18. **`/auto-compact:now` while paused** (decision 14, spec 4.16): needed `returnToPaused` and routing all run endings through `settle` (the plan required one helper "so the paths cannot drift").
19. **The reducer's `lines` field is unused**: the marker's `(N lines)` is required by the grammar but nothing checks it against the file; the file check is existence and non-empty size.

<!-- UNSURE (2.13): several commit hashes and the item-5 parenthetical ("Same root cause makes the ask's turnId recording work: spec item 1") were read from skewed, partly clipped lines; verify against the repo. -->

## 2.14 Design decisions and alternatives rejected

Only reasons the spec, plan or code comments record are given as reasons. Where none is recorded, the table says so.

| Decision | Chosen | Alternative and why it lost |
|---|---|---|
| Who judges "safe moment" | The mod applies a cheap gate (main agent, turn ended normally, tokens at or above soft); the session's own model decides, via the skill's NOT-NOW (spec 4.4) | Reason beyond that not recorded. |
| Trigger | Turn end only (spec 4.2: "evaluation happens only at turn ends"). Evidence: every one of the analysed manual compactions happened at an idle turn end (spec 2.1) | Not recorded. |
| Reducer/adapter split | Pure reducer + effects | Logic inside hooks: the engine's test kit has no filesystem, network or process (plan F7), and the state machine is large. |
| Handoff location | The skill writes to the model's own scratchpad; the hook learns the folder from the HANDOFF-READY marker | The mod reading a scratchpad path: not in the mod API (plan F1). The spec records that the hook does not use the `scratchpad_dir` the docs give command hooks; no further reason is recorded. |
| Marker grammar | Strict: column 0, no fences, no quotes | Loose matching: a false HANDOFF-READY compacts a live session (plan "Review Focus" 1). |
| Post-compaction text | Pointer lines | Full content within a budget (decision 12), then skip-if-attached (decision 23): both superseded, 2.13 item 12. |
| Hold vs queue | Hold and replay as Alden's own | Let the host queue: the message landed inside the handoff turn and stayed unanswered until his next message (session A). |
| Hard threshold vs backoff | Hard overrides backoff (spec 6.2) | Reason not recorded beyond the rule that the hard threshold is forced. |
| Loop guard baseline | The first token reading after compaction | `tokensAfter`: the plan lists "first token reading after compaction, not `tokensAfter`" as a decision the spec did not make; no reason recorded. |
| Plan mode | No special handling (decisions 26 and 30 dropped) | The mod cannot see plan mode, and the managed security plugin bypasses the hooks that would reveal it. |
| Notice colour | Band above the prompt plus an unconditional prefixed log and toast | Colouring the log row with an `InfoNotice` hook: untested, not added. |
| Config surface | Five options; loop guard, budget and delay are constants (spec 5.1) | More options: "promote them later if Alden asks". |

## 2.15 Testing

`claude plugin test <dir>` runs every `tests/*.test.ts` with the engine test kit (`claude-code/testing`: `test`, `expect`, `mock`, `on`, a `world` of stubs). By grep there are about 241 `test(` declarations; I did not run them for this document.

| File | Count | Covers |
|---|---|---|
| `reducer-gate.test.ts` | 15 | Thresholds at the boundaries, no-count skip, subagent and non-answer ignored, `countdownSeconds`, loop guard (baseline, +50k, hard), `normalizeConfig`. |
| `reducer-ask.test.ts` | 51 | countdown-ask, NOT-NOW, no-marker timeout, HANDOFF-READY from each phase, bad path, handoff check, memory notices and band, backoff by turns and minutes, hard override, no-count marker handling, `rejections` (R17), and `ask.dropped` (decision 53). |
| `reducer-compact.test.ts` | 38 | Compaction outcomes, forced fallback, failures (R12) and auto-pause, pause, `/now`, `/now` from PAUSED and `returnToPaused`, reset, `compactFailures` (decision 25). |
| `reducer-hold.test.ts` | 28 | Decision 35: hold rule, release points, ask-turn id lifecycle, R20, R21, reset discard. |
| `reducer-cancel.test.ts` | 14 | Decision 41: cancel by a main-agent turn start in COUNTDOWN, band clearing, stale `countdown.done`, fresh countdown after cancel. |
| `markers.test.ts` | 15 | Grammar, fences, quotes, mid-sentence, CRLF, colons in rules, path rule. |
| `ask.test.ts` | 10 | Ask and compact-instruction text. |
| `inject.test.ts` | 33 | `buildInjection`, `findHandoffPath`, `injectionFor` with a fake filesystem, pointer lines, missing handoff, surrogate cut, budget constant equal in `.mjs` and `.ts`. |
| `register.test.ts` | 35 | The adapter against stubbed engine events: full flow, unawaited ask, config, rejections, errors and pause, memory notice and band, commands, `/now` while paused, clear, no token count, hold and replay, decision 38, decision 53. |
| `smoke.test.ts` | 2 | Banner text; the plugin loads and a 5 s countdown fires. |

`tests/helpers.ts` (`CFG`, `end(tokens, over)`, `at(phase, over)`, `kinds(effects)`) is not a test file. The `.mjs` is imported straight into the TypeScript tests with the fake I/O.

**End-to-end** (`tests/e2e/`): `make-fixtures.sh` creates a throwaway working folder `/private/tmp/auto-compact-e2e/` with twelve filler documents (about 20 KB each) to inflate context, and `settings.json` sets low thresholds (30000 soft, 60000 hard) for `auto-compact@inline`. The driving script is not in the repo. The procedure is in the plan's Task 12 and spec 9.3: a separate session launched with `--plugin-dir`, never a working session. Results (sessions A to E, 2026-10-23 and 24) are recorded in spec section 11.

**Validation**: `claude plugin validate <dir> --strict`.

## 2.16 Rebuild checklist

1. Create the plugin folder with `.claude-plugin/plugin.json` (A.1), `types/index.d.ts` (A.2), `hooks/hooks.json` (A.3), `commands/` (A.9), `.gitignore` (`tsconfig.json`), and the marketplace file at the repo root (A.11).
2. Write `hooks/lib/constants.ts` (A.4).
3. Write the reducer per 1.x and 2.4 and 2.6 (test-first: gate, markers, ask flow, compaction outcomes, hold, cancel).
4. Write `markers.ts` (A.6) and `ask.ts` (A.5).
5. Write the adapter per 2.5.
6. Write `inject-format.mjs` and `inject-hook.mjs` (A.7, A.8).
7. Write the skill (A.10).
8. Run `claude plugin test`, then `claude plugin validate --strict`.
9. Run the e2e checks against a throwaway session with low thresholds.

## 2.17 Verified and unverified (from the spec's section 11)

Verified live (2026-10-23/24): the ask's `turn.start` text is prefixed by the host; `session.compact` after the timer is not rejected (8 of 8); commands intercepted without `next`; the 10,000-character cap holds for `additionalContext`; a message typed during the ask turn is held and replayed (and the prompt-box fix works); NOT-NOW then re-ask on the third turn end; a background-task turn cancels the countdown; the skill writes to the session's own scratchpad and the hook finds it.

<!-- UNSURE: the right edge of the "Verified live" paragraph was clipped in the photo ("10,000-chara…", "cancels…"); the completions "character" and "cancels the" are inferred. -->

Unverified or unconfirmed:
- Whether SessionStart fires for a **subagent's** compaction (the `agent_id` guard stays).
- Whether the pending question stays visible in scrollback after compaction (the summary and handoff carry it regardless).
- The installed `/config` key (`auto-compact@claude-mods`), whether the marketplace install copies or links files, and whether an install prompts running sessions to reload. (INSTALL.html records a later check that `/reload-plugins` loaded the plugin in a running session on 2.1.310.)
- The memory band's colour rendering live (not reproduced; no `InfoNotice` hook was added).
- Whether `/reload-plugins` counts as a turn end (INSTALL.html says so).
- Whether the host coerces `plugin configure` string values to numbers: `normalizeConfig` accepts only real numbers and would silently use the default for a numeric string. The e2e settings file uses real numbers.
- What happens to timers created before a plugin reload: `register()` resets the module's `timers` array without cancelling old timers.
- Why a Claude Desktop session wrote the handoff but did not compact.
- `countdownSeconds: 0` end to end.

<!-- UNSURE: the last words of the "coerces string values" bullet were clipped at the right edge ("The e2e settings file us…  numbers."). -->

---

# Appendix A. Verbatim files

Copied from the repository by script when this document was generated. If the repo changes, regenerate or trust the repo.

## A.1 `.claude-plugin/plugin.json`
````json
{
  "name": "auto-compact",
  "version": "0.1.0",
  "description": "Writes a handoff and compacts the session automatically when the context grows past a threshold, never resuming work without a go-ahead.",
  "author": {
    "name": "Alden Penn"
  },
  "types": "./types/index.d.ts",
  "userConfig": {
    "softThreshold": {
      "type": "number",
      "title": "Soft threshold (tokens)",
      "description": "Context size at which auto-compact asks Claude to write a handoff and compact. Claude may answer not now.",
      "default": 150000,
      "min": 1
    },
    "hardThreshold": {
      "type": "number",
      "title": "Hard threshold (tokens)",
      "description": "Context size at which the ask is forced: Claude cannot answer not now, and any not-now backoff is skipped.",
      "default": 300000,
      "min": 1
    },
    "retryTurns": {
      "type": "number",
      "title": "Retry after (turns)",
      "description": "After a not-now, ask again at this many turn ends, or after retryMinutes, whichever comes first.",
      "default": 3,
      "min": 1
    },
    "retryMinutes": {
      "type": "number",
      "title": "Retry after (minutes)",
      "description": "After a not-now, ask again at the first turn end this many minutes later, or after retryTurns, whichever comes first.",
      "default": 5,
      "min": 1
    },
    "countdownSeconds": {
      "type": "number",
      "title": "Countdown (seconds)",
      "description": "Seconds the countdown banner shows before Claude is asked to write a handoff. 0 skips the countdown.",
      "default": 5,
      "min": 0
    }
  }
}
````

## A.2 `types/index.d.ts`
````ts
declare module 'claude-code' {
  interface PluginState {
    'auto-compact': {
      banner: string | null
      memoryNotices: { file: string; rule: string }[]
    }
  }
}
````

## A.3 `hooks/hooks.json`
````json
{
  "modules": ["./register.ts"],
  "hooks": {
    "SessionStart": [
      { "matcher": "compact",
        "hooks": [ { "type": "command", "command": "node \"${CLAUDE_PLUGIN_ROOT}/hooks/inject-hook.mjs\"", "shell": "bash", "async": false, "timeout": 30 } ] }
    ]
  }
}
````

## A.4 `hooks/lib/constants.ts`
````ts
export const LOOP_GUARD_TOKENS = 50_000
export const INJECT_BUDGET_CHARS = 10_000
export const COMPACT_DELAY_MS = 1_000
export const ASK_TAG = '[auto-compact ask]'
export const BANNER_COMPACTING = '*** Auto-compacting: messages will queue ***'

export const bannerCountdown = (seconds: number): string =>
  `*** Auto-compaction in ${seconds}s ***`
````

## A.5 `hooks/lib/ask.ts`
````ts
import { ASK_TAG } from './constants'
import type { Mode } from './reducer'

export { ASK_TAG } from './constants'

export type AskInput = { mode: Mode; focus?: string; tokens: number | null; attempt: 1 | 2; softThreshold: number; hardThreshold: number }

export function buildAsk(i: AskInput): string {
  const lines: string[] = [
    ASK_TAG,
    `Context is at ${i.tokens ?? 'unknown'} tokens (soft threshold ${i.softThreshold}, hard threshold ${i.hardThreshold}). Mode: ${i.mode}.`,
  ]
  if (i.attempt === 2) lines.push('Attempt 2 of 2: the previous forced handoff attempt failed.')
  if (i.focus) lines.push(`Focus: ${i.focus}`)
  lines.push(
    'Invoke the Skill tool with skill "auto-compact:handoff", passing the mode, the focus if any, the token count, and the folder <your scratchpad directory>/auto-compact/.',
    'Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote:',
    'HANDOFF-READY: <path> (<N> lines) - when the handoff is written. Always write "lines", even when N is 1.',
  )
  if (i.mode === 'normal') {
    lines.push('NOT-NOW: <reason> - if this is not a safe moment to compact. Give one short reason.')
  } else {
    lines.push('NOT-NOW is not allowed in forced mode: the handoff must be written now.')
  }
  lines.push(
    'MEMORY-WRITTEN: <file>: <rule> - one line per memory file you wrote or changed during the handoff.',
    'Do not resume work after replying, and do not treat this as a go-ahead.',
  )
  return lines.join('\n')
}

export function buildCompactInstructions(dir?: string): string {
  const text =
    'A handoff snapshot and the session rules will be re-injected after compaction, so keep the summary short. Preserve any pending question to the user verbatim. Never imply a go-ahead.'
  if (dir === undefined) return text
  return `${text} End the summary with this line, verbatim: "If no line starting [auto-compact] handoff.md is in your context, read ${dir}/session-rules.md, then ${dir}/handoff.md, before acting."`
}
````

## A.6 `hooks/lib/markers.ts`
````ts
export type Markers = {
  handoffReady?: { path: string; lines: number }
  notNow?: { reason: string }            // reason cut to 300 chars
  memoryWritten: { file: string; rule: string }[]
}

const HANDOFF_READY = /^HANDOFF-READY: (.+) \((\d+) lines\)$/
const NOT_NOW = /^NOT-NOW: (.+)$/
const MEMORY_WRITTEN = /^MEMORY-WRITTEN: (.+?): (.+)$/
const REASON_CAP = 300

// Reads the answer line by line. Lines inside a ``` fence and quoted lines (starting with '>') are skipped.
// The first HANDOFF-READY wins; a matched HANDOFF-READY leaves notNow undefined. The first NOT-NOW wins.
export function parseMarkers(answer: string): Markers {
  const out: Markers = { memoryWritten: [] }
  let inFence = false
  let notNowLine: string | undefined

  for (const raw of answer.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (line.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || line.startsWith('>')) continue

    const ready = HANDOFF_READY.exec(line)
    if (ready) {
      if (out.handoffReady === undefined) {
        out.handoffReady = { path: ready[1], lines: parseInt(ready[2], 10) }
      }
      continue
    }

    const memory = MEMORY_WRITTEN.exec(line)
    if (memory) {
      out.memoryWritten.push({ file: memory[1], rule: memory[2] })
      continue
    }

    const notNow = NOT_NOW.exec(line)
    if (notNow && notNowLine === undefined) {
      notNowLine = notNow[1]
    }
  }

  if (out.handoffReady === undefined && notNowLine !== undefined) {
    out.notNow = { reason: notNowLine.slice(0, REASON_CAP) }
  }
  return out
}

// Absolute path, no '..' segment, basename exactly 'handoff.md', parent directory exactly 'auto-compact'.
export function isHandoffPath(path: string): boolean {
  if (!path.startsWith('/')) return false
  const parts = path.split('/')
  if (parts.includes('..')) return false
  const n = parts.length
  return n >= 2 && parts[n - 1] === 'handoff.md' && parts[n - 2] === 'auto-compact'
}
````

<!-- UNSURE (A.6): in the photo, the fence check on line 875 shows `startsWith('````')`; transcribed as three backticks to match the comment "Lines inside a ``` fence". -->

## A.7 `hooks/inject-hook.mjs`
````js
// SessionStart command hook (matcher "compact"): after a compaction, point the model at the
// session's rules and handoff, one line each (spec 4.14, decisions 21 and 37). Reads the hook input
// from stdin, prints one JSON line with `additionalContext`, and always exits 0.
import { readFileSync, statSync } from 'node:fs'

import { errorNote, injectionFor } from './lib/inject-format.mjs'

const io = {
  readText: path => readFileSync(path, 'utf8'),
  exists: path => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  },
  mtimeMs: path => statSync(path).mtimeMs,
}

const output = text => JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } })

function main() {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'))
    const text = injectionFor(input, io)
    if (typeof text === 'string') process.stdout.write(`${output(text)}\n`)
  } catch (err) {
    process.stdout.write(`${output(errorNote(err))}\n`)
  }
  process.exitCode = 0
}

// Run unconditionally: nothing imports this file, and a path check fails under a symlink or the /tmp alias.
main()
````

## A.8 `hooks/lib/inject-format.mjs`
````js
// The text a compacted session gets back (spec 4.14, decision 37): one pointer line per file, the
// session's rules first, then its handoff. The files' content is never read here, only whether each
// exists and when it was written: Claude Code re-attaches recently written files after a compaction
// itself, and it writes the post-compact rows only after this hook finishes, so a re-attachment can
// never be proven from here (decision 23 is superseded).
// Plain ES module with no imports: the SessionStart command hook (inject-hook.mjs) runs it under
// node, which cannot load TypeScript. Keep INJECT_BUDGET_CHARS equal to hooks/lib/constants.ts
// (tests/inject.test.ts asserts it); it now only guards against very long paths.
// Decision 27: when the marker's handoff.md is missing, one line names it and any handoff.prev1.md.

/** @typedef {{ name: 'session-rules.md' | 'handoff.md', path: string, mtimeMs: number }} InjectFile */
/** @typedef {{ readText: (path: string) => string, exists: (path: string) => boolean, mtimeMs: (path: string) => number }} InjectIo */

export const INJECT_BUDGET_CHARS = 10_000

export const NO_HANDOFF_NOTE = 'no auto-compact handoff for this session'

// A prefix of at most `n` code units that never ends in half a surrogate pair (it may be one shorter).
/** @param {string} s @param {number} n @returns {string} */
function cut(s, n) {
  const out = s.slice(0, n)
  const last = out.charCodeAt(out.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? out.slice(0, -1) : out
}

// The one line for a file that exists (decision 37). Throws on an mtime that is not a valid date.
/** @param {InjectFile} f @returns {string} */
const pointerLine = f =>
  `[auto-compact] ${f.name} (${f.path}, written ${new Date(f.mtimeMs).toISOString()}): read it before acting unless its full content is already in your context`

// The line that stands in for the marker's handoff.md when it is missing (decision 27).
/** @param {string} path @param {string | null} prevPath @returns {string} */
const missingLine = (path, prevPath) =>
  prevPath === null ? `handoff missing at ${path}` : `handoff missing at ${path}; previous snapshot: ${prevPath}`

// The rules' line, then the handoff's line (or, with no handoff file, `missingHandoff`, decision 27),
// joined by newlines and held to the budget. The no-handoff note when there is nothing to name.
/**
 * @param {InjectFile[]} files
 * @param {string} [missingHandoff]
 * @returns {string}
 */
export function buildInjection(files, missingHandoff) {
  const rules = files.find(f => f.name === 'session-rules.md')
  const handoff = files.find(f => f.name === 'handoff.md')
  /** @type {string[]} */
  const lines = []
  if (rules !== undefined) lines.push(pointerLine(rules))
  if (handoff !== undefined) lines.push(pointerLine(handoff))
  else if (missingHandoff !== undefined) lines.push(missingHandoff)
  if (lines.length === 0) return NO_HANDOFF_NOTE
  return cut(lines.join('\n'), INJECT_BUDGET_CHARS)
}

const HANDOFF_READY = /^HANDOFF-READY: (.+) \((\d+) lines\)$/

// Same rule as markers.ts isHandoffPath and the skill contract: absolute, no '..', .../auto-compact/handoff.md.
/** @param {string} path @returns {boolean} */
function isHandoffPath(path) {
  if (!path.startsWith('/')) return false
  const parts = path.split('/')
  if (parts.includes('..')) return false
  const n = parts.length
  return n >= 2 && parts[n - 1] === 'handoff.md' && parts[n - 2] === 'auto-compact'
}

/**
 * Path of the latest valid handoff named by a HANDOFF-READY marker in a JSONL transcript, or null.
 * @param {string} transcriptText
 * @returns {string | null}
 */
export function findHandoffPath(transcriptText) {
  /** @type {string | null} */
  let found = null
  for (const raw of transcriptText.split('\n')) {
    let row
    try {
      row = JSON.parse(raw)
    } catch {
      continue
    }
    if (row === null || typeof row !== 'object' || row.type !== 'assistant' || row.isSidechain === true) continue
    const content = row.message?.content
    if (!Array.isArray(content)) continue
    for (const item of content) {
      if (item === null || typeof item !== 'object' || item.type !== 'text' || typeof item.text !== 'string') continue
      // Same per-line rule as markers.ts parseMarkers: each line trimEnd()ed; lines inside a ``` fence
      // (closed at the start of each text item) and quoted lines (starting with '>') are skipped.
      let inFence = false
      for (const raw of item.text.split(/\r?\n/)) {
        const line = raw.trimEnd()
        if (line.startsWith('```')) {
          inFence = !inFence
          continue
        }
        if (inFence || line.startsWith('>')) continue
        const m = HANDOFF_READY.exec(line)
        if (m !== null && isHandoffPath(m[1])) found = m[1]
      }
    }
  }
  return found
}

/**
 * The no-handoff note with an error message after it, cut so the whole string stays within the budget.
 * @param {unknown} err
 * @returns {string}
 */
export function errorNote(err) {
  const message = err instanceof Error ? err.message : String(err)
  const prefix = `${NO_HANDOFF_NOTE} (`
  return `${prefix}${cut(message, Math.max(0, INJECT_BUDGET_CHARS - prefix.length - 1))})`
}

const NAMES = /** @type {const} */ (['session-rules.md', 'handoff.md'])

/**
 * The text to inject for one SessionStart hook input, or null when nothing should be added. Never throws.
 * Reads the transcript only; for each file, only whether it exists and its mtime.
 * @param {{ source: string, agent_id?: string, transcript_path: string }} input
 * @param {InjectIo} io
 * @returns {string | null}
 */
export function injectionFor(input, io) {
  try {
    if (input.source !== 'compact' || input.agent_id !== undefined) return null
    const handoffPath = findHandoffPath(io.readText(input.transcript_path))
    if (handoffPath === null) return NO_HANDOFF_NOTE
    const dir = handoffPath.slice(0, handoffPath.lastIndexOf('/'))
    /** @type {InjectFile[]} */
    const files = []
    for (const name of NAMES) {
      const path = `${dir}/${name}`
      try {
        if (!io.exists(path)) continue
        const file = { name, path, mtimeMs: io.mtimeMs(path) }
        pointerLine(file) // an mtime that is not a valid date counts as absent
        files.push(file)
      } catch {
        // Skipped, as an absent file is.
      }
    }
    if (files.some(f => f.name === 'handoff.md')) return buildInjection(files)
    // Decision 27: name the missing handoff, and its last rotated snapshot if one exists (not read).
    const prevPath = `${dir}/handoff.prev1.md`
    let prevExists = false
    try {
      prevExists = io.exists(prevPath) === true
    } catch {
      // A failed check counts as no snapshot.
    }
    return buildInjection(files, missingLine(handoffPath, prevExists ? prevPath : null))
  } catch (err) {
    return errorNote(err)
  }
}
````

<!-- UNSURE (A.8): fence-toggle test in findHandoffPath transcribed as three backticks (photo shows what may be four); a few whitespace/indent details are approximate. -->

## A.9 `commands/now.md` and `commands/pause.md`
````md
---
description: Write a handoff and compact now (forced).
---

Handled by the auto-compact mod. Do nothing and reply with nothing.
````

````md
---
description: Pause or resume auto-compact.
---

Handled by the auto-compact mod. Do nothing and reply with nothing.
````

## A.10 `skills/handoff/SKILL.md`
````md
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

- Never resume work. Never treat anything as a go-ahead; only the user's explicit "go ahead" is one.
- Never edit any CLAUDE.md. Flag a proposed change under Awaiting User.
- Do not invent state. If the conversation does not establish a fact, omit it or mark it `[unverified]`. A confident wrong handoff is worse than an honest gap.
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

First line: a header with your role, the write time, the token count and the mode.

Then these blocks, in this order, omitting any that are empty:

| Block | Content |
|---|---|
| Task State | 3-5 sentences, written last and checked against every other block, so it cannot contradict them. |
| Git/Head | Live-checked, otherwise `[unverified]`. |
| Running | Agents, worktrees, ports, awaited peer sessions. Each agent entry lists the agent's ID and its output-file path, for your own use; the rule against quoting agent IDs applies only to replies to the user. |
| Awaiting User | Items with stable bold titles. The pending question verbatim. |
| Decisions Locked | One line each plus a pointer. If unsure a decision was final, put it under Open Questions. |
| Deferred | Item plus trigger. |
| Gotchas | Symptom plus guard. A fact already recorded in the spec is referenced by section (for example "see spec 4.15"), not copied. |
| Open Questions | |
| Next | Ordered. Ends with "on go: ..." or "wait for the user". |
| Pointers | Things to re-read rather than recall. Leave out evidence pointers unless the next step needs them. |
| Retired since last snapshot | Every item in `handoff.prev1.md` not carried forward, with a reason: done + sha, superseded, or no longer relevant. |

Size: target 40-60 lines; soft cap 80 lines or about 8k chars, whichever comes first. Overflow goes to `decisions.md`, `done.md` or `research.md` in the same folder (append-only is fine; they are never injected). Never truncate. Use pointers, not copies. Never copy rules already in CLAUDE.md or memory.

## Step 4: `session-rules.md`

In the same folder; add or retire only, each rule dated. Sections: Identity (role, peer sessions); Session rules (ports, spend caps, standing authority, stop rules); Restrictions from other sessions. The injection budget after compaction is 10,000 chars in total, with `session-rules.md` injected first and in full, so keep rules short and link a file for anything long.

## Step 5: durable rules

If a global or project rule is missing from memory, write it to memory and keep it out of the handoff. Each write gets one `MEMORY-WRITTEN:` line in Step 6.

## Step 6: reply

Reply with exactly these lines and nothing else:

1. `HANDOFF-READY: <path> (<N> lines)`
2. Then zero or more, one per memory write: `MEMORY-WRITTEN: <memory file>: <one-line rule>`

The mod's parser is strict:

- Each marker starts at column 0, outside any code fence, not quoted with `>`.
- `<path>` is absolute, has no `..` segment, and ends `/auto-compact/handoff.md`. `<N>` is the line count of the file as written; write "lines" even when N is 1.
- `<memory file>` is an absolute path with no ": " in it (the file ends at the first ": "). The rule follows on the same line.
````

## A.11 `../.claude-plugin/marketplace.json` (repo root)
````json
{
  "name": "claude-mods",
  "owner": { "name": "Alden Penn" },
  "description": "Alden's Claude Code mods",
  "plugins": [
    { "name": "auto-compact", "source": "./auto-compact", "description": "Hands-off compaction with a lean handoff snapshot" }
  ]
}
````

## A.12 `tests/e2e/settings.json`
````json
{ "pluginConfigs": { "auto-compact@inline": { "options": { "softThreshold": 30000, "hardThreshold": 60000, "retryTurns": 3, "retryMinutes": 5, "countdownSeconds": 5 } } } }
````

---

# Appendix B. Exact runtime text

## B.1 The ask (output of `buildAsk`)

Normal mode (attempt 1; `Focus:` appears only when a focus exists; the attempt-2 line only on attempt 2, forced):

```
[auto-compact ask]
Context is at <tokens or "unknown"> tokens (soft threshold <soft>, hard threshold <hard>). Mode: normal.
[Attempt 2 of 2: the previous forced handoff attempt failed.]
[Focus: <focus>]
Invoke the Skill tool with skill "auto-compact:handoff", passing the mode, the focus if any, the token count, and the folder <your scratchpad directory>/auto-compact/.
Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote:
HANDOFF-READY: <path> (<N> lines) - when the handoff is written. Always write "lines", even when N is 1.
NOT-NOW: <reason> - if this is not a safe moment to compact. Give one short reason.
MEMORY-WRITTEN: <file>: <rule> - one line per memory file you wrote or changed during the handoff.
Do not resume work after replying, and do not treat this as a go-ahead.
```

Forced mode replaces the NOT-NOW line with: `NOT-NOW is not allowed in forced mode: the handoff must be written now.` and says `Mode: forced.`

## B.2 The compaction instructions (`buildCompactInstructions`)

Without a known folder:

```
A handoff snapshot and the session rules will be re-injected after compaction, so keep the summary short. Preserve any pending question to the user verbatim. Never imply a go-ahead.
```

With a folder `<dir>`, this is appended after a space:

```
End the summary with this line, verbatim: "If no line starting [auto-compact] handoff.md is in your context, read <dir>/session-rules.md, then <dir>/handoff.md, before acting."
```

## B.3 Banners
- `*** Auto-compaction in <countdownSeconds>s ***`
- `*** Auto-compacting: messages will queue ***`

## B.4 Toasts
| When | Text |
|---|---|
| Not-now | `Not now: <reason>` |
| Bad path | `Handoff path rejected, not an auto-compact handoff file: <path>` |
| Failed check, normal | `Handoff file missing or empty: <path>` |
| Forced fallback | `Forced handoff failed twice; compacting with the last good snapshot: <path>` |
| Forced, none | `Forced handoff failed twice and there is no good snapshot; not compacting` |
| Compaction done | `Auto-compacted <before> -> <after>` (`?` for a missing count) |
| Skip | `Auto-compact skipped: <reason>` |
| 3 failed compactions | `Auto-compact paused: compaction failed in 3 runs in a row: <message>` |
| 3 errors | `Auto-compact paused after <n> consecutive errors: <message>` |
| One error | `Auto-compact error: <message>` |
| Hold | `Held until after compaction: <first 60 characters>` |
| Discard | `Held message discarded (session changed): <first 60 characters>` |
| Replay failed or refused | `Held message not delivered: <first 60 characters>` |
| Ask refused (first since delivery) | `Auto-compact: ask not sent: <reason>` |
| Memory write | `[auto-compact ▸ memory] <file>: <rule>` |

## B.5 Log lines
`auto-compact: no marker after 2 turn ends; treated as not-now`; `auto-compact: ask not sent: <reason>`; `auto-compact: held message not sent: <reason>`; `auto-compact error: <message>`; `auto-compact: compaction rejected: <message>` (debug sink); `auto-compact: prompt box not emptied after a hold: <message>`; `[auto-compact ▸ memory] <file>: <rule>`.

## B.6 Command replies
`Auto-compact is already running.`; `Auto-compact started (forced).`; `Auto-compact started (forced); it stays paused afterwards.`; `Auto-compact is running a requested compaction and stays paused afterwards.`; `Auto-compact paused`; `Auto-compact resumed`.

## B.7 Other
- Drop reason for a held prompt: `held by auto-compact until the compaction finishes`.
- Memory band row: `Memory written: <file>: <rule>`.
- Atom keys: `{ plugin: 'auto-compact', key: 'banner' }`, `{ plugin: 'auto-compact', key: 'memoryNotices' }`.
- Injection strings: see 1.15 and A.8.

---

# Appendix C. Decision and ruling index

Decisions are in the spec, section 4 (stable numbers), and the e2e results in section 11.

| Ref | Subject | Where |
|---|---|---|
| 4.2 | Autonomy, countdown, backoff, banners, decisions 35 and 41 summary | spec 4.2 |
| 4.3, 4.4 | Thresholds; the cheap gate | spec 4.3, 4.4 |
| 4.5, 4.10, 4.18 | Handoff shape, size cap, format fixes | spec 4.5, 4.10, 4.18 |
| 4.8 | `session-rules.md` | spec 4.8 |
| 4.13, 4.15 (decisions 12/13) | Memory-write notice and its colour fallback | spec 4.13, 4.15 |
| 4.14 (decision 12) | Injection cap; amended by decision 37 | spec 4.14 |
| 4.16 (decision 14) | `/auto-compact:now` while paused | spec 4.16 |
| 4.17 (decision 15) | Build method (not behavior) | spec 4.17 |
| 4.19 (decision 43) | User-neutral runtime text | spec 4.19 |
| 4.20 (decision 53) | Refused submissions | spec 4.20 |
| 21 | Injection as a command hook | spec 5, 6.6 |
| 22b | Pointer line in the compact instructions | spec 6.5 |
| 23 | Skip re-attached files (superseded by 37) | spec 6.6 |
| 25 | `compactFailures` | spec 6.5, 8 |
| 26, 30 | Plan-mode handling (dropped) | spec 8 |
| 27 | Missing handoff line | spec 6.6, 8 |
| 35 | Hold prompts during the ask turn | spec 4.2, 6.4, 6.5 |
| 37 | Pointer lines, not content | spec 4.14, 6.6 |
| 38 | Empty the prompt box after a hold | spec 6.4, 8 |
| 41 | Countdown cancelled by a turn start | spec 4.2, 6.3 |
| 53 | Refused ask | spec 4.20, 8 |
| R8 | Forced mode, bad path in ASKING is a failed attempt | `reducer.ts` comment |
| R10, R11 | `settle` is the one place a run ends | `reducer.ts` comment |
| R12 | `failures` resets only on marker or compaction evidence | `reducer.ts` comment, commit `9d802ef` |
| R13 | Folder pointer line in the compact instructions | `register.ts` comment |
| R17 | Third consecutive rejection is a handler failure | `reducer.ts` comment, commit `21f2d0a` |
| R20 | Held prompts: release on aborted/refused/errored ask turn; keep through a compacting run | spec 4.2 / 6.4 / 6.5 |
| R21 | A failed replay is toasted first | spec 6.5 |

The R-numbers are rulings recorded outside the files in this repo (the spec describes R20 and R21; the code comments cite the others). Their meaning above is taken from those comments.

---

# Appendix D. Git history landmarks

`5fade7e` spec · `da91196` plan · `43f56a1` scaffold · `1744e4e` reducer core · `5a61d21` markers · `2f20135` ask flow · `415f7df` outcomes and commands · `ba07cde` adapter · `1ce9e1c` skill · `8a9fc7f` first injection · `17685eb` marketplace · `7ef2390` injection as a command hook · `a8e7379`/`e8a6f54` skip re-attached files (later removed) · `f9d3107` three failed compactions pause · `0c3f06e` pointer lines · `2b73662` hold prompts · `6ca1261` empty the prompt box · `f3a414c` cancel countdown · `a1b4915` user-neutral text · `ca47ddb` README · `094a058` refused submits.
