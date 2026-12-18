#!/bin/bash
# L1: the plugin's own trigger, end to end, and what a typed /compact does to it (Haiku).
# Drives a real Claude Code session in a detached tmux session, loads the plugin with --plugin-dir,
# then grades the host debug log, the transcript and handoff.md with check.mjs (run with bun).
#
# Usage: bash L1.sh <a|b|c|all>
#   a  main run: soft threshold hit at the first turn end -> countdown -> safe check -> own compaction.
#      A typed prompt is sent the moment the handoff fork starts; a background subagent report is due
#      while the hook may still be running (permission mode auto, so the report arrives as <agent-message>).
#      The model invents its own codeword in the final reply (the user never types it), so only the unseen-messages
#      path can carry it into the handoff. Ends by asking for that codeword after the compaction.
#   b  a typed /compact during a 40 s countdown: Path 1 must reset and never run a check.
#   c  a typed /compact during a backoff (forced NOT-NOW verdict): the backoff must reset.
# Env: PLUGIN_DIR (the plugin copy under test; default: the repo two folders above this one),
#      MODEL (default haiku), SUB_SLEEP (seconds the subagent sleeps in L1a, default 40),
#      SPEND_CAP_STOP (default 8.50), BUN. One run takes 2-4 minutes; L1b waits 45 s at the end.
# Results land in /private/tmp/ac-live-L1-<run>/ (steps.txt, facts.txt, debug.log, ac.txt, check.txt, panes).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/lib.sh"
SUB_SLEEP=${SUB_SLEEP:-40}

usage() { sed -n '2,17p' "$0"; exit 2; }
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
  SOFT=1000 COUNTDOWN=3 RETRY_TURNS=5 RETRY_MINUTES=30 LOOP_GUARD=900000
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
  # one more turn so a later trigger.state line, if any, shows the backoff is gone
  ask t2 "Reply with exactly: two" 90
  sleep 8
  finish
)

rc=0
for which in $(if [ "$1" = all ]; then echo a b c; else echo "$@"; fi); do
  case $which in
    a) l1a || rc=1;;
    b) l1b || rc=1;;
    c) l1c || rc=1;;
    *) usage;;
  esac
done
exit $rc
