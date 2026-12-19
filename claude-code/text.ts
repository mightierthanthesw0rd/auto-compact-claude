// Claude-Code-specific text handed to the host-neutral code in core/. No host imports,
// so tests can load it without the 'claude-code' module.

// The name the handoff prompt uses for the host's instructions file.
export const INSTRUCTIONS_FILE = 'CLAUDE.md'

// The closing line of /auto-compact:thresholds: how to change an option in Claude Code.
export const CHANGE_VALUE_HINT =
  'To change a value, run /config and search for "auto-compact". A change reloads the plugin in every open session: it resumes a paused auto-compact and clears the loop guard, any not-now wait and a running countdown.'
