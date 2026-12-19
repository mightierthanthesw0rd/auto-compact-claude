// Minimal ambient types for the Node and Bun APIs this repo uses, so `tsc -p .` typechecks
// the adapters and tests without `@types/node`, `@types/bun` or any `node_modules` in this
// zero-dependency plugin repo. Only what the code calls is declared; add to it when a new
// call needs it.

declare module 'node:fs' {
  export function appendFileSync(path: string, data: string): void
  export function existsSync(path: string): boolean
  export function mkdirSync(path: string, options?: { recursive?: boolean }): string | undefined
  export function mkdtempSync(prefix: string): string
  export function readdirSync(path: string): string[]
  export function readFileSync(path: string | URL, encoding: 'utf8'): string
  export function realpathSync(path: string): string
  export function renameSync(from: string, to: string): void
  export function symlinkSync(target: string, path: string): void
  export function rmSync(path: string, options?: { force?: boolean; recursive?: boolean }): void
  export function writeFileSync(path: string, data: string): void
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function join(...parts: string[]): string
}

declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { cwd?: string; timeout?: number },
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ): unknown
}

declare const process: {
  env: Record<string, string | undefined>
}

declare const console: {
  log(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

declare function setTimeout(callback: () => void, ms?: number): unknown
declare function clearTimeout(handle: unknown): void

interface ImportMeta {
  // Bun: the directory of the current file.
  readonly dir: string
  readonly url: string
}
