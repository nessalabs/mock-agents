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
- **Recorded or checked live, not guessed.** Codex frames are recorded by
  running the real `codex` against a fake model endpoint (no account needed)
  and pinned to the version the adapter bundles. Claude Code is run the same
  way (`ANTHROPIC_BASE_URL` and an API key) inside the test, not recorded.

## Verification

1. **Differential test** (`test/native.test.ts`). The tour fixture, an expired
   login and an MCP tool run twice per agent: through the ACP mock directly,
   and through the real pinned adapter with the native mock under it. What a
   client sees (message and thought text, each tool's final status, stop
   reason or error code, message and data, auth status) must be equal. A
   negative control plays a changed scenario on one route and must differ.
2. **Schema check (Codex).** Every frame `mock-codex app-server` writes, over
   a run that covers text, thought, plan, command, MCP tool, approval allow and
   deny, cancel, usage limit and expired login, validates against the schema
   the pinned `codex` generates at test time. A negative control (a command
   item with a status Codex never sends) must fail it.
3. **Live check (Claude).** Claude Code's binary is not ours to redistribute,
   so nothing recorded from it is committed. Instead the test runs the real
   binary from the pinned Agent SDK against a local fake model and compares
   what `claude-agent-acp` reports with the same turns played by `mock-claude`.
   It skips where the SDK's platform package is missing.

What the differential test found and fixed in the ACP mocks and the native
mocks:

- Codex and Claude failures carry the adapter's real message and data and are
  also sent as message text.
- A permission item completes or is declined once answered. Rejecting a Codex
  file change cancels the turn, because `codex-acp` offers only "cancel" as
  the reject option there.
- Auth status shapes match what each adapter reports.
- Claude's adapter cancels queued prompts on `session/cancel`, while the
  Claude CLI keeps them, reports them in `still_queued` and runs them. The
  adapter still forwards that run's updates, so a client sees a cancelled
  prompt's text and tools arrive during its next prompt. The real Claude Code
  does the same (checked with the live setup); the queued-cancel test compares
  stop reasons only for that reason. The Codex ACP mock keeps queued prompts;
  that is not yet checked (see Open below). The session reducer now takes a queue policy (`refuse`, `keep`,
  `cancel-all`), model-checked with two more negative controls. The interrupt
  receipt comes from the cancel transition itself, and a queued prompt that
  never started ends as `discarded` with no result.
- Claude Code replays a queued prompt when it starts, not when it arrives, and
  reports each prompt's fate with `command_lifecycle` frames; an API message
  stays open across text blocks and closes at a tool call or the turn's end.
- Claude's PostToolUse hook follows the tool result, and a Write over an
  existing file carries its patch, so the adapter shows the real diff.
- Codex shows MCP tool calls as `execute`, edits as `fileChange` items with a
  unified diff for updates, and file-change approvals through
  `item/fileChange/requestApproval`.

The tool comparison covers each tool's final status, kind and diffs; a second
negative control changes an edit's text and makes a tool fail. For Claude and
Codex the adapter decides a tool's kind, so a scenario's `kind` applies only to
the other agents.

Two waits in the native mocks stand in for work the real CLIs do: 20 ms before
Claude's PostToolUse hook and 50 ms between a Codex `fileChange` starting and
the file being written. Both adapters read state asynchronously at those
points.

Open: a second Codex prompt sent while a turn runs. The real app-server
answers `turn/start` with the running turn's id (recorded in `busy.jsonl`),
and the mock does the same; `codex-acp` then never answers the first ACP
prompt. That test is skipped until it is checked against a real turn.

Not modelled yet: the real CLIs ask before a Bash or MCP tool in their default
mode, and one item is both asked and run; a scenario's `permission` step is a
separate item from the `run` or `tool` step it guards.

## Steps

- [x] N0 Recorder: real `codex` + fake Responses endpoint + the real adapter
  (`scripts/record-native/`); Claude is checked live instead (above).
- [x] N1 `mock-codex app-server`, with the schema check and the differential
  test.
- [x] N2 `mock-claude` stream-json control protocol, with the live check and
  the differential test.
- [x] N3 README: how to point an app's adapter at a native mock.
