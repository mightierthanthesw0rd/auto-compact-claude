# auto-compact for OpenCode

The OpenCode server plugin: it watches the context size of each session and compacts at two thresholds, writing a lean handoff in place of OpenCode's own summary. The decisions (backoff, loop guard, self-pause) and the handoff prompt are the same code the Claude Code plugin uses (`../core/`).

Measured on OpenCode 2.5.1 and 2.6.4 with a local Qwen4 model. Needs OpenCode 2.5 or later; 2.6+ is better (see "Hard threshold").

## Install

Nothing is installed by cloning. Add the **folder** `opencode/` of this repo to the `plugins` list of an `opencode.json`, with options if you want to change the defaults. Use an absolute path; the folder imports `../core/`, so it must stay inside the repo.

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/auto-compact/opencode",
      "options": { "softThreshold": 150000, "hardThreshold": 200000 }
    }
  ],
  // Required: let this plugin decide when to compact, not OpenCode's own trigger.
  "compaction": { "auto": false }
}
```

**`"compaction": { "auto": false }` is required.** With OpenCode's automatic compaction on, OpenCode starts a background summary well before its own limit and calls this plugin's `compaction` hook in the middle of a turn, which runs a full handoff on your model (minutes on a local one), rotates the saved snapshots and rewrites the session rules, even if OpenCode later throws that summary away. The plugin logs a warning (`compaction.auto-seen`) when it sees OpenCode start one, and labels that handoff `auto`.

Put it in the project's `opencode.json` to limit it to one project, or in `~/.config/opencode/opencode.json` for all of them. OpenCode loads `server.ts` from the folder (a folder without `package.json` uses `server.ts`, else `index.ts`). A change to the plugin's files reloads it; a change to the options needs a reload (touch `server.ts`, or restart the service).

## What it does

- **Soft threshold (150,000 tokens).** When a session reaches a natural break (the `experimental.idle` hook) above the soft threshold, a short safety check asks the model whether now is a safe moment. If so, a compaction is queued. A "not now" answer backs off for 3 turn ends or 5 minutes. The check reads only the newest ~24,000 characters of the transcript (about 8,000 tokens, ~2 s to read on the local model), with a 45 s limit. Sending a new prompt while it runs cancels it.
- **Hard threshold (200,000 tokens).** Compacts at once, even in the middle of a turn, without the safety check.
- **Handoff.** In the `compaction` hook (it runs for this plugin's compactions and for the user's own `/compact`; one handoff at a time per session) the whole transcript, including tool calls and results, goes to the model with the handoff prompt. The reply becomes the compaction summary. If the prompt would pass about 235,000 tokens (estimated at 3 characters per token), the largest tool results are trimmed first, keeping their start and end. If still too long, the inputs of tool calls are trimmed the same way, then the oldest messages are dropped, and the prompt is finally clamped so it never goes over the budget. The call has an 8-minute limit (OpenCode sets none). If anything fails, or the reply is not a valid handoff, nothing is set and OpenCode writes its own summary. If the compaction is cancelled (Esc) or fails while the model is still writing, the late reply is thrown away: no snapshot is rotated, no file written, no rules put.
- **Session rules.** The rules part of the reply goes into the session's instructions (`session.instructions.entry.put`, key `auto-compact-session-rules`), so they are in the model's context after every compaction and it never has to read a file outside the project. The summary mentions that block only when the put worked (otherwise the rules are shown inside the summary), and when a later handoff has no rules to carry the block is removed. If `session-rules.md` cannot be read, the reply's new rules are not used and the old file is left alone.
- **Files.** `$XDG_STATE_HOME/auto-compact/opencode/<session id>/` (default `~/.local/state/...`): `handoff.md`, `session-rules.md` and three rotated `handoff.prevN.md` snapshots. `XDG_STATE_HOME` is read when a file is written, so a server started with its own XDG variables keeps its files to itself. `auto-compact.jsonl` in `$XDG_STATE_HOME/auto-compact/opencode/` is the log, one JSON line per event.
- **Scope.** The OpenCode event stream covers the whole service, but the plugin acts only on sessions in its own folder (one lookup per session, paths compared after following symlinks, and the workspace when both sides name one), and not on child (subagent) sessions. A session that is moved to another folder (or into this one) is looked up again; a deleted session's state is dropped.
- **Other compactions.** While any compaction is running (yours, `/compact`, or OpenCode's) the plugin does not start another, and it skips the one hook re-fire that follows. The soft check also waits while the session has background work (a shell or a subagent) running, and Esc cancels a running safety check.
- **Lost events.** A compaction that never reports back counts as a failed attempt after 10 minutes (three in a row pause the plugin for that session, and the notice names `/auto-compact-pause`). If the event stream ends or fails, the plugin logs it and listens again.
- **Pause / resume.** The server command `/auto-compact-pause` toggles auto-compact for the current session (`/auto-compact-pause pause` and `... resume` are explicit; only the first word counts). The state is kept in the plugin's storage. A paused session still gets the handoff when you run `/compact` yourself. The confirmation is a short note added to the session (it shows in the transcript at the next turn; a server plugin has no toast), and the log records the change at once.

## Options

| Option | Default | Meaning |
|---|---|---|
| `softThreshold`, `hardThreshold` | 150000, 200000 | Context sizes in tokens. |
| `retryTurns`, `retryMinutes` | 3, 5 | Wait after a "not now" answer. |
| `loopGuardTokens` | 50000 | After a compaction, no new one until the context has grown this much past its first measurement. |
| `includeReasoning` | false | Count the model's thinking tokens in the size estimate. They are left out by default: they are not sent back in the next prompt. |
| `safetyTailChars`, `safetyTimeoutMs` | 24000, 45000 | How much recent transcript the safety check reads, and how long it may take. |
| `handoffTimeoutMs`, `promptTokenBudget` | 480000, 235000 | Handoff call limit; largest handoff prompt in estimated tokens. |
| `log` | true | Write the JSON-lines log. |

There is no countdown: the Claude Code banner needs a screen part, which this plugin does not have.

## How the size is read

From `ctx.session.context()` inside the hooks, not from the `session.step.ended` event (the idle hook runs about 1 ms before that event is delivered). The size is the last assistant message's usage numbers since the last compaction, plus an estimate of 3 characters per token for the tool results inside that message and anything after it. Right after a compaction there is no measurement, which counts as "unknown, do not trigger".

## Hard threshold: 2.5.1 against 2.6+

- **2.6+**: the `experimental.step` hook runs before every model step, so the compaction starts before the step that would have grown the context further.
- **2.5.1**: that hook is accepted but never runs, so the `session.step.ended` event is the only trigger. It arrives after the next step has started, so the compaction starts one step late (about 8,000 tokens in the probe). Leave room for it when you set the hard threshold. On 2.6+ the log says `step-hook.never-fired` if the hook does not run.

Both paths share one flag, so one crossing makes one compaction.

## Known limits

- A model call made by the plugin cannot be cancelled, only given up on.
- OpenCode bug 70428 (a compaction switching the session to the default model) did not reproduce on 2.6.4. The plugin logs `model.changed-after-compaction` if it happens.
- The V2 plugin API is young and parts used here are marked experimental (`experimental.idle`, `experimental.step`, `instructions`).
