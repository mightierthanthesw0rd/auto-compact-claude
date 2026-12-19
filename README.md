# auto-compact

A plugin for Claude Code, and, since v1.2.0, for OpenCode too (see "OpenCode" below). It watches the size of the context. When the context grows past a threshold, the session is compacted — but instead of Claude Code's generic built-in summary, a fork of the session writes a handoff: a lean snapshot of the task state, the decisions, what is awaiting you and the next steps. The handoff and the session rules replace the conversation context, so Claude can carry on without asking you again. After a compaction Claude carries on only with work you already gave it the go-ahead for; anything else waits for you.

Every compaction of the main conversation writes a handoff, whatever started it: the plugin's own trigger, a typed `/compact [focus]`, and Claude Code's own auto-compaction — including the engine's mid-turn auto-compaction, which can fire partway through a turn.

## OpenCode

auto-compact also runs in [OpenCode](https://opencode.ai) as a server plugin. It does the same job there — watch each session's context size, compact at a soft and a hard threshold, write a handoff instead of OpenCode's own summary — with the same decision logic as the Claude Code plugin (`core/`). The differences are real, though (no countdown banner, a different pause command, thresholds sized for a 262,144-token window), so the OpenCode behaviour is described separately.

- **Details:** `opencode/README.md` (what it does, the options, how the size is measured, known limits).
- **Install steps:** `INSTALL.html` (open it in a browser).
- **OpenCode 2.6 or later is recommended.** 2.5.1 works, but the hard threshold acts one step late there: 2.5.1 accepts the hook that runs before each step but never runs it, so the plugin has to wait for the step-ended event.
- **Required:** set `"compaction": { "auto": false }` in your `opencode.json`. With OpenCode's own automatic compaction on, OpenCode calls the plugin in the middle of a turn and runs a full handoff in the background, even if it later discards the result.

Everything below this section describes the Claude Code plugin.

## What you see

- **No extra visible turn.** At the soft threshold, a quick safety-check fork (about 2 seconds, 30-second timeout) answers `SAFE` or `NOT-NOW: <reason>`; you never see it as a conversation turn. At the hard threshold, the safety check and any `NOT-NOW` backoff are skipped.
- **No held messages.** Claude Code natively queues prompts you type — and subagent reports that arrive — while the compaction runs, and delivers them after it finishes. The plugin holds nothing, restores nothing to your prompt box, and sends no follow-up messages.
- **A notice when the plugin compacts.** After a compaction the plugin's own trigger started, and whose handoff stood, a line shows in the band above the prompt: `auto-compact: compacted at 312k tokens; handoff saved (/auto-compact:thresholds for settings)`. It stays until your next turn starts, until any later compaction of the main conversation begins (a typed `/compact` included), or until `/clear`, `/resume` or a plugin reload. A typed `/compact`, Claude Code's own auto-compaction, and a compaction that fell back to the built-in summary (which has its own toast) show no notice.
- **One message after the compaction.** The new context starts with a single `[auto-compact]` message: the handoff and the session rules inline, plus the paths of the files on disk (`handoff.md`, `session-rules.md`, older snapshots) and of the full transcript. The message says it is from the plugin, not from you, and grants no go-ahead.
- **Memory is never written automatically.** The handoff has a "Proposed memories" section: rules or facts the session thinks should become long-term memory, each with the exact text to save and the reason. Nothing is written; the next session raises them with you, and carries each forward until you answer.

## How a compaction runs

1. At the end of the main agent's turn, the plugin reads the context size.
2. At or above `softThreshold`, a countdown banner shows (`auto-compact: 312k tokens — compacting in 20s (/auto-compact:pause to pause)`). Starting a new turn cancels the countdown; the plugin checks again at the next turn end.
3. When the countdown ends, below the hard threshold, the safety-check fork runs. `SAFE` compacts; `NOT-NOW: <reason>` backs off and checks again after `retryTurns` turn ends or `retryMinutes` minutes, whichever comes first.
4. At or above `hardThreshold`, any backoff is skipped and, once the countdown finishes, the safety check is skipped too — compaction runs straight away.
5. The plugin runs Claude Code's own `/compact`, which enters the plugin's `session.compact` hook. The hook forks the session to write the handoff, then replaces the conversation context with the handoff and the session rules. The built-in summarizer does not run. Mid-turn, the handoff is followed by the unanswered tool call and its tool results, verbatim, so the turn continues cleanly.
6. The handoff is also saved to disk: `<session scratchpad>/auto-compact/handoff.md` and `session-rules.md`, with the previous snapshots rotated to `handoff.prev1.md`, `handoff.prev2.md` and `handoff.prev3.md`.

Subagent compactions pass through untouched. So do headless runs with no screen attached (`claude -p` and SDK scripts): there the compaction runs with the built-in summarizer, because nobody would see the handoff. Claude Code Desktop attaches a screen, so the plugin runs there; its auto-trigger was live-tested in the Desktop app on 2026-12-18.

## Safety nets

- **Escape cancels cleanly.** Pressing Escape while the handoff is being written cancels the compaction cleanly: no built-in summary runs, no failure toast, and nothing counts as a failure (on a typed `/compact`, Claude Code puts `/compact` back in your prompt box). If the plugin started the compaction, it returns to idle and may start a normal countdown again at the next turn end at or above `softThreshold` — run `/auto-compact:pause` to stop that.
- **A failed handoff falls back, it does not stall.** If the handoff fork fails, times out (4 minutes), or returns an unusable reply, the hook falls back to the built-in summary, adds a message pointing at `handoff.md` and the full transcript, and shows a toast.
- **Per-turn loop guard.** If the engine auto-compacts more than once in one turn, the second auto compaction onward falls back to the built-in summary; a typed `/compact` always writes a handoff (`docs/deviations.md` entry 30).
- **Post-compaction loop guard.** After any compaction, the trigger records the context size at the first turn end after it, and waits until the context grows by at least `loopGuardTokens` (default 50,000) past that baseline before triggering again. The hold applies at the hard threshold too, so a session that keeps regrowing compacts only after meaningful new work.
- **Trigger retries.** If the compaction command is refused or triggers no compaction, the trigger retries at the next main-agent turn end at or above `softThreshold`, skipping both the countdown and the safety check. (An Escape cancel above is not a failure and does not set this off.) Three consecutive failures self-pause, with a toast that says so.

## Repository layout

- `core/` — code shared by both plugins: the trigger rules (thresholds, backoff, loop guard, self-pause), the handoff prompt, reply checking and file rotation, and the log format.
- `claude-code/` — the Claude Code plugin: `register.ts` (the plugin itself), `hooks.json` and the slash commands in `commands/`.
- `opencode/` — the OpenCode plugin (`server.ts` is the entry OpenCode loads), with its own `README.md`.
- `tests/` — unit tests for all of the above, and `tests/live/` for live runs against real Claude Code sessions.
- `.claude-plugin/` — the Claude Code plugin and marketplace manifests. `docs/` holds design notes (`deviations.md`, `host-facts.md`, `roadmap.md`).

## Install (Claude Code)

A longer guide, with a settings walkthrough and troubleshooting, is in `INSTALL.html` (open it in a browser).

From a clone of this repository:

```
claude plugin marketplace add /path/to/auto-compact-claude
claude plugin install auto-compact@auto-compact-claude
```

Use the path to your clone in place of `/path/to/auto-compact-claude`.

The installed plugin runs from the clone, not from a copy: a new session uses whatever the clone holds at that moment, including after a branch switch. `claude plugin update` is not needed after a change.

## Uninstall (Claude Code)

```
claude plugin uninstall auto-compact@auto-compact-claude
```

Or turn it off and keep it installed: `claude plugin disable auto-compact@auto-compact-claude`. Either way, these stay behind: the handoff files (`handoff.md`, `handoff.prev1.md`, `handoff.prev2.md`, `handoff.prev3.md`, `session-rules.md`) in the `auto-compact` folder of each session's scratchpad; and the marketplace registration, which `claude plugin marketplace remove auto-compact-claude` removes. v1.0.0 never writes to your memory files; users upgrading from v0.3.0 may still have older entries that v0.3.0's handoff skill wrote.

## Changes in v1.2.0

- New: the OpenCode plugin (`opencode/`). See "OpenCode" above.
- The code now lives in `core/` (shared), `claude-code/` and `opencode/`. The Claude Code plugin behaves as in v1.1.0; its manifest points at `claude-code/hooks.json` and `claude-code/commands`.

## Changes from v0.3.0

- `/auto-compact:now` is gone. Use Claude Code's built-in `/compact [focus]`: with this plugin loaded, every compaction it runs writes a handoff.
- A pause no longer survives `/clear` or `/resume`: both now unpause and reset the trigger.
- The separate handoff skill and the pointer-line mechanism are gone: every compaction writes a handoff automatically, inline in the new context, plus the paths of the files on disk.
- v1.0.0 never writes to memory files. The handoff's "Proposed memories" section lists candidate memories for you to raise with the next session.

## Options

Six options, set in user settings under `pluginConfigs["auto-compact@auto-compact-claude"].options` for the install above. For a `--plugin-dir` load the key is `pluginConfigs["auto-compact@inline"].options`. The load line in the debug log (see below) shows the values in effect.

| Option | Default | Meaning |
|---|---|---|
| `softThreshold` | 200000 | Tokens at which the countdown and the quick safety check start. The check may answer not now. |
| `hardThreshold` | 350000 | Tokens at which the compaction runs without the safety check, skipping any not-now backoff. |
| `retryTurns` | 3 | After a not-now, check again after this many turn ends, or after `retryMinutes`, whichever comes first. |
| `retryMinutes` | 5 | After a not-now, check again at the first turn end this many minutes later, or after `retryTurns`, whichever comes first. |
| `countdownSeconds` | 20 | Seconds to wait after a turn ends before running the safety check (or compacting directly at `hardThreshold`). 0 skips the countdown. |
| `loopGuardTokens` | 50000 | After a compaction, how much the context must grow before the trigger runs again. |

Change them from inside Claude Code: run `/config` and search for "auto-compact". `/auto-compact:thresholds` shows the values in effect. A change to these options, in `/config` or in the settings file, reloads the plugin in every open session, and a reload starts the plugin's state from scratch: it resumes a paused auto-compact and clears the loop guard, any not-now wait, a running countdown, the failure count and the notice.

The plugin does not correct values against each other: a number must be at least 1 (or 0 for `countdownSeconds`), and anything missing or out of range falls back to its default. If `hardThreshold` is at or below `softThreshold`, every auto-compaction goes the hard way: no safety check, no backoff.

## Commands

- `/auto-compact:pause` pauses or resumes the plugin's own trigger, replying `Auto-compact paused` or `Auto-compact resumed`. The pause stops only that trigger: a typed `/compact` and Claude Code's own auto-compaction still compact, and still write handoffs. While paused, the band above the prompt says so (`auto-compact: paused (/auto-compact:pause to resume)`); a pause after repeated compaction failures names the count. `/clear` and `/resume` unpause and reset the trigger. A pause does not survive a new session or a plugin reload.
- `/auto-compact:thresholds` shows the six options in effect (each marked `(default)` when it equals the default), the current context size and how far it is from the soft and hard thresholds, and the trigger's state: idle (and, when idle, whether the loop guard is holding it or a failed compaction is waiting to retry), counting down, checking, compacting, backing off after a safety check that did not say safe, or paused. A threshold the context has passed but the loop guard is holding back reads `passed (held by the loop guard)`. It warns when `hardThreshold` is at or below `softThreshold`, and says how to change the values (`/config`, search "auto-compact"). It takes no arguments and changes nothing. Where a screen is attached it answers without a model turn; with no screen the plugin passes the command through unhandled, so the model receives it and the command file tells it to do nothing.
- `/compact [focus]` is Claude Code's own command; with this plugin loaded, the compaction it runs writes a handoff first. The optional focus tells the handoff what to keep, for example `/compact keep the API migration plan`.

## Sizing it with Claude Code's own auto-compact

The plugin does not touch your Claude Code settings, but you can pair it with the engine's own auto-compaction. Set Claude Code's `autoCompactWindow` (or `CLAUDE_CODE_AUTO_COMPACT_WINDOW`) slightly above `hardThreshold`, so a single runaway turn is caught by the engine's mid-turn auto-compaction — which goes through this plugin's hook and writes a handoff too. Because the engine triggers about 33,000 tokens below its window (estimated from `/context`), a window near `400000` pairs well with the default `350000` `hardThreshold`.

## Debug log

The plugin writes `[auto-compact]` lines to the debug log. Turn the log on with one of:

- `claude --debug` or `claude --debug-file <path>`
- `/debug` in a session
- the `DEBUG` environment variable

Every plugin message reads `[auto-compact] load=<loadId> event=<eventName>`; lines for one compaction also carry `call=<callId>`. Claude Code prepends its own timestamp and `[DEBUG]` prefix before each plugin line in the debug file, so an anchored grep (`^\[auto-compact\]`) will not match; grep for `[auto-compact]` unanchored instead. The load line shows the options in effect, after defaults are applied:

```
[auto-compact] load=3f9a event=load version=1.2.0 root=/path/to/repo surface=terminal soft=200000 hard=350000 retryTurns=3 retryMinutes=5 countdownSeconds=20 loopGuard=50000
```

Two things to know about the log:

- Field keys avoid the substring "token" (`loopGuard`, `ctx`, `out`): Claude Code's debug-log scrubber redacts any `key=value` whose key contains "token", so a key like `tokens=` would be lost to `[REDACTED]`.
- Your prompt text is never logged: the log carries counts, names, durations and short verdicts only.

The plugin works in Claude Code Desktop too (its auto-trigger was live-tested there on 2026-12-18), but Desktop has no documented debug file and no documented way to turn the debug log on. Debug the plugin from the CLI (`claude --desktop` also accepts the `--debug` flags, untested here).

## Turning it off for one repository

```
claude plugin disable auto-compact --scope local
```

Run it from the repository. It overrides a user-level install: in that repository the plugin does not register, and no `event=load` line appears in the debug log. To turn it off for the current session only, use `/auto-compact:pause`.

## Known limits

- The plugin does nothing where no screen is attached (`claude -p` and SDK scripts): compactions there run with the built-in summarizer. It does run in Claude Code Desktop, which attaches a screen. In the Desktop live test of v1.0.0 the only sign of the plugin's compaction was a `/compact` message the person didn't type; since v1.1.0 the plugin also shows a notice above the prompt after a compaction it started (see "What you see"). Desktop draws the band above the prompt, but the notice itself has not yet been seen in a Desktop session.
- The handoff fork has a 4-minute timeout; a handoff that takes longer falls back to the built-in summary, with a pointer message and a toast.
- While paused, a typed `/compact` and the engine's own auto-compaction still compact and write handoffs: the pause stops only the plugin's trigger.
- If saving the handoff files fails, the compaction still happens with the handoff inline; a toast says the files were not saved, and the inline `[auto-compact]` message marks any unsaved file as not updated rather than claiming it is on disk.
- The loop guard means that if the context right after a compaction is already at or above `softThreshold`, a session that keeps regrowing compacts roughly every `loopGuardTokens` tokens (default 50,000), not back to back. With the defaults, normal sessions drop below `softThreshold` after compacting, so the guard does not pace them.
- Handoff files live in the session scratchpad under the system temp folder; a reboot or routine cleanup can clear them. If a handoff matters beyond the session, ask Claude to copy it somewhere permanent.

## Testing a change

- Unit and adapter tests: `bun test` (the unit, Claude Code adapter, OpenCode adapter and live-grader tests), `tsc -p .` (type check of `core/`, `claude-code/`, `opencode/` and the tests; it needs a TypeScript compiler on your PATH, and no `npm install`), and `claude plugin validate .`.
- Live end-to-end runs: `tests/live/README.md` drives real Claude Code sessions in tmux (`L1.sh`, `L2.sh`, `L3.sh`, `L6.sh`, graded by `check.mjs`). They cost real money; read the spend guard there first. Run them after any change to the hooks or the prompts.
