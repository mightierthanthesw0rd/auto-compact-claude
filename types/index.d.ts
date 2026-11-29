declare module 'claude-code' {
  interface PluginState {
    'auto-compact': {
      banner: string | null
      memoryNotices: { file: string; rule: string }[]
    }
  }
}
