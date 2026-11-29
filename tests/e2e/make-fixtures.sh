#!/usr/bin/env bash
# Builds the manual end-to-end fixture folder and prints the command to run the plugin in it.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
# Optional: $1 = destination folder, $2 = model (adds --model to the printed command).
DEST="${1:-/private/tmp/auto-compact-e2e}"
MODEL="${2:-}"

mkdir -p "$DEST/.claude"

# Twelve filler Markdown documents of about 20 KB each (100 paragraphs of ~200 bytes).
for doc in $(seq -w 1 12); do
  {
    echo "# Filler document $doc"
    echo
    for p in $(seq 1 100); do
      printf 'Section %s.%s: filler text for the auto-compact end-to-end fixture. Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua, ut enim ad minim veniam.\n\n' "$doc" "$p"
    done
  } > "$DEST/doc-$doc.md"
done

cp "$SCRIPT_DIR/settings.json" "$DEST/.claude/settings.json"

echo "Fixtures ready in $DEST. Run this command yourself (not run by this script):"
echo "cd $DEST && claude --plugin-dir $REPO_ROOT --debug-file $DEST/debug.log --settings $DEST/.claude/settings.json${MODEL:+ --model $MODEL}"
