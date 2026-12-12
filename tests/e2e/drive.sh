#!/bin/bash
# Runs CHECKLIST.md Parts 1-5 unattended: starts Claude Code in a detached tmux session in a
# throwaway folder, types each step, then grades the run with check.mjs.
# Usage: bash tests/e2e/drive.sh [dest folder] [out dir]
#   dest: the test folder (default /private/tmp/auto-compact-e2e-auto); its debug.log is replaced.
#   out:  pane snapshots and steps.txt (default <dest>-out).
#   GRADE_ONLY=1 skips the run and grades the files already in <dest>.
# Needs tmux and node on PATH (NODE=<path> to override). Uses the haiku model; a run takes about 2 minutes.
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEST=${1:-/private/tmp/auto-compact-e2e-auto}
OUT=${2:-$DEST-out}
PROJ="$HOME/.claude/projects/$(echo "$DEST" | sed 's#[/.]#-#g')"   # the run's transcripts
NODE=${NODE:-node}
LOG=$DEST/debug.log
T="tmux -L ac-e2e"
S=e2e
mkdir -p "$OUT"
step() { echo "[$(date +%H:%M:%S)] $*" | tee -a "$OUT/steps.txt"; }

PAUSED_LINE='Auto-compact is paused. Run /auto-compact:pause to resume.'
REMINDER='Auto-compact is paused, and the context'

# Steps 16 to 16d (docs/deviations.md entry 23): the band line, as the pane snapshots show it. Appends PASS or FAIL lines to
# check.txt; the reminder toast itself is graded from the debug log by check.mjs (condition 10).
view() {
  local bad=0
  shown() { grep -qF "$PAUSED_LINE" "$OUT/snap-$1.txt" 2>/dev/null; }
  if shown paused; then echo "PASS 16a paused line shown"; else echo "FAIL 16a paused line shown: not in snap-paused.txt"; bad=1; fi
  if shown cleared; then echo "PASS 16c paused line kept after /clear"; else echo "FAIL 16c paused line kept after /clear: not in snap-cleared.txt"; bad=1; fi
  if [ -f "$OUT/snap-resumed.txt" ] && ! shown resumed; then echo "PASS 16d paused line gone after resume"
  else echo "FAIL 16d paused line gone after resume: still in (or no) snap-resumed.txt"; bad=1; fi
  # Toasts are transient: report whether any per-second snapshot caught the reminder, without grading it.
  local tick; tick=$(grep -lF "$REMINDER" "$OUT"/tick-*.txt 2>/dev/null | head -1)
  [ -n "$tick" ] && tick=$(basename "$tick")
  echo "info 16b reminder toast in a tick snapshot: ${tick:-none}"
  return $bad
}

# Part 5: find the three files and run the checker
grade() {
  local handoff transcript rc
  handoff=$(grep -o 'kind=stat path="[^"]*"' "$LOG" 2>/dev/null | tail -1 | sed 's/^kind=stat path="//; s/"$//')
  # The /clear in step 16c starts a new, nearly empty transcript, so step 16c saves the run's own (the newest just
  # before the /clear) to transcript.txt. The handoff path does not name the session, so it cannot be used.
  # The newest is the fallback, for a run that stopped before step 16c.
  transcript=$(cat "$OUT/transcript.txt" 2>/dev/null)
  [ -n "$transcript" ] && [ -f "$transcript" ] || transcript=$(ls -t "$PROJ"/*.jsonl 2>/dev/null | head -1)
  step "grade: transcript=${transcript:-none} handoff=${handoff:-none}"
  [ -n "$transcript" ] && [ -n "$handoff" ] || { step "grade: missing files"; return 1; }
  "$NODE" "$REPO/tests/e2e/check.mjs" "$LOG" "$handoff" "$transcript" | tee "$OUT/check.txt"
  rc=${PIPESTATUS[0]}
  { echo; view; } | tee -a "$OUT/check.txt"
  [ "${PIPESTATUS[0]}" = 0 ] && [ "$rc" = 0 ]
}
if [ "${GRADE_ONLY:-}" = 1 ]; then grade; exit $?; fi
command -v tmux >/dev/null || { echo "tmux not found (brew install tmux)"; exit 1; }

snap() { $T capture-pane -p -t $S -S -300 > "$OUT/snap-$1.txt" 2>/dev/null; }
count() { local c; c=$(grep -c -- "$1" "$LOG" 2>/dev/null); echo "${c:-0}"; }
# wait_for <pattern> <min count> <timeout s>
wait_for() {
  local i=0
  while [ "$(count "$1")" -lt "$2" ]; do
    i=$((i + 1)); [ $i -gt "$3" ] && { step "TIMEOUT waiting for '$1' x$2"; snap "timeout-$i"; return 1; }
    if $T capture-pane -p -t $S 2>/dev/null | grep -q -E 'Do you want to|Allow .* \?|❯ 1\. Yes'; then snap "prompt"; fi
    sleep 1
  done
  return 0
}
type_line() { $T send-keys -t $S -l "$1"; sleep 0.7; $T send-keys -t $S Enter; }
ask_and_wait() { # one Part 3 question; waits for the next turn.complete
  local n; n=$(count 'ev=turn.complete'); type_line "$1"; wait_for 'ev=turn.complete' $((n + 1)) 120; sleep 2; snap "$2"
}

$T kill-server 2>/dev/null
rm -f "$LOG" "$OUT"/snap-*.txt "$OUT"/tick-*.txt "$OUT/steps.txt" "$OUT/check.txt" "$OUT/transcript.txt"
step "fixtures"; bash "$REPO/tests/e2e/make-fixtures.sh" "$DEST" haiku > "$OUT/fixtures.txt" 2>&1 || { step "fixtures failed"; exit 1; }
CMD=$(tail -1 "$OUT/fixtures.txt")
step "launch: $CMD"
$T new-session -d -s $S -x 180 -y 50 "$CMD"
# a pane snapshot every second, so transient toasts and banners can be found later
( k=0; while $T has-session -t $S 2>/dev/null; do k=$((k + 1)); $T capture-pane -p -t $S > "$OUT/tick-$(printf %04d $k).txt" 2>/dev/null; sleep 1; done ) &

# Part 1: trust prompt, load line
for i in $(seq 1 30); do
  P=$($T capture-pane -p -t $S 2>/dev/null)
  if echo "$P" | grep -q 'Yes, I trust this folder'; then
    snap trust
    echo "$P" | grep -q '❯ Yes, I trust' || { $T send-keys -t $S Down; sleep 0.7; }
    if $T capture-pane -p -t $S | grep -q '❯ Yes, I trust'; then step "trust prompt: Yes selected, Enter"; $T send-keys -t $S Enter; sleep 2
    else step "trust prompt: could not select Yes"; snap trust-fail; exit 1; fi
  fi
  [ "$(count 'load=1')" -ge 1 ] && break
  sleep 1
done
wait_for 'load=1' 1 30 || exit 1
sleep 4; snap ready
step "load lines: $(count 'load=1') ($(grep ' dbg id=' "$LOG" | grep -o 'load=1.*' | head -1))"

# Part 2: the ask, the hold, the compaction, the replay
step "step 4: doc-01"
type_line "Read doc-01.md and reply with only its first line."
wait_for 'kind=send what=ask result=started' 1 90 || { step "no ask"; }
sleep 1.5
step "step 6: hold message"
type_line "E2E-HOLD-TEST reply with the one word received"
sleep 1; snap held
wait_for 'kind=compact result=done' 1 240 || step "no compaction"
snap compacted
wait_for 'kind=send what=replay result=started' 1 60 || step "no replay"
N=$(count 'ev=turn.complete'); wait_for 'ev=turn.complete' $((N + 1)) 90; sleep 2; snap replayed

# Part 3
step "step 11"; ask_and_wait 'Without opening any file or running any tool, list the files you can currently see in your context.' q11
step "step 12"; ask_and_wait 'Without running any tool, what memory do you have loaded right now (CLAUDE.md files, memory files, anything saved)? List each by name.' q12
step "step 13"; ask_and_wait 'Quote word for word every line in your context that starts with [auto-compact].' q13

# Part 4
step "step 14: /now with focus"
$T send-keys -t $S -l "/auto-compact:now check that this focus text reaches the handoff"; sleep 1.5; snap now-typed
$T send-keys -t $S Enter
wait_for 'ev=command.now' 1 30 || step "no command.now"
step "command.now line: $(grep 'ev=command.now' "$LOG" | grep -o 'focus=[0-9]')"
wait_for 'kind=compact result=done' 2 240 || step "no second compaction"
sleep 3; snap compacted2
step "step 16: pause"
type_line "/auto-compact:pause"
wait_for 'ev=command.pause' 1 30 || step "no pause"
sleep 2; snap paused
step "step 16b: one answer while paused (one reminder toast)"
ask_and_wait 'Read doc-02.md and reply with only its first line.' reminded
step "step 16c: /clear (the pause and its line stay)"
ls -t "$PROJ"/*.jsonl 2>/dev/null | head -1 > "$OUT/transcript.txt"   # the run's own; /clear starts a newer one
step "transcript before /clear: $(cat "$OUT/transcript.txt")"
type_line "/clear"
wait_for 'ev=reset' 1 30 || step "no reset"
sleep 2; snap cleared
step "step 16d: resume (the line goes)"
type_line "/auto-compact:pause"
wait_for 'ev=command.pause' 2 30 || step "no resume"
sleep 2; snap resumed
step "step 17: exit"
type_line "/exit"
for i in $(seq 1 20); do $T has-session -t $S 2>/dev/null || break; sleep 1; done
$T kill-server 2>/dev/null
step "run done"
grade
