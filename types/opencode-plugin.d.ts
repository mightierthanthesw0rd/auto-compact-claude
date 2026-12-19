// The host supplies `@opencode/plugin` at load time; it is not installed in this repo.
// Only the call opencode/server.ts makes is declared.

declare module '@opencode/plugin' {
  export const Plugin: {
    define(plugin: {
      id: string
      setup: (ctx: any) => Promise<(() => Promise<void>) | void> | (() => Promise<void>) | void
    }): unknown
  }
}
