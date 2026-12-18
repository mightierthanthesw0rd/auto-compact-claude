# Live-test drivers for auto-compact v1.0.0 (L1, L2, L3, L6)

These scripts start a real Claude Code session in a hidden terminal (tmux), load the plugin with
`--plugin-dir`, type a scripted conversation into it, and then grade what the host wrote down: the debug log, the
session transcript and `handoff.md`. They cost real money (Haiku, a few cents per run), so read "Spend guard" first.

They are meant to live at `<plugin repo>/tests/live/`. Everything is written relative to the script's own folder, except the spend tally (see "Spend guard").

## What you need

`tmux`, `claude`, `git`, `python3`, `perl` and `bun`. Nothing here runs `claude -p`; every run is an interactive
session, because the compaction hook is passed through in `-p` mode.

## 1. Prepare the plugin copy under test

Test a detached copy of one commit, so the code cannot change under a run:

```
cd tests/live
PLUGIN_DIR=$(bash lib.sh prepare <sha>)     # makes /private/tmp/ac-live-src-<sha7> and runs `claude plugin validate`
export PLUGIN_DIR
```

`prepare` prints only the folder on stdout. It stops if validation fails. When you are done:
`bash lib.sh cleanup <sha>`. If you skip `prepare`, `PLUGIN_DIR` defaults to the repo two folders above this one
(the working copy), which can move under you.

Every run checks the plugin's own `load` line before it types anything: `root=` must be the same folder as
`PLUGIN_DIR` and every option must equal what the run wrote to `settings.json`. If not, the run stops and says why.

## 2. Run a test

```
bash L1.sh a          # own trigger, end to end (about 3 min)
bash L1.sh b          # typed /compact during a countdown (waits 45 s at the end)
bash L1.sh c          # typed /compact during a backoff, then two more turns (a leftover backoff would hold the second)
bash L1.sh d          # Path 1 compacts straight from a turn end (no countdown): does the host accept the plugin's /compact? (about 1-2 min)
bash L2.sh a|b|c|d|e  # NOT-NOW, backoff, hard threshold, abort by a typed message, our own timeout
bash L3.sh a|b|c|c2|d|e   # nothing-to-fork (/clear, resume), bad reply, empty reply, our timeout, Escape
bash L6.sh a          # the engine's mid-turn auto-compaction with a slow hook, then a typed /compact (5-15 min)
```

`all` runs every sub-run of one driver in turn. Every driver prints its usage block and exits (code 64) when run with no
argument, and starts nothing.
`MODEL` (default `haiku`) and `PLUGIN_DIR` are the main knobs; each driver lists the rest in its header.
Suggested order: `L1.sh a` first. If it cannot load the plugin or reach the hook, nothing else will work.

Each run uses `/private/tmp/ac-live-<test>-<run>/` (wiped at the start) and its own tmux socket, so a stuck run
never touches another. To look at a live run: `tmux -L ac-live-L1-a attach` (detach with ctrl-b d).

Expected cost per run, on Haiku. The measured figures come from the `/cost` totals of the 2026-12-17 and 2026-12-18 runs in
the spend tally; the others are my estimate from those:

| Run | Cost | Basis |
|---|---|---|
| L1a | $0.016-0.025 | measured |
| L1b | about $0.01 | measured ($0.007) |
| L1c | about $0.015 | measured $0.0125 before two more turns were added; the estimate adds two short turns |
| L1d | about $0.01-0.02 | estimate: two short turns and one fork at a turn end, like L1a without the subagent |
| L2a-e | $0.006-0.008 each | measured |
| L3a-e | $0-0.008 each; L3b about $0.013 | measured (L3b counts two processes) |
| L6a | $0.05-0.11 | measured before the typed /compact was added; that adds one more fork |

### L1d: the plugin's compaction from inside the turn-end hook

What it proves: when Path 1 compacts directly from a main-agent turn end (no countdown, no safety check), the host accepts
the `/compact` the plugin issues while it is still inside the turn-end hook, the hook answers with a handoff, and the
session goes on. If the host refuses it, the plugin should retry at the next turn end; L1d shows that too.

Settings (exact): `softThreshold 1000`, `hardThreshold 1500`, `countdownSeconds 0`, `loopGuardTokens 900000`, permission mode
`acceptEdits`, model Haiku. The first turn end of any real session is far above 1500 tokens (a fresh Haiku session already holds
tens of thousands for the system prompt and tools; L2c runs the same hard threshold of 1500 and compacts at its first turn end),
so Path 1 goes idle to compacting at once with cause `turn.complete`. The driver sends "Reply with exactly: one", waits for
`compact.return`, then sends "Reply with exactly: two" to show the session goes on. If the host refused the command, the second
turn end retries it (the driver waits for that).

Grading (`check.mjs L1d`): PASS needs `trigger.state ... to=compacting cause=turn.complete` with no countdown or safety check
before it; `trigger.command result=ran` (the plugin's own line for the host's answer); a `compact.entry ownCompact=true path=fork`
followed by `compact.return kind=handoff`; the reset; a transcript with the boundary, the handoff message as the first row after
it, no built-in summary, and the second message answered. FAIL: `trigger.command` says `refused` or `no-compaction` (the detail and
any host lines that mention the command and a refusal are shown), or no compaction followed. INCONCLUSIVE: the turn end reached
the soft threshold but not the hard one (the run proved nothing about the turn-end path; lower `HARD` and rerun).

## 3. Read the results

At the end of every run, `finish` prints the grader's verdict and saves it as `check.txt` in the run folder:

```
PASS L1a.entry exactly one compact.entry, path=fork ... (log:10 ...)
FAIL L1a.return compact.return kind=handoff: log:15 compact.return[c1] kind=fallback ...
INFO common.usage $.session.usage() inside the hook: status=unavailable ...
INCONCLUSIVE L1a.subagent the <agent-message> row is BEFORE the boundary ...; rerun with a longer SUB_SLEEP
RESULT FAIL L1a: 17 pass, 1 fail, 5 info, 1 inconclusive; not exercised: L1a.subagent
```

- **PASS / FAIL** are assertions. A FAIL cites its evidence: `log:<n>` is a line of `debug.log`, `row:<n>` a line of
  the transcript.
- **INCONCLUSIVE** means the run did not exercise what the check is about: the fork finished before Escape landed, the
  typed message arrived outside the hook, the hook was never reached, the subagent report landed before the compaction, a
  safety check answered before it could be interrupted, no second compaction happened in L6, the plant of L2a broke, and
  so on. It is not a failure of the plugin and it is not a pass. **Rerun the run.** A run counts as a pass only at
  `RESULT PASS` (exit 0).
- **INFO** is something to look at, not a verdict: every `compact.precompute` and what followed it, every
  `compact.usage status=`, every forced override (`FORCED RUN: ...`), where the subagent report landed, the safety
  check's answers, and things the host decided that the design did not predict.
- The grader prints one `RESULT` line and sets the exit code: **0** `RESULT PASS`, **1** `RESULT FAIL` (any FAIL line; a FAIL
  wins over an INCONCLUSIVE), **2** `RESULT INCONCLUSIVE` (no FAIL, but at least one INCONCLUSIVE line; the `RESULT` line
  names the checks that were not exercised), 64 for a bad command line. The drivers pass these codes on: a driver exits with
  the worst code of the sub-runs it ran (1 beats 2 beats 0), and 130 or 143 when interrupted. Re-grade without rerunning the
  session: `bun check.mjs L1a /private/tmp/ac-live-L1-a`.
- When one `call=` logs more than one `compact.return` line (a rejected built-in compaction used to log two), the checks grade the
  first and an INFO line (`common.return-count`) names the rest. Every safety-check answer and its reason is listed as an INFO
  line (`common.check-reason`).

Other files in the run folder: `steps.txt` (timestamped driver steps), `facts.txt` (what loaded, where the
transcript and `handoff.md` are), `marks.txt` (wall-clock marks the grader compares with log times), `ac.txt` (the
plugin lines and compaction lines of the host log), `cost.txt`, `pane-*.txt` (named snapshots), `tick-*.txt` (the
pane every 0.5 s, saved only when it changed, with times in `tick-index.txt`; this is how a transient toast or banner is
caught), and a copy of `handoff.md`.

What the grader expects from the host (learned in round 1, 2026-12-18):

- A compaction resets Path 1 as `trigger.state ... cause=compact.completed` (not `trigger.reset`, which is only for
  /clear, resume and unload). If the state was already idle, no state line is logged and the `trigger.loop_guard
  action=baseline` line that follows is the visible sign.
- `backoff=` on `trigger.state` is the turns left. Right after a NOT-NOW it equals `retryTurns` from the load line.
- After `/clear`, `/compact` finds nothing to fork and the host itself refuses ("Not enough messages to compact."):
  L3a expects that message, no boundary, no pointer, and a `compact.return kind=fallback nextResult=rejected` line (the plugin
  logs the rejection before rethrowing it; `nextResult=skip` is accepted too). A log from before that line existed is graded
  with the missing line as INFO (`L3a.no-return`).
- After Escape on a running `/compact`, the host puts `/compact ` back in the input box; `clear_input` in `lib.sh` empties
  it before the next message is typed. L3e types its own `/compact`, so it does not depend on how the plugin treats Escape on
  its own compaction (that will become a plain cancel: no failure count, no retry); no check assumes Escape is a failure.
- The host stops a turn with "Autocompact is thrashing" if the context refills within 3 turns of the last compact, 3
  times in a row. L6 is sized so compactions are 4 or more model requests apart (the header of `L6.sh` has the arithmetic;
  `L6a.spacing` shows the real gaps).
- This host version puts the session scratchpad at `/private/tmp/claude-<uid>/s/<digits>/scratchpad`; `finish` finds it
  from the debug log and records `scratchpad_layout` in `facts.txt`.

Always run the grader with `bun`, not `node`: it imports the plugin's own `hooks/lib/handoff.ts` to get the exact
handoff and pointer message texts.

## Spend guard

Every run that launched `claude` ends by reading the dollar total from `/cost` and appending `<date> <test-run> <amount>` to
**`$HOME/.local/state/auto-compact-live/spend.txt`**. That folder survives a reboot (the old file under `/private/tmp` did not);
the first run after the move carries the old `/private/tmp/ac-live-spend.txt` into it and sets the old file aside as
`ac-live-spend.txt.carried-over-<time>`. The file's location is fixed: nothing in the environment moves it.

Before any run starts, the total in that file is added up. At **$8.50 or more the run refuses to start**: L1-L4 and L6 share a
$10 cap, and at $8.50 the tester stops and asks the owner. The stop line is **not raisable**: `SPEND_CAP_STOP=<n>` can lower it,
and a larger value (or anything that is not a number) is clamped to 8.50 with a message. If the spend folder cannot be written,
the run refuses to start rather than run uncounted.

What gets recorded:
- a normal run: its `/cost` total (the driver first waits for the pane to go quiet, and looks twice, so a busy pane does not
  hide the number);
- a run that aborts (`abort_run`, for example a plugin that does not load) and a run that is interrupted (Ctrl-C) or terminated:
  the run's cleanup presses Escape, reads `/cost`, records it as `<test-run>-aborted`, `-interrupted` or `-terminated`, and kills
  that run's own tmux session (and nothing else), so a half-finished run neither keeps spending unseen nor goes uncounted;
- if `/cost` shows no dollar amount, the run is recorded as `?` and counts as $0.25 (`SPEND_UNKNOWN`, which can be raised but
  not lowered below 0.25). That flat figure can understate a long L6 run; it is a stopgap, not a measurement.

L4 is run by hand and is not recorded by these scripts. `bash lib.sh spend` shows the total.

## Unit tests for the grader

```
AC_LIB=<folder with log.ts and handoff.ts> bun test tests/live
```

The fixtures are built with the real formatters from `hooks/lib/log.ts`, so a schema change breaks them, and the toast
texts they use are the plugin's real ones (a test reads every `safeToast` text out of `hooks/register.ts`, found next to
`AC_LIB`, and requires the grader's toast pattern to match it). Inside the plugin repo `AC_LIB` is optional (`../../hooks/lib`
is used). To test against a particular commit:
`bash lib.sh archive-lib <sha> /private/tmp/ac-lib && AC_LIB=/private/tmp/ac-lib/hooks/lib bun test tests/live`
(`archive-lib` copies `hooks/register.ts` as well). The tests start no `claude` and no tmux; the shell tests use a stand-in
`tmux` function and a scratch spend folder, and every folder the tests make is removed when they end.
