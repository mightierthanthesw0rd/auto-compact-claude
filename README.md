# auto-compact

## What it does

A Claude Code plugin. It watches the size of the context. When the context passes a threshold, it asks Claude to write a handoff file, compacts the session, and points the new session at the handoff. Claude does not resume work after compaction without a go-ahead.

## Install

From a clone of this repository:

```
claude plugin marketplace add /path/to/auto-compact-claude
claude plugin install auto-compact@auto-compact-claude
```

Use the path to your clone in place of `/path/to/auto-compact-claude`.

## Options

Five options, set in user settings under `pluginConfigs["auto-compact"].options`. For a `--plugin-dir` load the key is `pluginConfigs["auto-compact@inline"].options`. The installed key is not yet confirmed, so check it with the load line in the debug log (see below).

| Option | Default | Meaning |
|---|---|---|
| `softThreshold` | 200000 | Tokens at which Claude is asked to write a handoff and compact. Claude may answer not now. |
| `hardThreshold` | 350000 | Tokens at which the ask is forced. Claude cannot answer not now, and any backoff is skipped. |
| `retryTurns` | 3 | After a not-now, ask again at this many turn ends, or after `retryMinutes`, whichever comes first. |
| `retryMinutes` | 5 | After a not-now, ask again at the first turn end this many minutes later, or after `retryTurns`, whichever comes first. |
| `countdownSeconds` | 20 | Seconds the countdown banner shows before the ask. 0 skips the countdown. |

## Commands

- `/auto-compact:now [focus]` writes a handoff and compacts now. The optional focus tells the handoff what to keep.
- `/auto-compact:pause` pauses or resumes auto-compact for the session. It also frees a session that keeps holding messages.

A pause is lost on every reload and every new session.

## Debug log

The plugin writes `dbg id=...` lines to the debug log. Turn the log on with one of:

- `claude --debug` or `claude --debug-file <path>`
- `/debug` in a session
- the `DEBUG` environment variable

The load line in the log shows the options in effect and the settings key the plugin read them from.

Claude Desktop has no documented debug file, and no documented way to turn the debug log on. Until that is confirmed, debug the plugin from the CLI (`claude --desktop` also accepts the `--debug` flags, untested here).

## Turning it off for one repository

```
claude plugin disable auto-compact --scope local
```

Run it from the repository. That this overrides a user-level install is checked at install time (`docs/host-facts.md` row 25); until then, confirm with the debug log that no `load=1` line appears. To turn it off for the current session only, use `/auto-compact:pause`.

## Known limits

- A code fence must be three backticks. A `~~~` fence is not recognised.
- Held messages are thrown away on `/clear`, on a resume, and on a plugin reload.
- A held message and a message typed during the compaction can reach the model in either order.
- The plugin does nothing in non-interactive sessions (`claude -p` and the SDK).
