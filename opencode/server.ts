// The plugin's server entry. OpenCode loads this file when the plugin folder is listed in
// the config's `plugins` (a folder without a package.json uses `server.ts`, else `index.ts`).
// `@opencode/plugin` is supplied by the host at load time. The logic lives in plugin.ts so
// the unit tests can run it without that package.

import { Plugin } from '@opencode/plugin'

import { PLUGIN_ID, setup } from './plugin'

export default Plugin.define({
  id: PLUGIN_ID,
  setup: (ctx: any) => setup(ctx),
})
