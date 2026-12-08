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

A change in one owner's folders does not edit a file in the other's. Each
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
| `agent.modelClient` | the mock calls a model with the credential its launch gave it | no |
| `agent.apiKeyTurn` | team turns through the egress with an API key | no |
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
| `calls.jsonl` | the mock | the check | every model call: path, credential kind, status |
| `frames.jsonl` | the mock | the check | every frame sent and received, with a sequence number |

`session-new`, `session-resume`, `model` and `mode-elsewhere` are switches,
each also nameable for one agent (`claude.session-new`): see the
[README](../README.md#control-folder). `faults.json` (frames, hang, crash)
is read at every ACP frame and `frames.jsonl` written at every one; the
`adversarial` key of `faults.json`, `calls.jsonl` and `clock.jsonl` have no
behaviour yet.

## Model port

The engine calls the model through `ModelPort` (`src/engine/turns.ts`):
`call` for a `model` step, `credential` for a `credential` step, and an
optional `turn` at the start of each turn of a credentialed session. The
port is `AgentOptions.model`; `src/model/` (E2b) implements it from the
credential the launch gave and sets it, and without it a `model` or
`credential` step fails the turn as having no model endpoint.

`turn` answers one of three ways: `{ usage }` plays the scenario and adds
that usage to the turn's; `{ failure }` fails the prompt, and a failure's
`said` text is sent as an agent message first (in place of the agent's own
text for that kind); `{ ended: { text } }` sends `text` as one agent
message and ends the turn `end_turn` with no usage, skipping the scenario,
as Codex does when its model call finally fails.
