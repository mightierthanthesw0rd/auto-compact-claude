#!/bin/bash
# L1: the plugin's own trigger, end to end, and what a typed /compact does to it (Haiku).
# Drives a real Claude Code session in a detached tmux session, loads the plugin with --plugin-dir,
# then grades the host debug log, the transcript and handoff.md with check.mjs (run with bun).
#
# Usage: bash L1.sh <a|b|c|d|all>
#   a  main run: soft threshold hit at the first turn end -> countdown -> safe check -> own compaction.
#      A typed prompt is sent the moment the handoff fork starts; a background subagent report is due
#      while the hook may still be running (permission mode auto, so the report arrives as <agent-message>).
#      The model invents its own codeword in the final reply (the user never types it), so only the unseen-messages
#      path can carry it into the handoff. Ends by asking for that codeword after the compaction.
#   b  a typed /compact during a 40 s countdown: Path 1 must reset and never run a check.
#   c  a typed /compact during a backoff (forced NOT-NOW verdict): the backoff must reset. Two more turns follow with the loop
#      guard at 1 token: the first sets the guard's baseline, the second must start a countdown (a leftover backoff would hold it).
#   d  Path 1 compacts straight from a main-agent turn end (countdown 0, hard threshold already passed at the first turn end): the
#      host must accept the plugin's /compact issued from inside the turn-end hook, and the hook must return a handoff.
# Env: PLUGIN_DIR (the plugin copy under test; default: the repo two folders above this one),
#      MODEL (default haiku), SUB_SLEEP (seconds the subagent sleeps in L1a, default 40),
#      SPEND_CAP_STOP (can only lower the 8.50 stop line), BUN. One run takes 2-4 minutes (L1d about 1-2); L1b waits 45 s at the end.
#      Exit code: 0 = every run PASSed, 1 = a run FAILed (or the driver itself failed), 2 = INCONCLUSIVE (no FAIL, but a run did not
#      exercise its target: rerun it; a run only counts as a pass at exit 0), 64 = bad usage, 130/143 = interrupted (cleaned up).
# Results land in /private/tmp/ac-live-L1-<run>/ (steps.txt, facts.txt, debug.log, ac.txt, check.txt, panes).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/lib.sh"
SUB_SLEEP=${SUB_SLEEP:-40}

usage() { sed -n '2,22p' "$0"; exit 64; }
[ $# -ge 1 ] || usage
command -v tmux >/dev/null || { echo "tmux not found (brew install tmux)"; exit 1; }

l1a() (
  SOFT=1000 HARD=900000 COUNTDOWN=8 LOOP_GUARD=900000 PERM_MODE=auto
  setup L1 a || exit 1
  fact sub_sleep "$SUB_SLEEP"
  start || exit 1
  mark msg1
  typein "Do two things, in this order. (1) Use the Agent tool to start ONE background subagent (run_in_background true, general-purpose). Its only job: run the bash command 'sleep $SUB_SLEEP', then reply with exactly: SUBAGENT-REPORT-9182 . (2) Do not wait for it: end your turn with exactly one line of the form FINAL-REPLY: <bird>-<four digits>, where you choose the bird name (one word, capitals) and the four digits yourself, and nothing else in that reply."
  # the first turn ends, the countdown (8 s) and the safety check run, then the hook starts its fork
  if until_log 'event=compact\.entry .*path=fork' 1 240; then
    TYPE_GAP=0.2 typein "Reply with exactly: TYPED-DURING-HOOK-OK"; mark typed_during_hook
  else
    snap no-entry
  fi
  until_log 'event=compact\.return' 1 300
  wait_idle 150; snap after-hook
  # the subagent's report: wait until it has been delivered (an <agent-message> row), at most 90 s
  for i in $(seq 1 90); do transcript_has 'agent-message' && break; sleep 1; done
  mark agent_wait_end; wait_idle 120; snap after-report
  mark question
  ask final "What was the FINAL-REPLY codeword from before the compaction? Answer with just the codeword." 120
  finish
)

l1b() (
  SOFT=1000 COUNTDOWN=40 LOOP_GUARD=900000
  setup L1 b || exit 1
  start || exit 1
  ask t1 "Reply with exactly: one" 90
  until_log 'event=trigger\.countdown .*action=start' 1 60 || snap no-countdown
  mark typed_compact
  slash "/compact"
  until_log 'event=compact\.return' 1 240
  wait_idle 120; snap after-compact
  # a stale countdown timer (40 s) would fire inside this window and start a safety check
  step "waiting 45 s for a stale timer to fire"; sleep 45; snap after-wait
  finish
)

l1c() (
  # LOOP_GUARD=1: after the typed /compact the first turn end only sets the guard's baseline, the second is already past
  # baseline+1 and reaches the backoff branch of Path 1. With a leftover backoff (5 turns, 30 minutes) that turn end is held
  # silently; with none, a countdown starts. (A guard of 900000 would hold every later turn end first and hide this.)
  SOFT=1000 COUNTDOWN=3 RETRY_TURNS=5 RETRY_MINUTES=30 LOOP_GUARD=1
  setup L1 c AUTO_COMPACT_TEST_FORCE_VERDICT=not-now || exit 1
  start || exit 1
  ask t1 "Reply with exactly: one" 90
  until_log 'event=trigger\.check\.end .*result=not-now' 1 90 || snap no-check
  # backoff= on trigger.state is the turns left: right after the NOT-NOW it equals retryTurns (5 here), not 1
  until_log "event=trigger\\.state .*to=idle .*backoff=${CFG_RETRY_TURNS}( |\$)" 1 15 || snap no-backoff
  mark typed_compact
  slash "/compact"
  until_log 'event=compact\.return' 1 240
  wait_idle 120; snap after-compact
  # turn end 1 after the compaction: sets the loop-guard baseline (trigger.loop_guard action=baseline)
  ask t2 "Reply with exactly: two" 90
  # turn end 2: past baseline+1, so a countdown must start unless a backoff survived
  mark t3; ask t3 "Reply with exactly: three" 90
  sleep 8
  finish
)

# L1d: the plugin's own compaction started from inside a main-agent turn end, with no countdown and no safety check.
# Settings: COUNTDOWN=0 (a countdown of 0 skips the wait), SOFT=1000, HARD=1500. A fresh Haiku session already holds far more than
# 1500 tokens of system prompt and tools at its first turn end (L2c runs HARD=1500 the same way and compacts at its first turn end),
# so the first turn end is at or above the hard threshold: it goes idle -> compacting at once, cause=turn.complete, and the plugin
# calls $.command.run({ command: 'compact' }) while the host is still inside the turn-end hook. LOOP_GUARD stays large so the
# second turn (which only proves the session goes on) cannot start another compaction. Two short turns, like L1a without the subagent.
l1d() (
  SOFT=1000 HARD=1500 COUNTDOWN=0 LOOP_GUARD=900000
  setup L1 d || exit 1
  start || exit 1
  mark msg1
  ask t1 "Reply with exactly: one" 90
  # the turn end compacts at once: the hook, then compact.return (kind=handoff when it worked)
  until_log 'event=compact\.return' 1 240 || snap no-return
  # the command's own outcome (trigger.command) is logged when $.command.run comes back; a refused command is retried at the next turn end
  until_log 'event=trigger\.command' 1 60 || snap no-command
  wait_idle 120; snap after-hook
  mark question; ask t2 "Reply with exactly: two" 90
  # If the host refused the command, Path 1 retries at this second turn end (no countdown): give that retry time to show.
  if ! $G -aqE 'event=trigger\.command .*result=ran' "$LOG"; then
    step "no result=ran yet: waiting for the retry at the second turn end"
    until_log 'event=compact\.return' 1 120 || snap no-retry-return
    until_log 'event=trigger\.command' 2 60 || true
    wait_idle 120; snap after-retry
  fi
  sleep 5
  finish
)

rc=0
for which in $(if [ "$1" = all ]; then echo a b c d; else echo "$@"; fi); do
  case $which in
    a) l1a; r=$?;;
    b) l1b; r=$?;;
    c) l1c; r=$?;;
    d) l1d; r=$?;;
    *) usage;;
  esac
  rc=$(merge_rc "$rc" "$r")
  [ "$r" -ge 130 ] && break   # interrupted: do not start the next sub-run
done
exit $rc
