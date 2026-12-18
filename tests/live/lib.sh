#!/bin/bash
# lib.sh: shared library for the auto-compact live-test drivers (L1, L2, L3, L6).
# Source it from a driver. It can also be run directly for four chores:
#   bash lib.sh prepare <sha>            detached copy of a commit; prints the folder to use as PLUGIN_DIR
#   bash lib.sh cleanup <sha>            remove that copy
#   bash lib.sh spend                    show the spend total and the stop rule
#   bash lib.sh archive-lib <sha> <dir>  copy hooks/lib at <sha> into <dir> (what check.test.mjs imports)
#
# Needs: tmux, claude, git, python3, perl (all stock on this Mac), and bun to run the grader.
# Writes nothing outside /private/tmp/ac-live-* and ~/.claude is only read.
#
# Variables the caller may set (all optional):
#   PLUGIN_DIR   the plugin copy under test (default: the repo two levels above this folder,
#                that is <plugin repo>/tests/live/../..)
#   MODEL        default haiku
#   SOFT HARD COUNTDOWN RETRY_TURNS RETRY_MINUTES LOOP_GUARD   plugin options (defaults 200000 350000 20 3 5 50000)
#   PERM_MODE    default acceptEdits
#   SPEND_CAP_STOP  default 8.50; SPEND_FILE; SPEND_UNKNOWN (default 0.25, counted when a cost could not be read)
#   BUN          the bun binary (default: bun on PATH, else /opt/homebrew/bin/bun)
#   MAIN_REPO    repo that owns the commit for `prepare` (default: the repo this file is in)

LIVE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="${PLUGIN_DIR:-$(cd "$LIVE_DIR/../.." && pwd)}"
MODEL="${MODEL:-haiku}"
BUN="${BUN:-$(command -v bun || echo /opt/homebrew/bin/bun)}"
SPEND_FILE="${SPEND_FILE:-/private/tmp/ac-live-spend.txt}"
SPEND_CAP_STOP="${SPEND_CAP_STOP:-8.50}"
SPEND_UNKNOWN="${SPEND_UNKNOWN:-0.25}"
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

archive_lib() { # archive_lib <sha> <dest>: hooks/lib at <sha>, for check.test.mjs (AC_LIB=<dest>/hooks/lib)
  local sha=${1:?sha} dest=${2:?dest}
  mkdir -p "$dest" && git -C "$(_main_repo)" archive "$sha" hooks/lib | tar -x -C "$dest" && echo "$dest/hooks/lib"
}

# ---------------------------------------------------------------------------------------------
# spend guard
# ---------------------------------------------------------------------------------------------
spend_total() {
  [ -f "$SPEND_FILE" ] || { echo 0; return; }
  awk -v unk="$SPEND_UNKNOWN" '{ v=$NF; if (v=="?") s+=unk; else if (v ~ /^[0-9.]+$/) s+=v } END { printf "%.4f", s }' "$SPEND_FILE"
}
spend_guard() { # returns 1 (and says why) when the total has reached the stop line
  local tot; tot=$(spend_total)
  if awk -v t="$tot" -v c="$SPEND_CAP_STOP" 'BEGIN { exit (t >= c) ? 0 : 1 }'; then
    echo "SPEND GUARD: total so far \$$tot has reached the stop line \$$SPEND_CAP_STOP ($SPEND_FILE)." >&2
    echo "  L1-L4 and L6 share a \$10 cap. At \$8.50 the tester stops and asks the owner. Not starting." >&2
    return 1
  fi
  echo "spend so far \$$tot of the \$$SPEND_CAP_STOP stop line"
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
abort_run() { step "ABORT: $*"; snap abort 2>/dev/null; [ -n "${TICK_PID:-}" ] && kill "$TICK_PID" 2>/dev/null; $T kill-server 2>/dev/null; fact aborted "$*"; }

_loadfield() { echo "$LOADLINE" | tr ' ' '\n' | sed -n "s/^$1=//p" | head -1; }
_norm_path() { local p=${1%/}; [ -d "$p" ] && p=$(cd "$p" && pwd -P); echo "${p#/private}"; }

start() { # start: spend guard, launch claude in tmux, wait for the plugin's load line, verify root and options
  spend_guard || return 1
  [ -d "$PLUGIN_DIR" ] || { step "start: PLUGIN_DIR $PLUGIN_DIR is not a folder"; return 1; }
  local PD i PN LL mism="" resume=""
  PD=$(cd "$PLUGIN_DIR" && pwd -P)
  [ -n "${RESUME:-}" ] && resume="--resume $RESUME"
  $T kill-server 2>/dev/null
  step "start: claude --plugin-dir $PD --model $MODEL $resume (env: ${EXTRA_ENV:--})"
  $T new-session -d -s $SES -x 200 -y 60 "cd $D && env $EXTRA_ENV claude --plugin-dir $PD --debug-file $LOG --settings $D/settings.json --model $MODEL $resume"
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
record_spend() { # record_spend <label>: /cost, parse the dollar total, append to the spend file. Leaves the process running.
  local label=${1:-final} amt
  typein "/cost"; sleep 3; snap "cost-$label"
  amt=$(sed -n 's/.*[Ee]stimated cost:[^$]*\$\([0-9][0-9,.]*\).*/\1/p' "$D/pane-cost-$label.txt" | head -1 | tr -d ',')
  [ -n "$amt" ] || amt=$(sed -n 's/.*[Tt]otal cost:[^$]*\$\([0-9][0-9,.]*\).*/\1/p' "$D/pane-cost-$label.txt" | head -1 | tr -d ',')
  if [ -z "$amt" ]; then amt='?'; step "WARNING: no dollar amount in pane-cost-$label.txt; the spend guard will count \$$SPEND_UNKNOWN"; fi
  echo "$label $amt" >> "$D/cost.txt"
  local tag=$TESTID; [ "$label" = final ] || tag=$TESTID-$label
  echo "$(date +%F) $tag $amt" >> "$SPEND_FILE"
  $T send-keys -t $SES Escape 2>/dev/null; sleep 0.5
  step "cost $label = \$$amt (total now \$$(spend_total))"
}

finish() { # finish: cost, stop tmux, collect the log extract + transcript + handoff, run the grader
  record_spend final
  [ -n "${TICK_PID:-}" ] && kill "$TICK_PID" 2>/dev/null
  $T kill-server 2>/dev/null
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
    *) sed -n '2,8p' "$0"; exit 2;;
  esac
fi
