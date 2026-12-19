// Structural types for the slice of the OpenCode plugin API this adapter uses.
//
// The real types come from `@opencode/plugin`, which the host injects at load time and
// which is not installed in this repo. These interfaces describe only what the adapter
// touches, so the unit tests can pass a fake context and the adapter stays checked
// against the shapes seen in the 2.5.1 and 2.6.4 probes.

export interface ModelRef {
  id: string
  providerID: string
  variant?: string
}

export interface TokenUsage {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

// One tool result or tool error body, as the session context stores it.
export interface ToolContentPart {
  type: string
  text?: string
  uri?: string
  name?: string
}

export interface ToolState {
  status: string
  input?: unknown
  content?: ToolContentPart[]
  error?: unknown
}

export interface AssistantPart {
  type: 'text' | 'reasoning' | 'tool' | string
  text?: string
  id?: string
  name?: string
  state?: ToolState
}

// A message from `ctx.session.context()` (the Session.Message.Info union, loosely).
export interface SessionMsg {
  id?: string
  type: string
  status?: string
  text?: string
  summary?: string
  description?: string
  content?: AssistantPart[]
  tokens?: TokenUsage
  finish?: string
  command?: string
  output?: { output?: string }
}

export interface SessionInfo {
  id: string
  parentID?: string
  title?: string
  model?: ModelRef
  location?: { directory?: string; workspaceID?: string }
}

// A model message as the `compaction` hook sees it (the AI message shape).
export interface HookPart {
  type: string
  text?: string
  id?: string
  name?: string
  input?: unknown
  result?: { type: string; value?: unknown }
}

export interface HookMessage {
  role: string
  content: ReadonlyArray<HookPart> | string
}

export interface Registration {
  dispose: () => Promise<void>
}

export interface CompactionHookEvent {
  readonly sessionID: string
  readonly model: ModelRef
  readonly messages: ReadonlyArray<HookMessage>
  result?: { summary: string }
}

export interface StepHookEvent {
  readonly sessionID: string
  readonly first: boolean
}

export interface IdleHookEvent {
  readonly sessionID: string
  readonly background: ReadonlyArray<unknown>
}

export interface ModelRequestHookEvent {
  readonly sessionID: string
  readonly kind: 'primary' | 'compaction' | 'title' | 'generate' | string
  readonly model: ModelRef
}

export interface PromptHookEvent {
  readonly sessionID: string
}

export interface PluginEvent {
  type: string
  data?: Record<string, any>
}

export interface CommandInvocation {
  readonly sessionID: string
  readonly prompt?: unknown
  readonly delivery?: string
}

export interface CommandEditor {
  add(definition: {
    name: string
    description?: string
    execute: (input: CommandInvocation) => Promise<void>
  }): void
}

export interface PluginContext {
  readonly app: { version?: string; name?: string }
  readonly location: { directory: string; workspaceID?: string; project?: { id?: string; directory?: string } }
  readonly options: Readonly<Record<string, unknown>> | undefined
  readonly event: {
    subscribe: (options?: { types?: readonly string[]; signal?: AbortSignal }) => AsyncIterable<PluginEvent>
  }
  readonly storage: {
    get: (key: string) => Promise<unknown>
    set: (key: string, value: any) => Promise<void>
    remove: (key: string) => Promise<void>
  }
  readonly command: { transform: (cb: (editor: CommandEditor) => void) => Promise<Registration> }
  readonly experimental: {
    generate: { text: (input: { prompt: string; model?: ModelRef }) => Promise<{ text: string }> }
  }
  readonly session: {
    get: (input: { sessionID: string }) => Promise<SessionInfo>
    context: (input: { sessionID: string }) => Promise<SessionMsg[] | { data: SessionMsg[] }>
    // The admitted inbox item. When a compaction was already pending, that existing item comes
    // back (with its own delivery mode), not a new one.
    compact: (input: { sessionID: string; delivery?: 'steer' | 'queue' }) => Promise<{ id: string; delivery?: string }>
    synthetic: (input: {
      sessionID: string
      text: string
      description?: string
      resume?: boolean
    }) => Promise<unknown>
    instructions: {
      entry: {
        put: (input: { sessionID: string; key: string; value: string }) => Promise<unknown>
        // 2.6.4 has it (`session.instructions.entry.remove`); absent or failing on older hosts.
        remove?: (input: { sessionID: string; key: string }) => Promise<unknown>
      }
    }
    hook: (name: string, callback: (input: any) => Promise<void> | void) => Promise<Registration>
  }
}
