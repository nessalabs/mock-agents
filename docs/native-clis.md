# Mock native CLIs under the real adapters

## Intent

Saurav, 2026-12-07: replay "the real CLI under the real adapter". Nessa
launches Claude and Codex as a Node adapter (`claude-agent-acp`, `codex-acp`)
plus a native CLI that the adapter starts from `CLAUDE_CODE_EXECUTABLE` or
`CODEX_PATH`. The ACP mocks in this package replace both. This piece replaces
only the native CLI, so a test runs the real, pinned adapter and still controls
every turn from a fixture. That catches adapter changes, such as a new error
frame or a renamed config option, which an ACP-only mock hides.

## What the adapters send (observed)

Run against a logging stub, with a clean environment:

| Adapter | Starts | First frames |
| --- | --- | --- |
| `claude-agent-acp` 0.76.0 (Agent SDK 0.3.257) | `CLAUDE_CODE_EXECUTABLE auth status --json`, then `CLAUDE_CODE_EXECUTABLE --output-format stream-json --verbose --input-format stream-json --permission-prompt-tool stdio ... --session-id=<id>` | `control_request` `initialize` (hooks by callback id) |
| `codex-acp` 1.12.0 (Codex 0.154) | `CODEX_PATH app-server` (and `CODEX_PATH login status` through its `cli` passthrough) | JSON-RPC `initialize`, then `account/read` |

Codex's wire has a published schema (`codex app-server
generate-json-schema`, Apache-2.0); Claude's control protocol is described by
the Agent SDK's published TypeScript types.

## Design

- **One turn owner.** The native mocks drive the same session reducer
  (`src/engine/session.ts`, already explored exhaustively with negative
  controls). Only the framing differs: a native protocol maps its own events
  onto reducer events (Claude `interrupt` control request and Codex
  `turn/interrupt` are `cancel`; a `can_use_tool` answer or a Codex approval
  answer is `answer`), and a frame writer turns scenario steps into that
  protocol's messages. No new state machine.
- **Same commands.** `mock-claude` with `--input-format stream-json` speaks
  the Claude control protocol; `mock-codex app-server` speaks Codex's.
  `mock-claude auth status --json` and `mock-codex login status` already exist.
- **Recorded, not guessed.** Native frames are recorded by running the real
  native CLI against a fake model endpoint (no account needed): Codex with a
  custom model provider, Claude Code with `ANTHROPIC_BASE_URL` and an API key.
  The recordings are cleaned like the ACP ones and pinned to the native
  version the adapter pin bundles.

## Verification

1. **Differential test.** Each fixture runs twice: through the ACP mock
   directly, and through the real pinned adapter with the native mock under
   it. The ACP updates a client sees (kinds, text, tool status, stop reason,
   error codes) must be equal, ids aside. A negative control drops one native
   frame kind (for example the tool result) and must make it fail.
2. **Schema check (Codex).** Every frame the native mock writes validates
   against the generated app-server schema for the pinned version.
3. **Shape check (Claude).** Every message type the native mock writes has a
   recorded counterpart with the same keys.

## Steps

- [ ] N0 Recorder: real native CLI + fake model endpoint + the real adapter,
  writing native frames for the shipped fixtures (text, tool through MCP,
  permission allow and deny, cancel, usage limit).
- [ ] N1 `mock-codex app-server`, with the schema check and the differential
  test.
- [ ] N2 `mock-claude` stream-json control protocol, with the shape check and
  the differential test.
- [ ] N3 README: how to point an app's adapter at a native mock.
