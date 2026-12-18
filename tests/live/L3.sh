#!/bin/bash
# L3: what happens when the handoff cannot be written: nothing to fork, a bad reply, our timeout, Escape (Haiku).
# Drives a real Claude Code session in a detached tmux session, loads the plugin with --plugin-dir,
# then grades the host debug log, the transcript and the pane snapshots with check.mjs (run with bun).
# The plugin's own trigger is off in every L3 run (soft 900000, hard 950000); every compaction here is typed /compact.
#
# Usage: bash L3.sh <a|b|c|c2|d|e|all>
#   a   nothing to fork after /clear: one message, /clear, /compact (records what the host does; may never reach the hook)
#   b   nothing to fork after a resume: one message, exit, `claude --resume <id>`, /compact as the first input
#   c   AUTO_COMPACT_TEST_FORCE_REPLY=not-handoff: the fork's reply is replaced by text that is not a handoff
#   c2  the same with FORCE_REPLY=empty
#   d   AUTO_COMPACT_TEST_HANDOFF_TIMEOUT_MS=1500 (override with L3D_TIMEOUT_MS): our own handoff timeout
#   e   Escape pressed during the handoff fork: no compaction, no fallback, and the session still answers
# Env: PLUGIN_DIR (the plugin copy under test; default: the repo two folders above this one),
#      MODEL (default haiku), L3D_TIMEOUT_MS, SPEND_CAP_STOP (can only lower the 8.50 stop line), BUN. One run takes 1-3 minutes.
#      Exit code: 0 = every run PASSed, 1 = a run FAILed (or the driver itself failed), 2 = INCONCLUSIVE (no FAIL, but a run did not
#      exercise its target: rerun it; a run only counts as a pass at exit 0), 64 = bad usage, 130/143 = interrupted (cleaned up).
# Results land in /private/tmp/ac-live-L3-<run>/ (steps.txt, facts.txt, debug.log, ac.txt, check.txt, panes, tick-*.txt).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/lib.sh"
L3D_TIMEOUT_MS=${L3D_TIMEOUT_MS:-1500}

usage() { sed -n '2,18p' "$0"; exit 64; }
[ $# -ge 1 ] || usage
command -v tmux >/dev/null || { echo "tmux not found (brew install tmux)"; exit 1; }

# After a typed /compact: wait for the hook's lines if it is reached, else keep the pane for the report.
after_compact() { # after_compact [entry wait s]
  if until_log 'event=compact\.entry' 1 "${1:-60}"; then
    # The host may refuse the compaction ("Not enough messages to compact." after /clear, L3a); then the plugin logs no
    # compact.return, so stop on that message too instead of waiting out the 300 s.
    until_log_or_pane 'event=compact\.return' 'Not enough messages to compact\.' 300
  else
    snap no-hook-entry
  fi
  wait_idle 150; snap after-compact
}

l3a() (
  SOFT=900000 HARD=950000
  setup L3 a || exit 1
  start || exit 1
  ask t1 "Reply with exactly: pre-clear-ok" 90
  slash "/clear"; sleep 3; wait_idle 30; snap after-clear
  mark typed_compact; slash "/compact"
  after_compact 45
  finish
)

l3b() (
  SOFT=900000 HARD=950000
  setup L3 b || exit 1
  start || exit 1
  ask t1 "Reply with exactly: before-resume-ok" 90
  sid=$(basename "$(current_transcript)" .jsonl)
  [ -n "$sid" ] || { abort_run "no transcript for the first process"; exit 1; }
  fact first_session_id "$sid"
  record_spend phase1
  slash "/exit"
  for i in $(seq 1 20); do $T has-session -t $SES 2>/dev/null || break; sleep 1; done
  $T kill-server 2>/dev/null
  mv "$LOG" "$D/debug-phase1.log"
  mark resume
  RESUME=$sid start || exit 1
  sleep 1
  mark typed_compact; slash "/compact"   # first input of the resumed process
  after_compact 45
  finish
)

l3c() (
  SOFT=900000 HARD=950000
  setup L3 c AUTO_COMPACT_TEST_FORCE_REPLY=not-handoff || exit 1
  start || exit 1
  ask t1 "Reply with exactly: one" 90
  mark typed_compact; slash "/compact"
  after_compact 60
  finish
)

l3c2() (
  SOFT=900000 HARD=950000
  setup L3 c2 AUTO_COMPACT_TEST_FORCE_REPLY=empty || exit 1
  start || exit 1
  ask t1 "Reply with exactly: one" 90
  mark typed_compact; slash "/compact"
  after_compact 60
  finish
)

l3d() (
  SOFT=900000 HARD=950000
  setup L3 d AUTO_COMPACT_TEST_HANDOFF_TIMEOUT_MS=$L3D_TIMEOUT_MS || exit 1
  start || exit 1
  ask t1 "Reply with exactly: one" 90
  mark typed_compact; slash "/compact"
  after_compact 60
  finish
)

l3e() (
  SOFT=900000 HARD=950000
  setup L3 e || exit 1
  start || exit 1
  ask t1 "Reply with exactly: one" 90
  mark typed_compact; slash "/compact"
  if until_log 'event=compact\.entry .*path=fork' 1 60; then
    esc   # 0.2 s polling, then Escape at once: the fork (a few seconds on Haiku) has to still be running
    until_log 'event=compact\.return' 1 60
  else
    snap no-entry
  fi
  sleep 3; wait_idle 60; snap after-escape
  # After Escape the host puts "/compact " back into the input box; a typed message would be appended to it and run as a
  # second compaction (round 1). Empty the box, and check from a pane capture that it is empty, before typing.
  if clear_input; then
    snap input-cleared
    mark session_check; ask t2 "Reply with exactly: STILL-WORKS-3E" 90
  else
    snap input-not-cleared; fact t2_skipped "the input box would not clear after Escape; nothing was typed"
  fi
  finish
)

rc=0
for which in $(if [ "$1" = all ]; then echo a b c c2 d e; else echo "$@"; fi); do
  case $which in
    a) l3a; r=$?;;
    b) l3b; r=$?;;
    c) l3c; r=$?;;
    c2) l3c2; r=$?;;
    d) l3d; r=$?;;
    e) l3e; r=$?;;
    *) usage;;
  esac
  rc=$(merge_rc "$rc" "$r")
  [ "$r" -ge 130 ] && break   # interrupted: do not start the next sub-run
done
exit $rc
