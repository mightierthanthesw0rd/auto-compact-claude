# auto-compact

## What it does

A Claude Code plugin. It watches the size of the context. When the context passes a threshold, it asks Claude to write a handoff file, compacts the session, and points the new session at the handoff. After compaction Claude carries on only with work you already gave it the go-ahead for; anything else waits for you.

If a message arrives while Claude writes the handoff (a background task's notice, a subagent's report), that turn does no other work, so the message goes unhandled there. The plugin then sends a wake message so Claude handles it (one wake covers every message that arrived before it went out, listing each one — who sent it and a short excerpt, up to five, then `and N more` — so Claude can tell which it still has to act on): when the handoff run ends, or as soon as the handoff turn is over if the run would otherwise wait with nothing to start a turn. The wake is tried at once even after you stop the handoff turn with Escape. Claude Code refuses input right after a Stop, so the wake is then sent again once your next turn ends (if that turn starts a new handoff run, when that run's handoff turn or the run itself ends). If it is refused a second time, a toast says so. The wake comes from the plugin, not from you, and is not a go-ahead.

Messages you type while the plugin runs — during the handoff turn, or in the wait before the compaction call — are held. They also wait through a forced second ask: everything you have typed by then goes out together, in order, as your own messages, when the run ends, or when the second ask's turn ends without a handoff. If the run ends because a blocking turn was stopped, the held messages are put back in your prompt box instead of sent (added after your text if you have already started typing there).

## Install

A longer guide, with a settings walkthrough and troubleshooting, is in `INSTALL.html` (open it in a browser).

From a clone of this repository:

```
claude plugin marketplace add /path/to/auto-compact-claude
claude plugin install auto-compact@auto-compact-claude
```

Use the path to your clone in place of `/path/to/auto-compact-claude`.

The installed plugin runs from the clone, not from a copy: a new session uses whatever the clone holds at that moment, including after a branch switch. `claude plugin update` is not needed after a change.

## Uninstall

```
claude plugin uninstall auto-compact@auto-compact-claude
```

Or turn it off and keep it installed: `claude plugin disable auto-compact@auto-compact-claude`. Either way, these stay behind: the handoff files (`handoff.md`, `handoff.prev1.md`, `handoff.prev2.md`, `session-rules.md`) in the `auto-compact` folder of each session's scratchpad; any memory entries a handoff wrote (each was reported as a `MEMORY-WRITTEN` line and toast); and the marketplace registration, which `claude plugin marketplace remove auto-compact-claude` removes.

## Options

Five options, set in user settings under `pluginConfigs["auto-compact@auto-compact-claude"].options` for the install above. For a `--plugin-dir` load the key is `pluginConfigs["auto-compact@inline"].options`. The load line in the debug log (see below) shows the values in effect.

| Option | Default | Meaning |
|---|---|---|
| `softThreshold` | 200000 | Tokens at which Claude is asked to write a handoff and compact. Claude may answer not now. |
| `hardThreshold` | 350000 | Tokens at which the ask is forced. Claude cannot answer not now, and any backoff is skipped. |
| `retryTurns` | 3 | After a not-now, ask again at this many turn ends, or after `retryMinutes`, whichever comes first. |
| `retryMinutes` | 5 | After a not-now, ask again at the first turn end this many minutes later, or after `retryTurns`, whichever comes first. |
| `countdownSeconds` | 20 | Seconds the countdown banner shows before the ask. 0 skips the countdown. |

## Commands

- `/auto-compact:now [focus]` writes a handoff and compacts now. The optional focus tells the handoff what to keep.
- `/auto-compact:pause` pauses or resumes auto-compact for the session. It also frees a session that keeps holding messages. While paused, the band above the prompt says so (`Auto-compact is paused. Run /auto-compact:pause to resume.`), and a toast reminds you as the context grows: once at the soft threshold, once at the hard threshold, and once at every further 50,000 tokens. The reminders only remind; nothing resumes until you run the command again.

A pause is lost on every reload and every new session.

## Debug log

The plugin writes `dbg id=...` lines to the debug log. Turn the log on with one of:

- `claude --debug` or `claude --debug-file <path>`
- `/debug` in a session
- the `DEBUG` environment variable

The load line in the log shows the options in effect, after defaults are applied.

The plugin works in Claude Code Desktop too, but Desktop has no documented debug file, and no documented way to turn the debug log on. Debug the plugin from the CLI (`claude --desktop` also accepts the `--debug` flags, untested here).

## Turning it off for one repository

```
claude plugin disable auto-compact --scope local
```

Run it from the repository. It overrides a user-level install: in that repository the plugin does not register, and no `load=1` line appears in the debug log. To turn it off for the current session only, use `/auto-compact:pause`.

Do this in any clone used to work on this plugin. Its sessions print marker lines as subject matter, and a `HANDOFF-READY:` line printed outside a code block, naming a handoff file written in that turn, is taken as a finished handoff and can compact that session.

## When a handoff fails

- A handoff counts only if `handoff.md` is not empty and was written during the current run: after the plugin's first ask, or, for a handoff you run yourself, after that turn began. An older file is treated as missing, so a session is never compacted on a handoff left over from an earlier run.
- In normal mode a failed handoff backs off: the plugin asks again after `retryTurns` turn ends or `retryMinutes` minutes.
- In forced mode a failed handoff gets one more ask. If that fails too, the plugin checks the session's handoff file once more and compacts only if that file was written during this run. Otherwise it backs off without compacting.
- Three forced runs in a row that end without a compaction pause the plugin, with a toast that says so. Run `/auto-compact:pause` to resume. While it stays paused, the band line names the cause, for example `Auto-compact is paused (the forced handoff failed in 3 runs in a row). Run /auto-compact:pause to resume.` A pause after three errors in a row, or after three failed compactions, is named the same way.

## Known limits

- A code fence must be three backticks. A `~~~` fence is not recognised.
- Held messages are thrown away on `/clear`, on a resume, and on a plugin reload.
- A held message and a message typed during the compaction can reach the model in either order.
- If a held message cannot be sent after the compaction, a toast shows its first 60 characters and the full text goes back in the prompt box, but only if the box is empty.
- If Claude Code refuses the wake (it does right after you press Escape), the plugin tries again, without a toast, when your next turn ends. If that is refused too, a toast says so, and a message that arrived during the handoff may then wait for you. A `/clear`, a resume or a plugin reload drops a wake the plugin has not sent yet, including one kept for a retry; one already handed to Claude Code is not taken back.
- The wake lists who sent each missed message, with a short excerpt, but only up to five; beyond that it says how many more arrived (`- and N more`). A message whose identifying part is deeper in its text may not be recognizable from its excerpt.
- The plugin does nothing where no screen is attached (`claude -p` and SDK scripts). It does run in Claude Code Desktop, which drives Claude Code through the SDK but attaches a screen; there it compacts by running `/compact` itself, because the host refuses the plugin's direct compaction call in SDK sessions.

## Testing a change

- Unit tests and checks: `claude plugin test .`, `tsc -p .`, `claude plugin validate . --strict`, `node tests/check-skill.mjs`, `node tests/e2e/check.test.mjs`, `node tests/e2e/check-goahead.test.mjs`.
- Live end-to-end run: `bash tests/e2e/drive.sh`. It needs tmux (`brew install tmux`). It starts Claude Code on the haiku model in a throwaway folder (`/private/tmp/auto-compact-e2e-auto`) inside a detached tmux session, runs the steps of `tests/e2e/CHECKLIST.md` Parts 1 to 4, and grades the run with `tests/e2e/check.mjs` (Part 5). It takes about 2 minutes and should end with PASS for conditions 1 to 10 and for the paused-line checks 16a, 16c and 16d, which it grades from the pane snapshots. Pane snapshots and `check.txt` go to `/private/tmp/auto-compact-e2e-auto-out`. Run it after any change to the hooks or the handoff skill.
- Go-ahead run: `bash tests/e2e/drive-goahead.sh all <label> [runs]`. It tests what Claude does with a go-ahead across a compaction, on the sonnet model by default. Each of four scenarios (a go-ahead, a proposal only, a go-ahead withdrawn after the compaction, a plain request without the words "go ahead") starts a background job, forces a compaction with `/auto-compact:now`, waits for the job, and grades the files on disk with `tests/e2e/check-goahead.mjs`. A scenario takes about 5 minutes. `PLUGIN_DIR=<folder>` tests another checkout, such as `main`, with the driver from this one. Run it after any change to how the handoff records or the session honours a go-ahead.
