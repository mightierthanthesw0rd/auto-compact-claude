// Minimal ambient types for `bun:test` so `tsc -p .` typechecks tests/ without
// pulling `@types/bun` or `node_modules` into this zero-dependency plugin repo.

declare module 'bun:test' {
  export function describe(label: string, fn: () => void): void
  export function test(label: string, fn: () => void | Promise<void>): void
  export function it(label: string, fn: () => void | Promise<void>): void
  export function beforeEach(fn: () => void | Promise<void>): void
  export function afterEach(fn: () => void | Promise<void>): void
  export function beforeAll(fn: () => void | Promise<void>): void
  export function afterAll(fn: () => void | Promise<void>): void

  export interface Matchers<T> {
    readonly not: Matchers<T>
    toBe(expected: unknown): void
    toEqual(expected: unknown): void
    toStrictEqual(expected: unknown): void
    toBeNull(): void
    toBeUndefined(): void
    toBeDefined(): void
    toBeTruthy(): void
    toBeFalsy(): void
    toContain(expected: unknown): void
    toMatch(expected: string | RegExp): void
    toHaveLength(expected: number): void
    toBeGreaterThan(expected: number): void
    toBeGreaterThanOrEqual(expected: number): void
    toBeLessThan(expected: number): void
    toBeLessThanOrEqual(expected: number): void
    toThrow(expected?: string | RegExp | Error): void
    toMatchObject(expected: object): void
    toStartWith(expected: string): void
    toEndWith(expected: string): void
    readonly rejects: Matchers<Promise<unknown>>
    readonly resolves: Matchers<Promise<unknown>>
  }

  export const mock: {
    module(specifier: string, factory: () => Record<string, unknown>): void
  }

  export function expect<T>(actual: T): Matchers<T>
}
