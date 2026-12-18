# Live-test drivers for auto-compact v1.0.0 (L1, L2, L3, L6)

These scripts start a real Claude Code session in a hidden terminal (tmux), load the plugin with
`--plugin-dir`, type a scripted conversation into it, and then grade what the host wrote down: the debug log, the
session transcript and `handoff.md`. They cost real money (Haiku, a few cents per run), so read "Spend guard" first.

They are meant to live at `<plugin repo>/tests/live/`. Everything is written relative to the script's own folder.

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
bash L1.sh c          # typed /compact during a backoff
bash L2.sh a|b|c|d|e  # NOT-NOW, backoff, hard threshold, abort by a typed message, our own timeout
bash L3.sh a|b|c|c2|d|e   # nothing-to-fork (/clear, resume), bad reply, empty reply, our timeout, Escape
bash L6.sh            # the engine's mid-turn auto-compaction with a slow hook (5-15 min)
```

`all` runs every sub-run of one driver in turn. Run each script with no arguments to see its usage block.
`MODEL` (default `haiku`) and `PLUGIN_DIR` are the main knobs; each driver lists the rest in its header.
Suggested order: `L1.sh a` first. If it cannot load the plugin or reach the hook, nothing else will work.

Each run uses `/private/tmp/ac-live-<test>-<run>/` (wiped at the start) and its own tmux socket, so a stuck run
never touches another. To look at a live run: `tmux -L ac-live-L1-a attach` (detach with ctrl-b d).

## 3. Read the results

At the end of every run, `finish` prints the grader's verdict and saves it as `check.txt` in the run folder:

```
PASS L1a.entry exactly one compact.entry, path=fork ... (log:10 ...)
FAIL L1a.return compact.return kind=handoff: log:15 compact.return[c1] kind=fallback ...
INFO common.usage $.session.usage() inside the hook: status=unavailable ...
RESULT FAIL L1a: 17 pass, 1 fail, 5 info
```

- **PASS / FAIL** are assertions. A FAIL cites its evidence: `log:<n>` is a line of `debug.log`, `row:<n>` a line of
  the transcript.
- **INFO** is something to look at, not a verdict: every `compact.precompute` and what followed it, every
  `compact.usage status=`, every forced override (`FORCED RUN: ...`), where the subagent report landed, "too fast to
  interrupt, rerun", and things the host decided that the design did not predict.
- The grader exits 1 if there is any FAIL. Re-grade without rerunning the session: `bun check.mjs L1a /private/tmp/ac-live-L1-a`.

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
  L3a expects that message, no boundary, no pointer, and no `compact.return` line.
- After Escape on a running `/compact`, the host puts `/compact ` back in the input box; `clear_input` in `lib.sh` empties
  it before the next message is typed.
- The host stops a turn with "Autocompact is thrashing" if the context refills within 3 turns of the last compact, 3
  times in a row. L6 is sized so compactions are 4 or more model requests apart (the header of `L6.sh` has the arithmetic;
  `L6a.spacing` shows the real gaps).
- This host version puts the session scratchpad at `/private/tmp/claude-<uid>/s/<digits>/scratchpad`; `finish` finds it
  from the debug log and records `scratchpad_layout` in `facts.txt`.

Always run the grader with `bun`, not `node`: it imports the plugin's own `hooks/lib/handoff.ts` to get the exact
handoff and pointer message texts.

## Spend guard

`finish` reads the dollar total from `/cost` and appends `<date> <test-run> <amount>` to `/private/tmp/ac-live-spend.txt`.
Before any run starts, the total in that file is added up. At **$8.50 or more the run refuses to start**: L1-L4 and
L6 share a $10 cap, and at $8.50 the tester stops and asks the owner. `SPEND_CAP_STOP=<n>` can lower the line;
nothing here raises it. If `/cost` shows no dollar amount, the run is recorded as `?` and counts as $0.25 until
someone fixes the line (`SPEND_UNKNOWN`). `bash lib.sh spend` shows the total.

## Unit tests for the grader

```
AC_LIB=<folder with log.ts and handoff.ts> bun test tests/live
```

The fixtures are built with the real formatters from `hooks/lib/log.ts`, so a schema change breaks them. Inside the
plugin repo `AC_LIB` is optional (`../../hooks/lib` is used). To test against a particular commit:
`bash lib.sh archive-lib <sha> /private/tmp/ac-lib && AC_LIB=/private/tmp/ac-lib/hooks/lib bun test tests/live`.
The tests start no `claude` and no tmux.
