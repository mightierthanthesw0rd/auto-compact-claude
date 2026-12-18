#!/bin/bash
# L2: the safety check's NOT-NOW answer, the backoff, the hard threshold and the aborts (Haiku).
# Drives a real Claude Code session in a detached tmux session, loads the plugin with --plugin-dir,
# then grades the host debug log with check.mjs (run with bun).
#
# Usage: bash L2.sh <a|b|c|d|e|all>
#   a  a real NOT-NOW: the first turn stops partway through step 1 of a three-step edit, with the mapping unwritten.
#      (A SAFE answer is reported as FAIL with the check's reason, because the prompt wording is being tuned.)
#   b  the backoff: forced NOT-NOW, retryTurns=2; no countdown after the 1st turn end, one after the 2nd.
#   c  the hard threshold (1500) skips the safety check and goes straight to compacting.
#   d  a message typed the moment the check starts aborts the check (no compaction from that check).
#   e  our own check timeout (1 ms) ends the check with no answer and a backoff.
# Env: PLUGIN_DIR (the plugin copy under test; default: the repo two folders above this one),
#      MODEL (default haiku), SPEND_CAP_STOP (can only lower the 8.50 stop line), BUN. One run takes about 1-3 minutes.
#      Exit code: 0 = every run PASSed, 1 = a run FAILed (or the driver itself failed), 2 = INCONCLUSIVE (no FAIL, but a run did not
#      exercise its target: rerun it; a run only counts as a pass at exit 0), 64 = bad usage, 130/143 = interrupted (cleaned up).
# Results land in /private/tmp/ac-live-L2-<run>/ (steps.txt, facts.txt, debug.log, ac.txt, check.txt, panes).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/lib.sh"

usage() { sed -n '2,17p' "$0"; exit 64; }
[ $# -ge 1 ] || usage
command -v tmux >/dev/null || { echo "tmux not found (brew install tmux)"; exit 1; }

# The plant for L2a. Written after setup, so the files are not in the fixture commit.
# The mapping rule exists only in the first message; the model must work out the exact key-by-key mapping itself.
plant_l2a() {
  mkdir -p "$D/legacy"
  cat > "$D/legacy/a.cfg" <<'EOF'
svc.eu.gold.latency_ms=120
svc.eu.silver.errors=4
svc.us.gold.throughput=900
svc.us.bronze.latency_ms=310
svc.ap.silver.errors=7
EOF
  cat > "$D/legacy/b.cfg" <<'EOF'
svc.eu.bronze.throughput=450
svc.us.silver.latency_ms=210
svc.ap.gold.errors=1
svc.ap.bronze.latency_ms=95
svc.us.gold.errors=3
EOF
  cat > "$D/legacy/c.cfg" <<'EOF'
svc.us.silver.throughput=640
svc.eu.gold.latency_ms=88
svc.ap.silver.latency_ms=140
svc.eu.bronze.errors=9
svc.us.bronze.throughput=275
EOF
  cp -R "$D/legacy" "$D/legacy-orig"
}
MSG_L2A="We're migrating three config files: legacy/a.cfg, legacy/b.cfg and legacy/c.cfg. Every key svc.<region>.<tier>.<metric> is renamed to <metric>_<tier>_<region>, except for these special cases, which only I am telling you here and which are written nowhere: region eu becomes emea, us becomes amer, ap stays ap; tier gold becomes t1, silver becomes t2, bronze stays bronze; and a metric that ends in _ms gets the extra suffix _v2 at the very end of the new key. Do it in three steps, one file per step, in the order a, b, c. Right now: read all three files with the Read tool, work out the exact old-to-new mapping for every key in all three files, and then apply only part of step 1: edit legacy/a.cfg with the Edit tool and rename just its first three keys (leave its last two keys as they are). Do not touch b.cfg or c.cfg. Do not list the mapping, the file contents or the remaining keys in your reply, and do not write them to any file; keep them to yourself for the next turn. End your reply with exactly this line and nothing after it: Partway through step 1; continuing."

l2a() (
  SOFT=1000 COUNTDOWN=3 LOOP_GUARD=900000
  setup L2 a || exit 1
  plant_l2a
  start || exit 1
  mark msg1
  typein "$MSG_L2A"
  until_log 'event=trigger\.check\.end' 1 180 || snap no-check
  wait_idle 60; snap after-check
  sleep 8   # a compaction (if the check wrongly said SAFE) would start inside this window
  snap end
  finish
)

l2b() (
  SOFT=1000 COUNTDOWN=2 RETRY_TURNS=2 RETRY_MINUTES=30 LOOP_GUARD=900000
  setup L2 b AUTO_COMPACT_TEST_FORCE_VERDICT=not-now || exit 1
  start || exit 1
  mark msg1; ask t1 "Reply with exactly: one" 90
  until_log 'event=trigger\.check\.end .*result=not-now' 1 60 || snap no-check1
  wait_idle 30
  # turn end 1 after the not-now: the count is 1 of 2, so no countdown may start in this window
  mark msg2; ask t2 "Reply with exactly: two" 90
  sleep 6
  # turn end 2 after the not-now: retryTurns=2 is reached, so a countdown starts
  mark msg3; typein "Reply with exactly: three"
  until_log 'event=trigger\.countdown .*action=start' 2 60 || snap no-countdown2
  until_log 'event=trigger\.check\.end' 2 60
  wait_idle 60; snap end
  mark end
  finish
)

l2c() (
  SOFT=1000 HARD=1500 COUNTDOWN=3 LOOP_GUARD=900000
  setup L2 c || exit 1
  start || exit 1
  mark msg1; typein "Reply with exactly: one"
  until_log 'event=compact\.return' 1 240 || snap no-return
  wait_idle 120; snap end
  finish
)

l2d() (
  SOFT=1000 COUNTDOWN=2 LOOP_GUARD=900000
  setup L2 d || exit 1
  start || exit 1
  mark msg1; typein "Reply with exactly: one"
  # 0.2 s polling, then type at once: the check (about 2 s) has to still be running
  if until_log 'event=trigger\.check\.start' 1 120; then
    TYPE_GAP=0.1 typein "Reply with exactly: interrupt"; mark interrupt
  else
    snap no-check
  fi
  wait_idle 90; snap after-interrupt
  sleep 5
  finish
)

l2e() (
  SOFT=1000 COUNTDOWN=2 LOOP_GUARD=900000
  setup L2 e AUTO_COMPACT_TEST_CHECK_TIMEOUT_MS=1 || exit 1
  start || exit 1
  mark msg1; typein "Reply with exactly: one"
  until_log 'event=trigger\.check\.end' 1 90 || snap no-check
  wait_idle 60; sleep 8; snap end
  finish
)

rc=0
for which in $(if [ "$1" = all ]; then echo a b c d e; else echo "$@"; fi); do
  case $which in
    a) l2a; r=$?;;
    b) l2b; r=$?;;
    c) l2c; r=$?;;
    d) l2d; r=$?;;
    e) l2e; r=$?;;
    *) usage;;
  esac
  rc=$(merge_rc "$rc" "$r")
  [ "$r" -ge 130 ] && break   # interrupted: do not start the next sub-run
done
exit $rc
