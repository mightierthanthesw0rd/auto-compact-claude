# Roadmap

> **Status (v1.0.0).** Entry 1 is superseded by the v1.0.0 redesign and kept as history. The redesign removed the COMPACTING run, the held messages and the wakes this entry's problem was about: a refused compaction command is retried at the next main-agent turn end without a countdown, and three consecutive trigger failures self-pause with a toast. Claude Code's own mid-turn auto-compaction also goes through the plugin's hook and writes a handoff.

Work the plugin may take on later. Each entry says what the problem is, what is known about it, what was decided for now, and what would start the work. Nothing here is a promise. An entry leaves this file when it is built (then it is recorded in `docs/deviations.md`) or dropped.

## 1. A compaction refused while nothing is running waits for the user

**The problem.** When the plugin asks the host to compact and the host refuses, the plugin tries again at the next main-agent turn end that is an answer (`onCompactResult`, and step 3a of `onTurnEnd`). That works when a turn is coming. When the session is idle, no turn comes: the run stays COMPACTING until the user types. A wake for a delivered message is held while the run is COMPACTING (deviations entry 22, known limits), so that waits too.

**What was seen.** In a live run on 2026-12-09 (a forced run after a person's Stop), the plugin set its compact timer, the call was rejected with "the session was stopped and nobody has sent input since", the run stayed COMPACTING, and the compaction went through only after the next prompt arrived. The host types say input queued after a Stop "is refused until it returns or the person sends input" (`index.d.ts`, the `session.stop` event).

**How the host refuses a compaction.** Found by probes on 2026-12-09:

| Case | What happens | Does a later try help? |
|---|---|---|
| `$.session.compact` while a turn runs | rejected | yes: the plugin retries at that turn's end, and it works |
| another compaction already running | rejected | yes: it is over shortly |
| "Not enough messages to compact." | rejected | no: it stays true until the conversation grows |
| a PreCompact hook vetoes it | vetoed | the run goes to BACKOFF, as designed |
| `$.command.run` (`/compact`) after a person's Stop | refused | not until the person sends input |
| `$.command.run` with too few messages | the plugin throws "did not compact" | no |
| headless (`-p`) sessions | compaction is not available | no |

**Decided for now.** No timed retry. Of the cases above, only the first two would succeed on a timer, and both already resolve at the next turn end. The case that leaves the session stuck, a refusal after a Stop, cannot succeed on any timer: the host refuses until the person types, and when the person types, the existing retry runs. A timer would add retries that fail and log noise without unsticking anything that is stuck today.

**Update, 2026-12-16.** The sub-case where a turn *is* running when the compaction is refused, and that turn then ends without an answer (`aborted`, `refusal` or `error`), is now handled: the run settles to BACKOFF with a toast instead of staying COMPACTING (`docs/deviations.md`, entry 24). The case this entry is about — a refusal while nothing is running — remains open here: the retry still waits for the next main-agent turn end that is an answer.

**What would start the work.** Any of:
- the host adds a way to tell why a compaction was refused (a reason code rather than a message to match), so the plugin can tell a refusal that will clear soon from one that will not;
- a live run shows a refusal, while no turn is running, that a later try would have fixed;
- users report a session left COMPACTING with no Stop before it.

The first step would be a live test of a refused compaction in Claude Code Desktop, since the known case there (a refused `/compact`) is the one deviations entry 22 names.
