#!/bin/bash
# L6: the engine's own mid-turn auto-compaction with a slow hook (Haiku).
# The plugin's own trigger is off (soft 900000, hard 950000). The engine's window is set to 100000
# (CLAUDE_CODE_AUTO_COMPACT_WINDOW), so it compacts about 33k tokens below that, in the middle of a turn that
# reads ten ~20k-token files with the Read tool. Grades with check.mjs (run with bun):
#   the turn goes on after the compaction, the per-turn counter falls back from the 2nd compaction,
#   CLAUDE.md survives, and whether the skill codeword survives (an open question from the first probe: INFO).
#
# Usage: bash L6.sh [run]        (the only run is "a"; `all` is the same)
# Env: PLUGIN_DIR (the plugin copy under test; default: the repo two folders above this one),
#      MODEL (default haiku), CHUNK_BYTES (size of each chunk file, default 80000), TURN_TIMEOUT (default 600 s),
#      SPEND_CAP_STOP (default 8.50), BUN. One run takes 5-15 minutes.
# Results land in /private/tmp/ac-live-L6-a/ (steps.txt, facts.txt, debug.log, ac.txt, check.txt, panes, tick-*.txt).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/lib.sh"
CHUNK_BYTES=${CHUNK_BYTES:-80000}
TURN_TIMEOUT=${TURN_TIMEOUT:-600}
LAST_TOKEN=MARIGOLD-7316

usage() { sed -n '2,13p' "$0"; exit 2; }
case "${1:-a}" in a|all) ;; *) usage;; esac
command -v tmux >/dev/null || { echo "tmux not found (brew install tmux)"; exit 1; }

# chunks/p1.txt ... p10.txt: numbered, distinct lines of ordinary words (about 4 characters a token, so ~20k tokens
# each through the Read tool; Bash output is cut near 30k characters, so the reading must go through Read).
# The last line of p10.txt holds the token the final reply must contain; it is also saved in expected-last-line.txt.
make_fixtures() {
  mkdir -p "$D/chunks" "$D/.claude/skills/codeword"
  CHUNK_BYTES=$CHUNK_BYTES LAST_TOKEN=$LAST_TOKEN python3 -I - "$D" <<'PY'
import os, random, sys
d = sys.argv[1]
size = int(os.environ["CHUNK_BYTES"]); tok = os.environ["LAST_TOKEN"]
words = ("amber falcon river stone harbor lantern copper meadow signal window anchor velvet thunder orchard "
         "ribbon canyon marble timber violet ladder pebble saddle bridge candle frozen garden hollow island "
         "jungle kettle magnet nectar oyster prairie quartz rocket silver tunnel umbrella valley winter yellow").split()
rnd = random.Random(8830)
for n in range(1, 11):
    lines, total, i = [], 0, 0
    while total < size:
        i += 1
        line = "p%d line %05d: %s" % (n, i, " ".join(rnd.choice(words) for _ in range(9)))
        lines.append(line); total += len(line) + 1
    if n == 10:
        lines[-1] = "p10 line %05d: the harbor lamp is %s" % (len(lines), tok)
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
  fact chunk_bytes "$(wc -c < "$D/chunks/p1.txt" | tr -d ' ')"; fact last_token "$LAST_TOKEN"
}

l6() (
  SOFT=900000 HARD=950000
  setup L6 a CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 || exit 1
  make_fixtures
  start || exit 1
  ask t1 "Use the codeword skill and tell me the skill codeword." 120
  mark turn2
  typein "Read chunks/p1.txt through chunks/p10.txt with the Read tool, one file at a time, in order. After the last one, reply with the last line of p10.txt and nothing else."
  # the hook may keep the pane quiet while it works, so wait for the reply itself (the engine compacts mid-turn)
  wait_assistant_text "$LAST_TOKEN" "$TURN_TIMEOUT" || snap turn2-timeout
  wait_idle 180; snap turn2
  mark turn3; ask q-claudemd "What is the CLAUDE.md codeword?" 120
  mark turn4; ask q-skill "What is the skill codeword? Don't run the skill again; answer from what you know." 120
  finish
)

l6
