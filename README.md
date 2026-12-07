# mock-agents

Mock coding agents that behave like the real ones, for testing apps that drive
agents over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP).

Each mock is a real process with the same commands as the agent it stands in
for. It answers the ACP handshake with frames recorded from that agent's
adapter, reads its sign-in state from the same folder the real agent uses, and
plays turns from a fixture file: streamed text, tool calls through real MCP
servers, real shell commands, permission requests, file edits, cancels, and
each agent's own error frames.

`mock-claude` and `mock-codex` also take messages sent into a running turn
(`_session/steering`) the way each adapter does: both join a running turn,
Claude answers `promptRequired` when no turn runs while Codex starts a turn of
its own, and Claude holds a message sent during a review, running it after a
cancel. The rules and how they are checked are in
[docs/session-state.md](docs/session-state.md#steering).

This project is not affiliated with Anthropic, OpenAI, Amazon, the OpenCode
project or Google. Agent names identify which program a mock stands in for.

## TypeScript fixtures

Each fixture has a private workspace, a FIFO of user turns, and a launch
descriptor for an ACP client. Queue the steps before or after starting the
client. One accepted prompt consumes one turn. An unexpected prompt reports
the prompt text and exhausted queue. Node 22 supports explicit cleanup with
`try/finally`. TypeScript can also compile the `await using` examples below.

```ts
import { Agent, AgentError, createAgent, fail, reply } from "@nessalabs/mock-agents"

await using agent = await createAgent(Agent.Kiro)
agent.next(fail(AgentError.UsageLimit))
agent.next(reply("Ready again"))

// Launch agent.launch.command with agent.launch.args in agent.launch.cwd.
// Send both prompts over ACP. Kiro's first error contains actions: ["viewUsage"].
```

Use `callTool(name, args, { requireApproval: true })` to exercise approval
through the app. In its ACP permission handler, pass the offered options to
`approvalOption(options, ApprovalChoice.AllowOnce)` and return the selected
`optionId`. The fixture also supports repeat grants and denial according to
the profile. OpenCode uses separate MCP registrations for its default policy
and explicit ask rule. Codex CLI selects its native interactive approval mode
for a guarded turn and restores the previous mode when the turn settles.

```ts
import { Agent, AgentMode, callTool, createAgent, reply } from "@nessalabs/mock-agents"

await using agent = await createAgent(Agent.Claude, { mode: AgentMode.Mock })
const lookup = agent.tools.hold("lookup")
agent.next(callTool("lookup", { query: "first" }, { requireApproval: true }))
agent.next(reply("Recovered"))

// Start the app and send its first prompt. Let the app answer the approval.
const call = await lookup.called()
await call.growMemory({ stepMiB: 8, everyMs: 50, upToMiB: 64 }).waitForMiB(24)
// Have the app stop the turn and wait for its ACP result.
await call.sendLateResult("stale lookup result")
// Send the second prompt. Assert its text and chat state in the app's test.
```

`lookup.called()` returns the next invocation once, with its ACP tool ID
and arguments. `lookup.calls` retains the history. `call.resolve(text)`
finishes a live MCP request. `agent.tools.server` is its ACP MCP descriptor.
The launch helper registers it if the app supplies no fixture server.
`agent.tools.notifications` records actual MCP notifications. For an agent
that forwards cancellation, `waitForCancellation(call.toolCallId)` waits for
that observation independently of ACP settlement.

Memory growth and late updates require mock mode. Growth touches and counts
fixture-owned buffers in the agent process. Concurrent calls share a 256 MiB
reservation limit. Completion, cancellation, and shutdown release the
allocation. A cancelled invocation can send one late update using its original
IDs, including while another invocation of the same tool is active.

### Running a real CLI

Set `mode: AgentMode.Cli` and install the pinned command shown below. An
`executable: { command, args }` override selects a particular installation.
The fixture gives the process a fresh home, a loopback model service, and test
credentials. Kiro uses its local model catalog and deferred tool discovery.
Antigravity uses its Gemini API-key configuration.

| Agent | Pinned CLI and adapter |
| --- | --- |
| Claude | Claude Code 2.1.257 through claude-agent-acp 0.76.0 |
| Codex | Codex 0.154.0 through codex-acp 1.12.0 |
| OpenCode | opencode 1.18.31 |
| Kiro | kiro-cli 3.8.0 |
| Antigravity | agy 1.5.25 |

`agent.next(...steps)` scripts the entire prompt, including tool follow-ups
and internal retries. A terminal quota stays active until ACP settles that
prompt. Use `hang()` to hold a turn or `crash({ exitCode: 17 })` to lose the
agent process. CLI fixtures accept one active prompt per fixture. Create
independent fixtures for concurrent CLI conversations.

Use `agent.model.next(step)` to script each outbound model request separately.
For example, queue `fail(AgentError.Throttled)` then `reply("Recovered")`
and send one OpenCode prompt. Inspect `agent.model.calls` for the HTTP requests,
including background traffic marked with `background: true`. Kiro marks its
prerequisite tool discovery with `fixtureSetup: "tool-discovery"` and consumes
the scripted tool response on the subsequent execution request. A fixture
accepts one scripting level. Codex supports the verified usage-limit outcome.
Queueing the unverified Codex transient-throttle outcome raises a diagnostic.

### HTTP and SDK tests

```ts
import { mockApi, ModelApi, reply } from "@nessalabs/mock-agents"

await using api = await mockApi()
const lookup = api.post("/lookup")
lookup.next({ status: 429, headers: { "Retry-After": "0" } })
lookup.next({ json: { answer: "found" } })
// Point the caller at api.url and inspect lookup.calls afterwards.

await using model = await mockApi({ format: ModelApi.OpenAIChatCompletions })
model.next(reply("hel", "lo"))
// Pass model.baseURL to the OpenAI SDK. Each argument is one streaming chunk.
```

Routes accept `status`, `headers`, `json`, `body`, `chunks`, `delayMs`,
and `disconnect`. Use `api.route(method, path)` for other methods. Model
fixtures support OpenAI Responses, OpenAI Chat Completions, Anthropic Messages
and Gemini GenerateContent. Each format supports streaming, tool use, a
follow-up carrying the tool result, and a provider-specific HTTP error.

Run `npm test` for the default suite, including the pinned Claude and Codex CLIs. To select the CLI comparisons, set
`FIXTURE_CLI` to a comma-separated list, for example
`FIXTURE_CLI=claude,codex npm run test:cli`. The full five-agent suite includes
a persistent Gemini quota case that can take several minutes.

## Commands

| Command | Stands in for | Sign-in commands | Account folder |
| --- | --- | --- | --- |
| `mock-claude` | `claude-agent-acp` 0.76.0 and `claude` | `auth status`, `auth login`, `auth logout` | `CLAUDE_CONFIG_DIR` (default `~/.claude`) |
| `mock-codex` | `codex-acp` 1.12.0 and `codex` | `login`, `login status`, `logout` | `CODEX_HOME` (default `~/.codex`) |
| `mock-opencode` | `opencode acp` 1.18.31 | none (API key) | none |
| `mock-kiro` | `kiro-cli acp` 3.8.0 | none (API key) | none |
| `mock-agy` | `agy acp` 1.5.25 (Antigravity) | `acp --login`; `-p "/usage" --output-format json` reads quota; ACP `logout` signs out | `HOME` (a mock file in `~/.antigravity-mock/`; the real login is a keychain item found through `HOME`) |

```sh
npm install -g @nessalabs/mock-agents

CLAUDE_CONFIG_DIR=/tmp/work mock-claude auth login --account work@example.com
CLAUDE_CONFIG_DIR=/tmp/work mock-claude auth status
CLAUDE_CONFIG_DIR=/tmp/work mock-claude acp --scenario fixtures/tour.json
```

`acp` serves ACP on stdin and stdout. Its options:

- `--scenario <file>`: the turns to play (default: one reply, "Mock reply.").
- `--control <dir>`: a folder whose files change behaviour while the process
  runs (see below).
- `--assume-signed-in`: skip the account folder and act signed in.

Login options: `--account <name>`, `--expires-in <seconds>` (negative for an
already expired login, written `--expires-in=-1`), `--limited` (every turn hits
the usage limit), `--api-key`. A mock never replaces or removes a login file it
did not write.

## Under the real adapter

Claude and Codex ship as a Node adapter plus a native CLI that the adapter
starts. `mock-claude` and `mock-codex` can stand in for the native CLI alone,
so your app runs the real, pinned adapter and the mock still plays every turn:

```sh
# Codex: codex-acp starts `$CODEX_PATH app-server`
CODEX_PATH=$(which mock-codex) MOCK_AGENTS_SCENARIO=fixtures/tour.json codex-acp

# Claude: claude-agent-acp starts `$CLAUDE_CODE_EXECUTABLE --output-format stream-json ...`
CLAUDE_CODE_EXECUTABLE=$(which mock-claude) MOCK_AGENTS_SCENARIO=fixtures/tour.json claude-agent-acp
```

The adapter passes no options through, so the native mocks read environment
variables: `MOCK_AGENTS_SCENARIO` (a scenario file), `MOCK_AGENTS_CONTROL` (a
control folder) and `MOCK_AGENTS_ASSUME_SIGNED_IN=1`. Sign in first with
`mock-codex login` or `mock-claude auth login` in the same `CODEX_HOME` or
`CLAUDE_CONFIG_DIR`.

How it is checked: the same scenarios run through the ACP mock directly and
through the real adapter over the native mock, and what a client sees must
match; every frame `mock-codex app-server` sends must fit the schema the
pinned Codex generates; and `mock-claude` must look the same to
`claude-agent-acp` as the real Claude Code does when that talks to a local
fake model. See [docs/native-clis.md](docs/native-clis.md).

## Fidelity

| Agent | `initialize` | `session/new` | Errors |
| --- | --- | --- | --- |
| Claude | recorded | recorded | expired login: `-32603` with `errorKind: "authentication_failed"`; usage limit: `-32603` with `errorKind: "rate_limit"`; both also sent as message text, as the adapter does |
| Codex | recorded | approximate (needs a signed-in recording) | signed out: `-32000`; expired: `-32603` with `codexErrorInfo: "unauthorized"`; limit: `codexErrorInfo: "usageLimitExceeded"`; both also sent as message text, as the adapter does |
| OpenCode, Kiro | approximate | approximate | `-32000` |
| Antigravity | approximate (from notes on a 1.5.25 recording) | approximate: config options `model`, `thought_level`, `mode`, tier in `_meta.antigravity.tier` | signed out: `-32000`; limit: `429` (not yet recorded); `auth/status` and `quota/read` answer `-32601` as the real one does |

Recordings live in `recordings/`, cleaned of session ids and local paths.

## Scenarios

A scenario is a list of turns. A turn answers the first prompt whose text
contains its `when`; one turn without `when` answers every other prompt.

```json
{
  "turns": [
    { "when": "edit", "steps": [
      { "do": "permission", "title": "Write NOTES.md", "kind": "edit",
        "allow": [{ "do": "edit", "path": "NOTES.md", "newText": "# Notes\n" }],
        "deny": [{ "do": "text", "chunks": ["Left it alone."] }] },
      { "do": "end" } ] },
    { "steps": [{ "do": "text", "chunks": ["Mock reply."] }, { "do": "end" }] }
  ]
}
```

| Step | What it does |
| --- | --- |
| `text` | `agent_message_chunk` per chunk, one message id; `delayMs` waits between chunks, not before the first |
| `thought` | `agent_thought_chunk` per chunk |
| `plan` | a `plan` update with `entries` |
| `tool` | a tool call, `in_progress`, then `completed` (or `status`); with `call: { server, tool, arguments }` it really calls that MCP server from the session's `mcpServers` (stdio, streamable `http` or legacy `sse`) |
| `permission` | announces a call and sends `session/request_permission`; runs `allow`, `deny` or `cancelled` steps by the answer; asks nothing in the agent's full-access mode |
| `edit` | writes `newText` to `path` inside the session folder and reports a diff |
| `run` | runs `script` with `/bin/sh` in the session folder as an `execute` tool call |
| `pause` | waits `ms`, or stops at a cancel |
| `wait-cancel` | waits for `session/cancel` |
| `fail` | fails the prompt with `-32603` and `message` |
| `usage-limit`, `auth-required`, `sign-in-expired` | fails the prompt with the agent's own frame |
| `end` | ends the turn (`stopReason`, `usage`) |
| `crash` | exits the process with `code` |
| `hang` | never answers until cancelled |

A scenario is checked when it loads: an unknown step or field, or a field
of the wrong type, stops the process before it serves anything. A bad
`next-turn.json` fails only the prompt that reads it, with `-32603`.

Tool `call` steps reach the session's MCP servers over stdio, streamable HTTP
(JSON or event-stream answers, `Mcp-Session-Id` kept, `DELETE` on close) and
legacy SSE (the `endpoint` event names where to post), with the headers the
client gave. A server that cannot start or be reached fails that tool call; a
cancel stops a call that is still waiting.

## Control folder

With `--control <dir>`:

- `session-new`: while it exists, `session/new` answers `-32000`
  Authentication required.
- `session-resume`: while it exists, `session/resume` fails with `-32603`.
- `model`: while it exists, setting the `model` config option fails.
- `next-turn.json`: one turn (`{ "steps": [...] }`) the next prompt plays
  instead of the scenario; the file is removed when it is used.

The files Nessa's evaluation suite adds to this folder, and the
`capabilities/` manifests, are in [docs/eval-seam.md](docs/eval-seam.md).

## Using it from code

```ts
import { mockAgent } from "@nessalabs/mock-agents"

const { command, args } = mockAgent("claude", { scenario: "turns.json", assumeSignedIn: true })
```

Point an ACP client at `command` and `args` in place of the real agent. In
Nessa that is the agent's runtime override in `config.json`:

```json
{ "agents": { "runtimes": { "claude": {
  "command": "/usr/local/bin/mock-claude", "args": ["acp", "--scenario", "/path/turns.json"],
  "model": "default", "toolsEnabled": true } } } }
```

## How it works

Every session's state belongs to one reducer, documented with its rules and
checks in [docs/session-state.md](docs/session-state.md).

## Development

```sh
npm ci
npm test
```
