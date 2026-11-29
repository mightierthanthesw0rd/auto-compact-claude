// Hand-written types for hooks/lib/inject-format.mjs (its JSDoc is the source). Keep in step with that file: tsc does not check one against the other.
declare module '*/inject-format.mjs' {
  export const INJECT_BUDGET_CHARS: number
  export const NO_HANDOFF_NOTE: string
  export function buildInjection(files: { name: 'session-rules.md' | 'handoff.md'; path: string; mtimeMs: number }[], missingHandoff: string | undefined): string
  export function findHandoffPath(transcriptText: string): string | null
  export function errorNote(err: unknown): string
  export function injectionFor(input: { source: string; agent_id?: string; transcript_path: string },
    io: { readText: (p: string) => string; exists: (p: string) => boolean; mtimeMs: (p: string) => number }): string | null
}
