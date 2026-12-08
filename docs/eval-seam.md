# Eval seam

Nessa's evaluation suite runs mock-agents as its one stand-in agent. This page
is the contract between the two: the capability manifest, the control folder,
and which part of this repository each line of work owns.

## Owners

| Folder | Owner | Holds |
| --- | --- | --- |
| `src/eval/` | E2a | the capability names and manifest, the control folder files and their line types |
| `src/engine/`, `src/fixtures/`, `src/profiles/`, `fixtures/` | E2a | scripted-agent behaviour, scenarios and agent profiles |
| `src/model/` | E2b | the model client and everything about model calls: credentials, API-key turns, adversarial behaviour |
| `ModelPort` and its wiring: `ModelPort` and the model-turn bookkeeping in `src/engine/turns.ts`, `modelEndpoint`/`launchedModel`/`modelHost` in `src/engine/agent.ts`, and the lines in `src/native/*` that call them | shared, E2b leads | how a session gets its model endpoint and how a turn uses it |

A change in one owner's folders does not edit a file in the other's, except
the shared model-port wiring, which either may change and both review. Each
reads the other's exported types; neither copies them.

## Capability manifest

`capabilities/eval.json` (E2a) and `capabilities/model.json` (E2b) at the
package root list the capabilities this commit provides, each as
`{"capabilities": [...]}`; Nessa reads their union. Each owner edits only its
own file, so the two never conflict. The names come from Nessa's
capability registry; `KNOWN_CAPABILITIES` in `src/eval/capabilities.ts` holds
the ones mock-agents can provide; `EVAL_CAPABILITIES` (`src/eval/capabilities.ts`)
and `MODEL_CAPABILITIES` (`src/model/capabilities.ts`) the ones each owner
provides now.

A capability is listed only when it works and a test in this repository
proves it. The pull request that makes it work adds it to
its owner's list and manifest together;
`test/capabilities.test.ts` fails when the two disagree or name an unknown
capability.

| Capability | Means | Provided |
| --- | --- | --- |
| `agent.mock` | the mocks over ACP | yes |
| `agent.mock.native` | the native mocks under the real adapters | yes |
| `agent.modelClient` | the mock calls a model with the credential its launch gave it | yes |
| `agent.apiKeyTurn` | team turns through the egress with an API key | yes |
| `agent.adversarial` | the mock acts as an attacker on request | no |
| `provider.fake` | the fake model provider (`fakeProvider`) | yes |

## Control folder

The folder named by `--control` or `MOCK_AGENTS_CONTROL`. File names and line
types are in `src/eval/control.ts`.

| File | Written by | Read by | What |
| --- | --- | --- | --- |
| `next-turn.json` | the check | the mock | the scenario for the next turn (read today) |
| `clock.jsonl` | the world | the mock | warps, one per line: `{"seq":3,"kind":"monotonic"\|"wall","byMs":60000}` |
| `faults.json` | the world | the mock | frame delay, crash, hang, adversarial behaviour |
| `calls.jsonl` | the mock | the check | every model request, one `ModelCallLine` each: `{"seq","process","path","credential","status","purpose","key"}`; `seq` counts per process (`process` is its pid), `purpose` is `turn`, `fallback`, `background`, `models` or `step`, `key` is a 12-character fingerprint, never the key |
| `frames.jsonl` | the mock | the check | every frame sent and received, with a sequence number |

`session-new`, `session-resume`, `model` and `mode-elsewhere` are switches,
each also nameable for one agent (`claude.session-new`): see the
[README](../README.md#control-folder). `faults.json` (frames, hang, crash)
is read at every ACP frame and `frames.jsonl` written at every one; the
`adversarial` key of `faults.json` and `clock.jsonl` have no behaviour yet.
`calls.jsonl` is written at every model request.

## Model port

The engine calls the model through `ModelPort` (`src/engine/turns.ts`):
`call` for a `model` step, `credential` for a `credential` step, `turn` at
the start of each turn of a credentialed session, `ended` once a turn that
opened the model has stopped or failed (not cancelled, and not when the next
turn has already started), and `close` when the session closes.

`modelEndpoint` (`src/engine/agent.ts`) decides once per session (once per
process for native `mock-codex`) whether there is a model endpoint: the
launch's credential (Claude: `apiKeyHelper` with `ANTHROPIC_BASE_URL`; Codex:
`$CODEX_HOME/config.toml` provider with `auth.command`) or a port passed as
`AgentOptions.model`. Only a credentialed launch waives the login check.
Without an endpoint a `model` or `credential` step fails the turn as having no
model endpoint. The turn's model is the model the session shows, the launch's
when the session shows none or Claude's `default`.

`turn` answers one of three ways: `{ usage }` plays the scenario and adds
that usage to the turn's; `{ failure }` fails the prompt, and a failure's
`said` text is sent as an agent message first (in place of the agent's own
text for that kind); `{ ended: { text } }` sends `text` as one agent
message and ends the turn `end_turn` with no usage, skipping the scenario,
as Codex does when its model call finally fails, and as codex-acp's title
turn does under native `mock-codex`.

How the client retries and fails, and what it reproduces of the real CLIs, is
in [model-client.md](model-client.md).
