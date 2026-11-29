# Transcript row shapes (host build 2.1.332)

Keys and nesting only, no text. Taken from one interactive first run, 2026-11-29. Types: `string`, `number`, `bool`, `null`; `[x]` is an array of x. Rows common to all kinds also carry `uuid`, `parentUuid`, `timestamp`, `isSidechain`, `sessionId`, `cwd`, `version`, `gitBranch`, `userType`, `entrypoint`, `dataFlowOn`, and from the second prompt on `slug`. Find a row by its `type` (and `subtype`, `attachment.type`, `origin.kind`), not by position. Other row types in the file (`mode`, `last-prompt`, `ai-title`, `api-request*`, `queue-operation`, `file-history-snapshot`, `data-flow-records` and others) have no `message` and are skipped.

## 1. The user's typed message

`type: "user"`, `origin: {kind: "human"}`, `promptSource: string`, `turnOrigin: string`.

```
{type, message: {role: "user", content: string}, origin: {kind}, promptId, promptSource,
 permissionMode, turnOrigin, turnPromptId, turnPosition: {promptIndex, turnIndex}}
```

`content` is a plain string. No `isMeta`, no `pluginPrompt`.

## 2. The plugin's ask (sent with `$.prompt.submit`)

`type: "user"`, `origin: {kind: "plugin", name: string}`.

```
{type, message: {role: "user", content: string}, origin: {kind, name}, pluginPrompt: {name, text},
 promptId, promptSource, permissionMode, sentAtMs: number, promptRewritten: bool,
 queuePriority: string, turnOrigin, turnPromptId, turnPosition: {promptIndex, turnIndex}}
```

Differences from a typed message: `origin.kind` is `"plugin"` and has `name`; extra `pluginPrompt {name, text}` (the plugin's own text, unwrapped), `sentAtMs`, `promptRewritten`, `queuePriority`. `message.content` is the plugin text inside a host frame beginning "The <name> plugin sent a message". Not `isMeta`. The row is preceded by two rows `{type: "queue-operation", operation: "enqueue"|"dequeue", timestamp, sessionId}`.

## 3. The assistant text row

`type: "assistant"`, `message.content` is an array whose items have `type: "text"`.

```
{type, message: {model, id, type: "message", role: "assistant", content: [{type: "text", text}],
 stop_reason, stop_sequence, usage: {input_tokens, output_tokens, cache_read_input_tokens,
 cache_creation_input_tokens, ...}}, requestId, requestedModel, madeBy, effort, perTurnEffort,
 session_id, apiBlockIndex}
```

Other assistant rows differ only in the content item: `{type: "tool_use", id, name, input, caller}` or `{type: "thinking", ...}`. One API reply can span several rows (thinking, then text). `stop_reason` is `"end_turn"` on the last. A plugin skill's row adds `attributionSkill`, `attributionPlugin`.

## 4. SessionStart hook output after compaction

Three-row group after the summary row, all `type: "attachment"`. The compact one is told by `attachment.hookName`:

```
hook_success:            {type: "attachment", attachment: {type: "hook_success", hookName: "SessionStart:compact",
                          hookEvent: "SessionStart", toolUseID, command, content: string, stdout: string,
                          stderr: string, exitCode: number, durationMs: number}}
hook_additional_context: {type: "attachment", attachment: {type: "hook_additional_context", hookName: "SessionStart",
                          hookEvent: "SessionStart", toolUseID, content: [string], hookKinds: [string]},
                          rendered: [{content: string}], renderedRole: string}
```

There is one `hook_success` row per command hook (each with its own `command`), and one `hook_additional_context` row whose `content` has one string per hook that returned context. The plugin's own text is the entry whose `hookKinds` entry begins `PluginHookText` (`hookKinds` lines up with `content` by index). The `startup` hook rows have the same shapes with `hookName: "SessionStart:startup"`.

## 5. The compact boundary and summary

```
boundary: {type: "system", subtype: "compact_boundary", content: string, level: string, isMeta: bool,
           logicalParentUuid: string, parentUuid: null,
           compactMetadata: {trigger: string, preTokens: number, postTokens: number, durationMs: number,
             preCompactOrganizations: [string], preCompactOrganizationsCoverStart: bool,
             preservedSegment: {headUuid, anchorUuid, tailUuid},
             preservedMessages: {anchorUuid, uuids: [string], allUuids: [string]},
             cumulativeDroppedTokens: number}}
summary:  {type: "user", message: {role: "user", content: string}, isCompactSummary: true,
           isVisibleInTranscriptOnly: bool, promptId, turnPosition: {promptIndex, turnIndex}}
```

`trigger` was `"manual"` for a plugin-triggered compact. The summary row follows the boundary. After it come attachment rows with `attachment.type` of `compact_file_reference {filename, displayPath}`, `invoked_skills {skills: [{name, path, content}]}`, `deferred_tools_delta`, `agent_listing_delta`, `skill_listing`, `mcp_instructions_delta`, `environment`, `model`, then the hook rows of section 4.

## 6. Other rows seen

- Skill body: `{type: "user", isMeta: true, message: {role, content: [{type: "text", text}]}, sourceToolUseID, turnCompanion: bool}`.
- Tool result: `{type: "user", message: {role, content: [{type: "tool_result", ...}]}}`.
- Turn end: `{type: "system", subtype: "turn_duration", durationMs, messageCount, isMeta}`.
- Local command output: `{type: "system", subtype: "local_command", content, level, isMeta}`, and `{type: "user", message: {role, content: string}, rowSource: string}`, with `isMeta` on the caveat row.
