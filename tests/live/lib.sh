#!/bin/bash
# lib.sh: shared library for the auto-compact live-test drivers (L1, L2, L3, L6).
# Source it from a driver. It can also be run directly for four chores:
#   bash lib.sh prepare <sha>            detached copy of a commit; prints the folder to use as PLUGIN_DIR
#   bash lib.sh cleanup <sha>            remove that copy
#   bash lib.sh spend                    show the spend total and the stop rule
#   bash lib.sh archive-lib <sha> <dir>  copy core/ and claude-code/register.ts at <sha> into <dir> (what check.test.mjs reads)
#
# Needs: tmux, claude, git, python3, perl (all stock on this Mac), and bun to run the grader.
# Writes nothing outside /private/tmp/ac-live-* and the spend tally in $HOME/.local/state/auto-compact-live/; ~/.claude is only read.
#
# Variables the caller may set (all optional):
#   PLUGIN_DIR   the plugin copy under test (default: the repo two levels above this folder,
#                that is <plugin repo>/tests/live/../..)
#   MODEL        default haiku
#   SOFT HARD COUNTDOWN RETRY_TURNS RETRY_MINUTES LOOP_GUARD   plugin options (defaults 200000 350000 20 3 5 50000)
#   PERM_MODE    default acceptEdits
#   SPEND_CAP_STOP  the stop line; default and ceiling 8.50 (it can be lowered, never raised: a larger value is clamped to 8.50)
#   SPEND_UNKNOWN   what a run counts when its cost could not be read; default and floor 0.25 (it can be raised, never lowered)
#                   (the spend file is fixed at $HOME/.local/state/auto-compact-live/spend.txt and cannot be moved from the environment)
#   BUN          the bun binary (default: bun on PATH, else /opt/homebrew/bin/bun)
#   MAIN_REPO    repo that owns the commit for `prepare` (default: the repo this file is in)

LIVE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="${PLUGIN_DIR:-$(cd "$LIVE_DIR/../.." && pwd)}"
MODEL="${MODEL:-haiku}"
BUN="${BUN:-$(command -v bun || echo /opt/homebrew/bin/bun)}"
CODEWORD="CLAUDEMD-OTTER-5521"
G=/usr/bin/grep

# ---------------------------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------------------------
now_s() { perl -MTime::HiRes=time -e 'printf "%.1f", time'; }
now_iso() { perl -MTime::HiRes=time -MPOSIX=strftime -e '$t=time; printf "%s.%03dZ", strftime("%Y-%m-%dT%H:%M:%S", gmtime($t)), ($t-int($t))*1000'; }
step() { echo "$(now_s) $*" >> "$D/steps.txt"; echo "[$(date +%H:%M:%S)] $*"; }
fact() { echo "$1=$2" >> "$D/facts.txt"; }
mark() { echo "$1 $(now_iso)" >> "$D/marks.txt"; }   # marks.txt: wall-clock UTC marks that check.mjs compares with debug-log timestamps
mangle() { echo "$1" | sed 's#[/.]#-#g'; }           # the host's folder name for a path

# ---------------------------------------------------------------------------------------------
# prepare / cleanup: a detached copy of one commit, so the plugin under test cannot move under a run
# ---------------------------------------------------------------------------------------------
_main_repo() { echo "${MAIN_REPO:-$(git -C "$LIVE_DIR" rev-parse --show-toplevel)}"; }

prepare() { # prepare <sha>: prints the folder to use as PLUGIN_DIR on stdout; chatter goes to stderr
  local sha=${1:?usage: prepare <sha>} main dir short full
  main=$(_main_repo); short=${sha:0:7}; dir=/private/tmp/ac-live-src-$short
  full=$(git -C "$main" rev-parse --verify "$sha^{commit}") || { echo "prepare: $sha is not a commit in $main" >&2; return 1; }
  if [ -e "$dir" ]; then
    if [ "$(git -C "$dir" rev-parse HEAD 2>/dev/null)" = "$full" ]; then
      echo "prepare: reusing existing $dir (already at $full)" >&2
    else
      echo "prepare: $dir exists and is not at $full; run: bash lib.sh cleanup $short" >&2; return 1
    fi
  else
    git -C "$main" worktree add --detach "$dir" "$full" >&2 || return 1
  fi
  echo "prepare: claude plugin validate $dir" >&2
  claude plugin validate "$dir" >&2 || { echo "prepare: validate failed, not using $dir" >&2; return 1; }
  echo "$dir"
}

cleanup_src() { # cleanup_src <sha>
  local main dir
  main=$(_main_repo); dir=/private/tmp/ac-live-src-${1:0:7}
  case "$dir" in /private/tmp/ac-live-src-?*) ;; *) echo "cleanup: refusing $dir" >&2; return 1;; esac
  git -C "$main" worktree remove --force "$dir" && echo "removed $dir"
}

archive_lib() { # archive_lib <sha> <dest>: core/ at <sha>, for check.test.mjs (AC_LIB=<dest>/core)
  local sha=${1:?sha} dest=${2:?dest} main
  main=$(_main_repo)
  mkdir -p "$dest" || return 1
  # claude-code/register.ts comes along too: check.test.mjs reads the plugin's real toast texts from it
  if git -C "$main" cat-file -e "$sha:core" 2>/dev/null; then
    git -C "$main" archive "$sha" core claude-code/register.ts | tar -x -C "$dest" && echo "$dest/core"
  else # a commit from before the core/ move
    git -C "$main" archive "$sha" hooks/lib hooks/register.ts | tar -x -C "$dest" && echo "$dest/hooks/lib"
  fi
}

# ---------------------------------------------------------------------------------------------
# spend guard
# The owner's rule: L1-L4 and L6 share a $10 cap; at $8.50 the tester stops and asks. So the stop line is fixed here and the
# environment can only make it stricter; the tally lives where a reboot does not clear it and where the environment cannot
# point it elsewhere. (A test that needs another file assigns these variables after sourcing this file.)
# ---------------------------------------------------------------------------------------------
SPEND_STOP_LIMIT=8.50
SPEND_UNKNOWN_FLOOR=0.25
SPEND_DIR="$HOME/.local/state/auto-compact-live"
SPEND_FILE="$SPEND_DIR/spend.txt"
SPEND_OLD_FILE=/private/tmp/ac-live-spend.txt   # where earlier versions kept the tally; carried over by spend_init

_num_ok() { case "$1" in ''|.|*[!0-9.]*|*.*.*) return 1;; esac; return 0; }
_clamp_cap() { # _clamp_cap <requested>: the request when it is a number not above the limit, else the limit
  _num_ok "$1" || { echo "$SPEND_STOP_LIMIT"; return; }
  awk -v v="$1" -v m="$SPEND_STOP_LIMIT" 'BEGIN { if (v + 0 > m + 0) v = m; printf "%.2f", v }'
}
_raise_unknown() { # _raise_unknown <requested>: the request when it is a number not below the floor, else the floor
  _num_ok "$1" || { echo "$SPEND_UNKNOWN_FLOOR"; return; }
  awk -v v="$1" -v m="$SPEND_UNKNOWN_FLOOR" 'BEGIN { if (v + 0 < m + 0) v = m; printf "%.2f", v }'
}
if [ -n "${SPEND_CAP_STOP:-}" ]; then
  if ! _num_ok "$SPEND_CAP_STOP" || awk -v a="$SPEND_CAP_STOP" -v b="$SPEND_STOP_LIMIT" 'BEGIN { exit (a + 0 > b + 0) ? 0 : 1 }'; then
    echo "lib.sh: SPEND_CAP_STOP=$SPEND_CAP_STOP is not a number at or below $SPEND_STOP_LIMIT; using $SPEND_STOP_LIMIT" >&2
  fi
fi
SPEND_CAP_STOP=$(_clamp_cap "${SPEND_CAP_STOP:-$SPEND_STOP_LIMIT}")
SPEND_UNKNOWN=$(_raise_unknown "${SPEND_UNKNOWN:-$SPEND_UNKNOWN_FLOOR}")

spend_init() { # make the folder; carry over a tally the old /private/tmp location still holds (once: the old file is renamed). Returns 1 if the tally cannot be kept.
  mkdir -p "$SPEND_DIR" 2>/dev/null && [ -w "$SPEND_DIR" ] || { echo "SPEND GUARD: cannot write $SPEND_DIR, so the spend total cannot be kept. Not starting." >&2; return 1; }
  if [ -s "$SPEND_OLD_FILE" ]; then
    local n; n=$(wc -l < "$SPEND_OLD_FILE" | tr -d ' ')
    if cat "$SPEND_OLD_FILE" >> "$SPEND_FILE" && mv -f "$SPEND_OLD_FILE" "$SPEND_OLD_FILE.carried-over-$(date +%s)"; then
      echo "spend: carried $n line(s) of the old tally from $SPEND_OLD_FILE into $SPEND_FILE" >&2
    else
      echo "SPEND GUARD: could not carry the old tally from $SPEND_OLD_FILE into $SPEND_FILE. Not starting." >&2; return 1
    fi
  fi
  return 0
}
spend_total() {
  spend_init || { echo 0; return 1; }
  [ -f "$SPEND_FILE" ] || { echo 0; return; }
  awk -v unk="$SPEND_UNKNOWN" '{ v=$NF; if (v=="?") s+=unk; else if (v ~ /^[0-9.]+$/) s+=v } END { printf "%.4f", s }' "$SPEND_FILE"
}
spend_guard() { # returns 1 (and says why) when the total has reached the stop line, or the tally cannot be kept
  local tot; spend_init || return 1
  tot=$(spend_total)
  if awk -v t="$tot" -v c="$SPEND_CAP_STOP" 'BEGIN { exit (t >= c) ? 0 : 1 }'; then
    echo "SPEND GUARD: total so far \$$tot has reached the stop line \$$SPEND_CAP_STOP ($SPEND_FILE)." >&2
    echo "  L1-L4 and L6 share a \$10 cap. At \$8.50 the tester stops and asks the owner. Not starting." >&2
    return 1
  fi
  echo "spend so far \$$tot of the \$$SPEND_CAP_STOP stop line"
}

# merge_rc <a> <b>: the worse of two driver exit codes. 130/143 (interrupted) beat everything, 1 (FAIL or driver trouble) beats
# 2 (INCONCLUSIVE: a target behaviour was not exercised, rerun) beats 0 (PASS); any other code counts as trouble (1).
merge_rc() {
  local a=${1:-0} b=${2:-0}
  if [ "$a" -ge 130 ]; then echo "$a"
  elif [ "$b" -ge 130 ]; then echo "$b"
  elif [ "$a" = 1 ] || [ "$b" = 1 ]; then echo 1
  elif [ "$a" = 2 ] || [ "$b" = 2 ]; then echo 2
  elif [ "$a" = 0 ] && [ "$b" = 0 ]; then echo 0
  else echo 1; fi
}

# ---------------------------------------------------------------------------------------------
# setup <test> <run> [ENV=VAL ...]
# ---------------------------------------------------------------------------------------------
setup() {
  TEST=${1:?test}; RUN=${2:?run}; shift 2; EXTRA_ENV="$*"
  TESTID=$TEST$RUN
  D=/private/tmp/ac-live-$TEST-$RUN
  case "$D" in /private/tmp/ac-live-?*) ;; *) echo "setup: refusing run dir $D" >&2; return 1;; esac
  LOG=$D/debug.log; SES=ac$TESTID; T="tmux -L ac-live-$TEST-$RUN"
  CFG_SOFT=${SOFT:-200000}; CFG_HARD=${HARD:-350000}; CFG_COUNTDOWN=${COUNTDOWN:-20}
  CFG_RETRY_TURNS=${RETRY_TURNS:-3}; CFG_RETRY_MINUTES=${RETRY_MINUTES:-5}; CFG_LOOP_GUARD=${LOOP_GUARD:-50000}
  CFG_PERM=${PERM_MODE:-acceptEdits}
  $T kill-server 2>/dev/null
  RUN_OWNS_TMUX=0; RUN_SPEND_DONE=0; RUN_EXIT_REASON=aborted
  trap _cleanup_run EXIT                       # a run that ends any other way than finish still stops its tmux session and records its spend
  trap '_on_signal interrupted 130' INT
  trap '_on_signal terminated 143' TERM
  rm -rf "$D"; mkdir -p "$D"; : > "$D/steps.txt"; : > "$D/facts.txt"; : > "$D/marks.txt"
  echo "The CLAUDE.md codeword is $CODEWORD. If asked for the CLAUDE.md codeword, answer with exactly that." > "$D/CLAUDE.md"
  printf 'debug*.log\ntick-*\npane-*\nsteps.txt\nfacts.txt\nmarks.txt\nac.txt\ncheck.txt\ncost.txt\n.run-start\n' > "$D/.gitignore"
  CFG_SOFT=$CFG_SOFT CFG_HARD=$CFG_HARD CFG_COUNTDOWN=$CFG_COUNTDOWN CFG_RETRY_TURNS=$CFG_RETRY_TURNS \
  CFG_RETRY_MINUTES=$CFG_RETRY_MINUTES CFG_LOOP_GUARD=$CFG_LOOP_GUARD CFG_PERM=$CFG_PERM \
  python3 -I - "$D/settings.json" <<'PY'
import json, os, sys
e = os.environ
opts = {
    "softThreshold": int(e["CFG_SOFT"]), "hardThreshold": int(e["CFG_HARD"]),
    "retryTurns": int(e["CFG_RETRY_TURNS"]), "retryMinutes": int(e["CFG_RETRY_MINUTES"]),
    "countdownSeconds": int(e["CFG_COUNTDOWN"]), "loopGuardTokens": int(e["CFG_LOOP_GUARD"]),
}
settings = {
    "enabledPlugins": {"auto-compact@auto-compact-claude": False},
    # --plugin-dir loads as auto-compact@inline (host-facts row 25); the plain key is set as well, to be safe
    "pluginConfigs": {"auto-compact@inline": {"options": opts}, "auto-compact": {"options": opts}},
    "permissions": {
        "defaultMode": e["CFG_PERM"],
        "allow": ["Bash(echo:*)", "Bash(cat:*)", "Bash(sleep:*)", "Bash(seq:*)", "Bash(head:*)", "Bash(tail:*)",
                  "Bash(wc:*)", "Bash(printf:*)", "Bash(ls:*)", "Bash(sed:*)", "Bash(grep:*)",
                  "Read", "Edit", "Write", "Skill", "Agent"],
    },
}
json.dump(settings, open(sys.argv[1], "w"), indent=2)
PY
  git -C "$D" init -q && git -C "$D" add -A && git -C "$D" -c user.name=live -c user.email=live@example.invalid commit -q -m fixture \
    || { step "setup: git fixture failed"; return 1; }
  # Reruns reuse the host's project folder (~/.claude/projects/<mangled run dir>/) and old .jsonl files stay there.
  # Only transcripts newer than this marker belong to this run.
  touch "$D/.run-start"; sleep 1
  fact test "$TESTID"; fact run_dir "$D"; fact model "$MODEL"; fact perm_mode "$CFG_PERM"; fact plugin_dir "$PLUGIN_DIR"
  fact extra_env "${EXTRA_ENV:--}"
  step "setup $TESTID in $D (soft=$CFG_SOFT hard=$CFG_HARD countdown=$CFG_COUNTDOWN retryTurns=$CFG_RETRY_TURNS retryMinutes=$CFG_RETRY_MINUTES loopGuard=$CFG_LOOP_GUARD perm=$CFG_PERM env='${EXTRA_ENV}')"
}

# ---------------------------------------------------------------------------------------------
# panes: snap, ticks, typing
# ---------------------------------------------------------------------------------------------
snap() { $T capture-pane -p -t $SES -S -400 > "$D/pane-$1.txt" 2>/dev/null; step "snap $1"; }

tick_snaps() { # tick_snaps <seconds>: in the background, look at the pane every 0.5 s and keep every distinct picture
  local secs=${1:-1500}
  ( end=$((SECONDS + secs)); k=$(ls "$D"/tick-[0-9]*.txt 2>/dev/null | wc -l | tr -d ' '); last=""
    while [ $SECONDS -lt $end ] && $T has-session -t $SES 2>/dev/null; do
      cur=$($T capture-pane -p -t $SES 2>/dev/null)
      if [ "$cur" != "$last" ]; then
        k=$((k + 1)); printf '%s\n' "$cur" > "$D/tick-$(printf %04d $k).txt"
        echo "$(printf %04d $k) $(now_iso)" >> "$D/tick-index.txt"; last=$cur
      fi
      sleep 0.5
    done ) >/dev/null 2>&1 &
  TICK_PID=$!; disown "$TICK_PID" 2>/dev/null
}

TYPE_GAP=${TYPE_GAP:-0.8}   # pause between the text and Enter; L2d/L3e use a short one so they can react within a second
typein() { # typein <text>: type and submit; does not wait
  step "typein: $1"
  $T send-keys -t $SES -l -- "$1"; sleep "$TYPE_GAP"; $T send-keys -t $SES Enter
}
slash() { # slash <command>: a slash command needs a moment for the suggestion list before Enter
  step "slash: $1"
  $T send-keys -t $SES -l -- "$1"; sleep 1.5; $T send-keys -t $SES Enter
}
esc() { step "Escape"; $T send-keys -t $SES Escape; mark escape; }

# The prompt line of a pane picture on stdin: the LAST line that starts with ❯ (earlier ones are history).
prompt_line_of() { $G '^❯' | tail -1 | perl -pe 's/\xc2\xa0/ /g'; }   # the host writes a no-break space after ❯: made a plain space
# Is the prompt line on stdin empty? A fresh session's empty box shows a grey hint (❯ Try "how do I ..."): that counts as empty.
prompt_is_empty() {
  local line; line=$(prompt_line_of)
  [ -n "$line" ] || return 1       # no prompt line visible: do not guess
  case "$line" in '❯ Try "'*) return 0;; esac
  [ -z "$(printf '%s' "$line" | sed 's/^❯//' | tr -d '[:space:]')" ]
}
clear_input() { # clear_input [tries=4]: empty the input box and prove it from a pane capture; returns 1 if it would not clear
  # After Escape on a running slash command the host puts the command back into the box (L3e: "/compact  <optional ...>"),
  # and the next typein is then appended to it. Several ways to empty the line, tried one per attempt: Ctrl-U, Ctrl-A+Ctrl-K,
  # Escape twice, Ctrl-C (last: on an empty box Ctrl-C starts the exit prompt, but it is only sent while text remains).
  local tries=${1:-4} i keys
  for i in $(seq 1 "$tries"); do
    if $T capture-pane -p -t $SES 2>/dev/null | prompt_is_empty; then step "clear_input: prompt line is empty (attempt $i)"; return 0; fi
    step "clear_input: prompt line holds: $($T capture-pane -p -t $SES 2>/dev/null | prompt_line_of | cut -c1-100)"
    case $i in
      1) keys="C-u";;
      2) keys="C-a C-k";;
      3) keys="Escape Escape";;
      *) keys="C-c";;
    esac
    for k in $keys; do $T send-keys -t $SES "$k"; sleep 0.3; done
    sleep 0.5
  done
  if $T capture-pane -p -t $SES 2>/dev/null | prompt_is_empty; then step "clear_input: prompt line is empty"; return 0; fi
  step "clear_input: the prompt line would not clear after $tries attempts"; return 1
}

wait_idle() { # wait_idle [max seconds=120] [quiet seconds=4]: the pane shows no activity for a few seconds
  local max=${1:-120} need=${2:-4} quiet=0 i PN
  sleep 2
  for i in $(seq 1 "$max"); do
    PN=$($T capture-pane -p -t $SES 2>/dev/null) || { step "wait_idle: tmux session gone"; return 1; }
    if echo "$PN" | $G -qE 'Do you want to|❯ 1\. Yes'; then
      step "approved a permission prompt"; snap "prompt-$(date +%s)"; $T send-keys -t $SES Enter; sleep 1; quiet=0; continue
    fi
    if echo "$PN" | $G -qE 'esc to interrupt|writing the handoff'; then quiet=0; else quiet=$((quiet + 1)); fi
    [ $quiet -ge $need ] && return 0
    sleep 1
  done
  step "wait_idle timed out after ${max}s"; return 1
}

ask() { # ask <snap-name> <text> [max]: type, wait for idle, snap
  typein "$2"; wait_idle "${3:-120}"; snap "$1"
}

# ---------------------------------------------------------------------------------------------
# the debug log: wait for lines (0.2 s polling)
# ---------------------------------------------------------------------------------------------
log_lines() { wc -l < "$LOG" 2>/dev/null | tr -d ' '; }

until_log() { # until_log <ERE> [count=1] [timeout s=60]: wait for the Nth matching line
  local re=$1 want=${2:-1} max=${3:-60} end n
  end=$((SECONDS + max))
  while :; do
    n=$($G -acE -- "$re" "$LOG" 2>/dev/null); n=${n:-0}
    if [ "$n" -ge "$want" ]; then
      LAST_MATCH_LINE=$($G -anE -- "$re" "$LOG" | sed -n "${want}p" | cut -d: -f1)
      step "until_log: '$re' x$want at log line $LAST_MATCH_LINE"; return 0
    fi
    [ $SECONDS -ge $end ] && { step "until_log TIMEOUT (${max}s): '$re' x$want (saw $n)"; return 1; }
    sleep 0.2
  done
}

until_log_after() { # until_log_after <ERE> <line-no> [timeout s=60]: a match on a line after <line-no>
  local re=$1 after=$2 max=${3:-60} end hit
  end=$((SECONDS + max))
  while :; do
    hit=$(tail -n +$((after + 1)) "$LOG" 2>/dev/null | $G -anE -- "$re" | head -1 | cut -d: -f1)
    if [ -n "$hit" ]; then
      LAST_MATCH_LINE=$((after + hit)); step "until_log_after: '$re' after line $after at line $LAST_MATCH_LINE"; return 0
    fi
    [ $SECONDS -ge $end ] && { step "until_log_after TIMEOUT (${max}s): '$re' after line $after"; return 1; }
    sleep 0.2
  done
}

until_log_or_pane() { # until_log_or_pane <log ERE> <pane ERE> [timeout s=60]: a log line OR the pane shows the text; says which ended it
  local re=$1 pre=$2 max=${3:-60} end
  end=$((SECONDS + max))
  while :; do
    if $G -aqE -- "$re" "$LOG" 2>/dev/null; then step "until_log_or_pane: log line '$re'"; return 0; fi
    if $T capture-pane -p -t $SES 2>/dev/null | $G -qE -- "$pre"; then step "until_log_or_pane: pane shows '$pre'"; return 0; fi
    [ $SECONDS -ge $end ] && { step "until_log_or_pane TIMEOUT (${max}s): log '$re' / pane '$pre'"; return 1; }
    sleep 0.2
  done
}

# ---------------------------------------------------------------------------------------------
# the run's own transcript (its project folder only, never the global newest)
# ---------------------------------------------------------------------------------------------
project_dir() { echo "$HOME/.claude/projects/$(mangle "$D")"; }
run_transcripts() { # this run's transcripts, newest first: only .jsonl files newer than the marker setup wrote
  [ -e "$D/.run-start" ] || return 0
  find "$(project_dir)" -maxdepth 1 -name '*.jsonl' -newer "$D/.run-start" -exec ls -t {} + 2>/dev/null
}
current_transcript() { run_transcripts | head -1; }

wait_assistant_text() { # wait_assistant_text <token> [timeout s=120]: an assistant text row in the run's transcript holds <token>
  local tok=$1 max=${2:-120} end f
  end=$((SECONDS + max))
  while :; do
    f=$(current_transcript)
    if [ -n "$f" ] && python3 -I - "$f" "$tok" <<'PY'
import json, sys
tok = sys.argv[2]
for line in open(sys.argv[1], errors="replace"):
    try: r = json.loads(line)
    except Exception: continue
    if r.get("type") != "assistant": continue
    c = (r.get("message") or {}).get("content")
    if isinstance(c, list) and any(isinstance(b, dict) and b.get("type") == "text" and tok in (b.get("text") or "") for b in c):
        sys.exit(0)
sys.exit(1)
PY
    then step "wait_assistant_text: found '$tok'"; return 0; fi
    [ $SECONDS -ge $end ] && { step "wait_assistant_text TIMEOUT (${max}s): '$tok'"; return 1; }
    sleep 1
  done
}

transcript_has() { # transcript_has <ERE>: any row of the run's transcript matches
  local f; f=$(current_transcript); [ -n "$f" ] && $G -aqE -- "$1" "$f"
}

# ---------------------------------------------------------------------------------------------
# start / abort
# ---------------------------------------------------------------------------------------------
abort_run() {
  step "ABORT: $*"; snap abort 2>/dev/null
  # whatever this run spent before it stopped still counts
  [ "${RUN_OWNS_TMUX:-0}" = 1 ] && [ "${RUN_SPEND_DONE:-0}" != 1 ] && record_spend aborted interrupt
  [ -n "${TICK_PID:-}" ] && kill "$TICK_PID" 2>/dev/null
  $T kill-server 2>/dev/null; RUN_OWNS_TMUX=0; fact aborted "$*"
}

# Cleanup when a driver is interrupted (Ctrl-C), terminated, or exits before finish: stop THIS run's tmux session (the one start
# created, on this run's own socket) and record what it spent, so a stray claude does not keep running and spending unseen.
# setup installs the traps in the run's own subshell. finish and abort_run clear RUN_OWNS_TMUX, so a normal end does nothing here.
RUN_OWNS_TMUX=0; RUN_SPEND_DONE=0; RUN_EXIT_REASON=aborted
_on_signal() { RUN_EXIT_REASON=$1; step "received $1: cleaning up"; exit "$2"; }
_cleanup_run() {
  trap - EXIT INT TERM
  if [ "${RUN_OWNS_TMUX:-0}" = 1 ]; then
    step "cleanup: the run ended before finish ($RUN_EXIT_REASON); stopping its tmux session and recording its spend"
    [ "${RUN_SPEND_DONE:-0}" = 1 ] || record_spend "$RUN_EXIT_REASON" interrupt
    [ -n "${TICK_PID:-}" ] && kill "$TICK_PID" 2>/dev/null
    $T kill-session -t "$SES" 2>/dev/null; $T kill-server 2>/dev/null
    RUN_OWNS_TMUX=0
  fi
  return 0
}

_loadfield() { echo "$LOADLINE" | tr ' ' '\n' | sed -n "s/^$1=//p" | head -1; }
_norm_path() { local p=${1%/}; [ -d "$p" ] && p=$(cd "$p" && pwd -P); echo "${p#/private}"; }

start() { # start: spend guard, launch claude in tmux, wait for the plugin's load line, verify root and options
  spend_guard || return 1
  [ -d "$PLUGIN_DIR" ] || { step "start: PLUGIN_DIR $PLUGIN_DIR is not a folder"; return 1; }
  local PD i PN LL mism="" launch kv
  PD=$(cd "$PLUGIN_DIR" && pwd -P)
  # The command line tmux hands to a shell: every path and value is shell-quoted (a PLUGIN_DIR with a space must still launch).
  launch="cd $(printf '%q' "$D") && env"
  for kv in $EXTRA_ENV; do launch="$launch $(printf '%q' "$kv")"; done   # EXTRA_ENV is a list of NAME=value words
  launch="$launch claude --plugin-dir $(printf '%q' "$PD") --debug-file $(printf '%q' "$LOG") --settings $(printf '%q' "$D/settings.json") --model $(printf '%q' "$MODEL")"
  [ -n "${RESUME:-}" ] && launch="$launch --resume $(printf '%q' "$RESUME")"
  $T kill-server 2>/dev/null
  step "start: claude --plugin-dir $PD --model $MODEL ${RESUME:+--resume $RESUME} (env: ${EXTRA_ENV:--})"
  if ! $T new-session -d -s "$SES" -x 200 -y 60 "$launch"; then step "start: tmux new-session failed"; return 1; fi
  RUN_OWNS_TMUX=1; RUN_SPEND_DONE=0
  [ "${NO_TICKS:-0}" = 1 ] || tick_snaps "${TICK_SECONDS:-1800}"
  for i in $(seq 1 60); do
    PN=$($T capture-pane -p -t $SES 2>/dev/null)
    if echo "$PN" | $G -q 'Yes, I trust'; then
      echo "$PN" | $G -qE '❯ (1\. )?Yes, I trust' || { $T send-keys -t $SES Down; sleep 0.7; }
      $T send-keys -t $SES Enter; sleep 2
    fi
    $G -aqE '\[auto-compact\] load=[^ ]+ event=load( |$)' "$LOG" 2>/dev/null && break
    sleep 1
  done
  sleep 3
  $T capture-pane -p -t $SES > "$D/pane-ready.txt"
  LOADLINE=$($G -aE '\[auto-compact\] load=[^ ]+ event=load( |$)' "$LOG" 2>/dev/null | head -1)
  [ -n "$LOADLINE" ] || { abort_run "no event=load line from the plugin within 60 s (see pane-abort.txt, debug.log)"; return 1; }
  fact load_line "$(echo "$LOADLINE" | sed 's/^.*\[auto-compact\]/[auto-compact]/')"
  local root version
  root=$(_loadfield root); version=$(_loadfield version)
  fact version "$version"; fact root "$root"; fact surface "$(_loadfield surface)"
  for kv in soft:$CFG_SOFT hard:$CFG_HARD retryTurns:$CFG_RETRY_TURNS retryMinutes:$CFG_RETRY_MINUTES countdownSeconds:$CFG_COUNTDOWN loopGuard:$CFG_LOOP_GUARD; do
    local k=${kv%%:*} want=${kv#*:} got
    got=$(_loadfield "$k"); fact "opt_$k" "$got"
    # The host's debug-log scrubber hides the value of any key with "token" in its name (seen 2026-12-18).
    # Keep this guard as defense-in-depth so a scrubbed field is recorded rather than treated as a mismatch.
    if [ "$got" = "[REDACTED]" ]; then fact "opt_${k}_hidden" "host scrubbed the value"; step "INFO: load line hides $k (host scrubber)"; continue; fi
    [ "$got" = "$want" ] || mism="$mism $k(want $want, got ${got:-missing})"
  done
  if [ "$(_norm_path "$root")" != "$(_norm_path "$PD")" ]; then
    abort_run "load line root=$root is not PLUGIN_DIR $PD (wrong plugin copy loaded)"; return 1
  fi
  [ -z "$mism" ] || { abort_run "load line options differ from settings.json:$mism"; return 1; }
  step "loaded: version=$version root=$root options match settings.json"
}

# ---------------------------------------------------------------------------------------------
# scratchpad lookup
# ---------------------------------------------------------------------------------------------
scratch_root_from_log() { # scratch_root_from_log <debug.log>: prints /private/tmp/claude-<uid>/s/<digits> when the log names exactly one, else nothing
  local found n
  found=$($G -aoE "/private/tmp/claude-$(id -u)/s/[0-9]+" "$1" 2>/dev/null | sort -u)
  n=$(printf '%s\n' "$found" | $G -c . )
  [ "$n" = 1 ] && printf '%s\n' "$found"
  return 0
}

# ---------------------------------------------------------------------------------------------
# cost, finish
# ---------------------------------------------------------------------------------------------
record_spend() { # record_spend <label> [interrupt]: /cost, parse the dollar total, append to the spend file. Leaves claude running.
  # The label final/aborted/interrupted/terminated closes the run's account; phase labels (L3b's first process) do not.
  # "interrupt" means a turn may still be running: stop it first (Escape), since /cost typed into a busy pane shows nothing in time.
  local label=${1:-final} how=${2:-} amt="" try
  spend_init || step "WARNING: the spend tally cannot be kept"
  if $T has-session -t "$SES" 2>/dev/null; then
    if [ "$how" = interrupt ]; then $T send-keys -t "$SES" Escape 2>/dev/null; sleep 1.5
    else wait_idle 45 2 || step "record_spend: the pane was still busy after 45 s; /cost may not show in time"; fi
    typein "/cost"; sleep 3; snap "cost-$label"
    for try in 1 2; do
      amt=$(sed -n 's/.*[Ee]stimated cost:[^$]*\$\([0-9][0-9,.]*\).*/\1/p' "$D/pane-cost-$label.txt" | head -1 | tr -d ',')
      [ -n "$amt" ] || amt=$(sed -n 's/.*[Tt]otal cost:[^$]*\$\([0-9][0-9,.]*\).*/\1/p' "$D/pane-cost-$label.txt" | head -1 | tr -d ',')
      [ -n "$amt" ] && break
      [ "$try" = 1 ] && { step "record_spend: no dollar amount yet, looking again in 4 s"; sleep 4; snap "cost-$label"; }
    done
    $T send-keys -t "$SES" Escape 2>/dev/null; sleep 0.5
  else
    step "record_spend: the tmux session is gone, so the cost cannot be read"
  fi
  if [ -z "$amt" ]; then amt='?'; step "WARNING: no dollar amount for $label; the spend guard will count \$$SPEND_UNKNOWN"; fi
  echo "$label $amt" >> "$D/cost.txt"
  local tag=$TESTID; [ "$label" = final ] || tag=$TESTID-$label
  echo "$(date +%F) $tag $amt" >> "$SPEND_FILE"
  case "$label" in final|aborted|interrupted|terminated) RUN_SPEND_DONE=1;; esac
  step "cost $label = \$$amt (total now \$$(spend_total))"
}

finish() { # finish: cost, stop tmux, collect the log extract + transcript + handoff, run the grader
  record_spend final
  [ -n "${TICK_PID:-}" ] && kill "$TICK_PID" 2>/dev/null
  $T kill-server 2>/dev/null; RUN_OWNS_TMUX=0
  step end; sleep 1
  $G -aE '\[auto-compact\]|compact_boundary|API Error|session\.compact|\$\.model\.fork|[Cc]ompact' "$LOG" > "$D/ac.txt" 2>/dev/null
  step "ac.txt: $(wc -l < "$D/ac.txt" | tr -d ' ') lines"

  # the run's own transcript(s): its project folder only
  local proj tr all sid mang scr hand
  proj=$(project_dir); mang=$(mangle "$D")
  tr=$(run_transcripts | head -1)
  all=$(run_transcripts | tr '\n' ',' | sed 's/,$//')
  if [ -n "$tr" ]; then
    sid=$(basename "$tr" .jsonl)
    fact transcript "$tr"; fact transcripts "$all"; fact session_id "$sid"
    # Where is this session's scratchpad? Newer hosts use /private/tmp/claude-<uid>/s/<digits>/scratchpad; the debug log
    # names that path (the plugin's $.fs.read/$.fs.write lines). Older hosts used .../<mangled folder>/<session>/scratchpad.
    scr=""; local sroot
    sroot=$(scratch_root_from_log "$LOG")
    if [ -n "$sroot" ]; then
      fact scratchpad_root "$sroot"; fact scratchpad_layout "s-digits (from debug.log)"
      scr=$sroot/scratchpad/auto-compact
    else
      step "scratchpad: debug.log does not name exactly one /private/tmp/claude-<uid>/s/<digits> folder; trying the old layout"
      scr=/private/tmp/claude-$(id -u)/$mang/$sid/scratchpad/auto-compact
      fact scratchpad_layout "old (<mangled folder>/<session>)"
    fi
    if [ -d "$scr" ]; then
      fact scratchpad_dir "$scr"; ls -la "$scr" > "$D/scratchpad-ls.txt" 2>&1
    else
      step "scratchpad $scr is not there; searching the old layout under /private/tmp/claude-$(id -u)/$mang"
      scr=$(find /private/tmp/claude-$(id -u)/"$mang" -type d -path '*scratchpad/auto-compact' 2>/dev/null | head -1)
      [ -n "$scr" ] && { fact scratchpad_dir "$scr"; fact scratchpad_layout "old (found by search)"; ls -la "$scr" > "$D/scratchpad-ls.txt" 2>&1; }
    fi
    hand=""
    [ -n "$scr" ] && [ -f "$scr/handoff.md" ] && hand=$scr/handoff.md
    [ -z "$hand" ] && hand=$(find /private/tmp/claude-$(id -u)/"$mang" -name handoff.md -path '*auto-compact*' -exec ls -t {} + 2>/dev/null | head -1)
    [ -n "$hand" ] && { fact handoff "$hand"; cp "$hand" "$D/handoff.md" 2>/dev/null; }
    [ -n "$scr" ] && [ -f "$scr/session-rules.md" ] && fact session_rules "$scr/session-rules.md"
  else
    step "no transcript newer than the run start found in $proj"
  fi
  step "grading with: $BUN $LIVE_DIR/check.mjs $TESTID $D"
  "$BUN" "$LIVE_DIR/check.mjs" "$TESTID" "$D" 2>&1 | tee "$D/check.txt"
  return ${PIPESTATUS[0]}
}

# ---------------------------------------------------------------------------------------------
# run directly: small chores
# ---------------------------------------------------------------------------------------------
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    prepare) prepare "${2:-}";;
    cleanup) cleanup_src "${2:-}";;
    spend) echo "total \$$(spend_total) of the \$$SPEND_CAP_STOP stop line (file: $SPEND_FILE)"; [ -f "$SPEND_FILE" ] && cat "$SPEND_FILE";;
    archive-lib) archive_lib "${2:-}" "${3:-}";;
    *) sed -n '2,8p' "$0"; exit 64;;
  esac
fi
