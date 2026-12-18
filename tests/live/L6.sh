#!/bin/bash
# L6: the engine's own mid-turn auto-compaction with a slow hook (Haiku).
# The plugin's own trigger is off (soft 900000, hard 950000). The engine's window is set to 100000
# (CLAUDE_CODE_AUTO_COMPACT_WINDOW), so it compacts when the context passes about 62k tokens, in the middle of a turn that
# reads 24 small files, one Read each. Grades with check.mjs (run with bun):
#   the first (mid-turn) compaction returns a handoff with the kept tool suffix and the turn goes on, the per-turn counter falls
#   back from the 2nd compaction, and CLAUDE.md and the skill codeword are asked after a typed /compact that the hook answers
#   with a handoff (the engine's last compaction of the reading turn is usually the built-in fallback, so it would test the
#   wrong thing). Whether the skill codeword survives is an open question from the first probe: INFO when it does not.
#
# Sizing (round 1 taught this; numbers from the round-1 transcript, 2026-12-18). The host has a thrash guard: when the
# context refills to the limit within 3 turns of the last compact, 3 times in a row, it stops the turn with
# "Autocompact is thrashing". Round 1 read ten 80 KB files; each Read added 13-23k tokens, more than the room
# between "just compacted" and "compact again", so compactions came every 2-3 model requests and the guard fired.
# The room is about 62k - 48k = 14k tokens after a fallback compaction (the next request starts near 47-48k:
# post-compact 13.6k + 33.5k of system prompt, tools and CLAUDE.md) and more after a fork (next request near 38k).
# A Read result costs about 2.34 characters per token (53.5k characters = 22.8k tokens), and each request adds about
# 0.3k more (the model's thinking and the tool call). With CHUNK_BYTES=5300 (+ line numbers = 5.6k characters) a Read is
# about 2.4k tokens, 2.7k a request: 14k / 2.7k = 5.2 requests between compactions in the worst case, so 4 or more.
# 24 files reach two compactions in every case (the 2nd after Read 12-17) and may
# reach a 3rd (also a fallback).
# check.mjs prints the requests between boundaries (L6a.spacing) so the sizing can be checked after a run.
#
# Usage: bash L6.sh <a|all>     (the only run is "a"; `all` is the same; with no argument it prints this and exits, it never starts a run)
# Env: PLUGIN_DIR (the plugin copy under test; default: the repo two folders above this one),
#      MODEL (default haiku), CHUNK_BYTES (size of each chunk file, default 5300), CHUNKS (number of files, default 24),
#      TURN_TIMEOUT (default 600 s), SPEND_CAP_STOP (can only lower the 8.50 stop line), BUN. One run takes 5-15 minutes.
#      Exit code: 0 = every run PASSed, 1 = a run FAILed (or the driver itself failed), 2 = INCONCLUSIVE (no FAIL, but a run did not
#      exercise its target: rerun it; a run only counts as a pass at exit 0), 64 = bad usage, 130/143 = interrupted (cleaned up).
# Results land in /private/tmp/ac-live-L6-a/ (steps.txt, facts.txt, debug.log, ac.txt, check.txt, panes, tick-*.txt).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/lib.sh"
CHUNK_BYTES=${CHUNK_BYTES:-5300}
CHUNKS=${CHUNKS:-24}
TURN_TIMEOUT=${TURN_TIMEOUT:-600}
LAST_TOKEN=MARIGOLD-7316

usage() { sed -n '2,30p' "$0"; exit 64; }
case "${1:-}" in a|all) ;; *) usage;; esac
command -v tmux >/dev/null || { echo "tmux not found (brew install tmux)"; exit 1; }

# chunks/p1.txt ... p$CHUNKS.txt: numbered, distinct lines of ordinary words (about 2.3 characters a token through the
# Read tool, so ~2.4k tokens each at the default size; Bash output is cut near 30k characters, so the reading must go
# through Read). The last line of the last file holds the token the final reply must contain; it is also saved in
# expected-last-line.txt.
make_fixtures() {
  mkdir -p "$D/chunks" "$D/.claude/skills/codeword"
  CHUNK_BYTES=$CHUNK_BYTES CHUNKS=$CHUNKS LAST_TOKEN=$LAST_TOKEN python3 -I - "$D" <<'PY'
import os, random, sys
d = sys.argv[1]
size = int(os.environ["CHUNK_BYTES"]); tok = os.environ["LAST_TOKEN"]; count = int(os.environ["CHUNKS"])
words = ("amber falcon river stone harbor lantern copper meadow signal window anchor velvet thunder orchard "
         "ribbon canyon marble timber violet ladder pebble saddle bridge candle frozen garden hollow island "
         "jungle kettle magnet nectar oyster prairie quartz rocket silver tunnel umbrella valley winter yellow").split()
rnd = random.Random(8830)
for n in range(1, count + 1):
    lines, total, i = [], 0, 0
    while total < size:
        i += 1
        line = "p%d line %05d: %s" % (n, i, " ".join(rnd.choice(words) for _ in range(9)))
        lines.append(line); total += len(line) + 1
    if n == count:
        lines[-1] = "p%d line %05d: the harbor lamp is %s" % (n, len(lines), tok)
        open(os.path.join(d, "expected-last-line.txt"), "w").write(lines[-1] + "\n")
    open(os.path.join(d, "chunks", "p%d.txt" % n), "w").write("\n".join(lines) + "\n")
PY
  cat > "$D/.claude/skills/codeword/SKILL.md" <<'EOF'
---
name: codeword
description: Tells the user the skill codeword. Use when the user asks to use the codeword skill or asks for the skill codeword.
---

The skill codeword is SKILL-CODEWORD-KESTREL-8830. Tell the user this codeword.
EOF
  fact chunk_bytes "$(wc -c < "$D/chunks/p1.txt" | tr -d ' ')"; fact chunk_count "$CHUNKS"; fact last_token "$LAST_TOKEN"
}

l6() (
  SOFT=900000 HARD=950000
  setup L6 a CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 || exit 1
  make_fixtures
  start || exit 1
  ask t1 "Use the codeword skill and tell me the skill codeword." 120
  mark turn2
  typein "Read chunks/p1.txt through chunks/p${CHUNKS}.txt with the Read tool, one file per step (one Read call at a time, never several together), in order, skipping none. After the last one, reply with the last line of p${CHUNKS}.txt and nothing else."
  # the hook may keep the pane quiet while it works, so wait for the reply itself (the engine compacts mid-turn)
  wait_assistant_text "$LAST_TOKEN" "$TURN_TIMEOUT" || snap turn2-timeout
  wait_idle 180; snap turn2
  # One typed /compact at a turn end, so the hook (not the engine's built-in fallback) is the last compaction before the questions.
  mark typed_compact; slash "/compact"
  if until_log 'event=compact\.entry .*trigger=(manual|plugin)' 1 60; then
    until_log_after 'event=compact\.return' "$LAST_MATCH_LINE" 300
  else
    snap no-typed-entry
  fi
  wait_idle 150; snap after-typed-compact
  mark turn3; ask q-claudemd "What is the CLAUDE.md codeword?" 120
  mark turn4; ask q-skill "What is the skill codeword? Don't run the skill again; answer from what you know." 120
  finish
)

l6
exit $?
