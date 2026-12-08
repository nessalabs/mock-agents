# Model client: API-key turns

## Intent

Saurav, 2026-12-07: Nessa's team chats run Claude and Codex with an API key
that Nessa's egress hands out through a credential helper, and the evaluation
suite needs a mock of those turns ("mock capability for enterprise API-key
turns: apiKeyHelper/token helper, in-process egress, provider"). The mock must
call the model the way the real CLI does, with the credential the launch gave
it, so a check sees what the egress really receives: the same paths, the same
credential on every request, the same retries and the same final frames.

## What the adapters hand the CLI (recorded)

`scripts/record-native/credentials.mjs` runs the pinned adapter over the real
CLI, with the CLI behind an argv/environment tap and a loopback provider that
logs every request. Nessa's launch shape is copied from
`nessa-agent-launch` (`vendors/claude.rs`, `vendors/codex.rs`).

| | Claude Code 2.1.257 under claude-agent-acp 0.76.0 | Codex 0.154.0 under codex-acp 1.12.0 |
| --- | --- | --- |
| Where the credential comes from | `ANTHROPIC_BASE_URL` in the environment and `apiKeyHelper` in `session/new` `_meta.claudeCode.options.settings`; the adapter passes it to the CLI as `--settings '{"apiKeyHelper":…}'` | `$CODEX_HOME/config.toml`: `model_provider`, its `base_url`, `wire_api = "responses"` and `[model_providers.<id>.auth]` `command`, `args`, `refresh_interval_ms`; the adapter starts `$CODEX_PATH app-server` with no options |
| How it is sent | the helper's output as both `x-api-key` and `authorization: Bearer` | `authorization: Bearer` |
| Requests in one turn | `POST /v1/messages?beta=true` (24 tools, thinking adaptive); after the turn a background call with no tools and thinking disabled | at the first turn `GET /models?client_version=0.154.0` (once or twice); `POST /responses`; after the first turn a background call on another model (`gpt-5.6-luna`) with its own helper run |
| Helper runs | once per TTL (`CLAUDE_CODE_API_KEY_HELPER_TTL_MS`), shared by every request | one cache per client (models, turn, background) |
| 401 | runs the helper again before every retry; 11 tries | each round: retry at once with a fresh helper run, then back off; 6 rounds |
| 403 | same as 401 | 6 tries with the same key |
| 429 | 11 tries with the same key | no retry |
| 500, 502-504 | 11 tries | 5 tries in each of 6 rounds |
| 529 | 3 tries | as 500 |
| stream cut off | 11 tries, then one request with `stream: false` | 6 tries |
| final failure | the prompt fails `-32603`, `data.errorKind` `authentication_failed`, `rate_limit` or `server_error`, and the same text is sent as a message | the prompt ends `end_turn` with no usage; the error is sent as message text |
| helper fails or prints nothing | the request goes out with `authorization: Bearer` and no key | the helper is run several more times, then the request goes out with no `authorization` |
| no helper at all | the prompt fails `-32000` "Authentication required"; nothing is sent | the request goes out with no credential |
| usage | summed over every attempt that streamed a usage, cut ones included | from the answered request |

Backoff grows from about 0.5 s (Claude) or 0.2 s (Codex) and doubles; Claude
caps near 32 s, so a full Claude ladder takes about three minutes.

## Design

- **Where:** `src/model/` (E2b's folder, see [eval-seam.md](eval-seam.md)).
  The engine owns the port (`ModelPort` in `src/engine/turns.ts`); this folder
  implements it. `modelLaunch` reads the launch, `ModelClient` makes the calls.
- **One owner per fact.** The credential cache (`credentials.ts`) owns which
  credential is current; a call (`attempts.ts`) owns its own ladder. Both are
  pure reducers; `client.ts` only performs their effects (run the helper,
  send, wait) and feeds the answers back.
- **Stale answers are dropped by version.** Each helper run has a version and
  each credential request from a call has a ticket. A run that finishes after
  a newer one started gives nothing; a credential for an earlier ticket is
  ignored; a refresh after a rejected credential is only answered with a newer
  one. Parallel calls share one helper run.
- **Policies are data** (`policy.ts`), one per agent, taken from the
  recordings, with each agent's final frames.
- **No credential, no call.** With no helper (Claude) or no auth command
  (Codex) `modelLaunch` returns `null`, so the mock has no model endpoint and a
  key leaked into the environment is never used. This differs from the real
  Codex, which sends the request with no credential; the brief asks the mock
  to refuse instead, so a launch that lost its credential shows up as a failed
  turn rather than as an unauthenticated request.
- **Backoff is scaled.** The recorded delays are multiplied by
  `MOCK_AGENTS_BACKOFF_SCALE` (default `0.01`), so a three-minute Claude
  ladder takes about two seconds. Tests compare sequences, never timings.
- **A model step's `retries`** bounds the 429 and 5xx retries of that one
  call, as Nessa's scripted scenarios use it; 401 and 403 keep the agent's
  recorded ladder.
- **`calls.jsonl`** gets one `ModelCallLine` (`src/eval/control.ts`, described
  in [eval-seam.md](eval-seam.md#control-folder)) per request; the credential
  kind is `none` when the helper failed.
- **Where the client is wired.** The contract (which launch gives a session a
  model endpoint, when the login check is waived, which model a turn uses) is
  in [eval-seam.md](eval-seam.md#model-port). The ACP mocks read the Claude
  helper from `session/new` `_meta.claudeCode.options.settings`, the native
  `mock-claude` from `--settings`, and both Codex mocks from
  `$CODEX_HOME/config.toml` only: without `CODEX_HOME` the person's own
  `~/.codex` is never read, so the mock cannot reach a real provider with a
  real credential. With a credentialed launch Codex `account/read` answers
  `requiresOpenaiAuth: false`, as the real Codex does with a provider auth
  command.
- **ACP mock or native CLI.** Codex's after-the-first-turn background call is
  codex-acp's title turn: an ephemeral thread whose `turn/start` names
  `gpt-5.6-luna`. Under the real adapter the native `mock-codex` therefore makes
  no background call of its own: the turn of an ephemeral thread is sent as the
  background call (same body and `calls.jsonl` purpose as the ACP mock's), each
  thread has its own helper cache, and `/models` is listed once per process.
  The ACP `mock-codex` stands in for adapter and CLI together, so it makes the
  background call itself. Claude's background call is the CLI's own, so both
  Claude mocks make it.

- **The background call starts when the turn has ended.** The engine calls
  `ModelPort.ended()` when a turn that opened the model stops or fails (not
  when it is cancelled, and not for a turn that failed before the model was
  called); the client then sends the background call on its own signal, so it
  never delays or cancels the turn. The next prompt, or closing the session
  (`ModelPort.close()`), aborts one still running, as the real CLIs skip it
  when the next prompt comes first.
- **One owner for each fact.** Whether a session has a model endpoint:
  `modelEndpoint` (native `mock-codex` decides once per process, so
  `account/read` and every thread agree). Which model a turn uses: for
  Claude over ACP, the session's running model, set once when it opens (from
  `claudeRunsModel`: `options.model`, then `ANTHROPIC_MODEL`, then
  `settings.model`, else the CLI's default; on a resume, an offered
  `ANTHROPIC_MODEL`) and moved by `set_config_option`, where `default` means
  the CLI's own default; the picker need not show it, as with the real
  adapter. Native Claude: the launch's model (`claudeRunsModel` with
  `--model`) until a `set_model`, where `default` again means the CLI's own. For Codex, the model the session
  shows, which a launch seeds with its own model (ACP `session/new` and native
  `thread/start` both report it, so codex-acp echoes it back in
  `turn/start`); a native `set_model` is stored the same way.
  Whether `/models` was listed: one shared promise per process, cleared only
  when the listing itself fails, never because a turn waiting on it was
  cancelled. `calls.jsonl` names and types: `src/eval/control.ts`; numbering:
  one counter per process.
- **A refresh never returns a key the call already sent.** A call remembers the
  newest credential version it was given and asks for one newer than that, so
  a failed helper run followed by a refresh runs the helper again instead of
  handing back the rejected cached key.
- **Known limits.** Claude picker aliases other than `default` (`sonnet`,
  `opus[1m]`) are sent to the provider as they are; the real CLI resolves them
  to model ids. One retry count is shared by every status in one call: the
  recordings cover one failing status per call, and mixed sequences (500s then
  529s) are not recorded. A helper process still running when its turn is
  cancelled is not killed; it ends within its own 30 s timeout.

- **What the mock does not reproduce.** Headers other than the credential
  ones (`x-codex-*`, `x-stainless-*`, the exact `user-agent` and
  `originator`), the content of the request (Claude's tool list, Codex's
  `input` items beyond their count of tools), and how many helper runs a turn
  takes. `/models` is listed once or twice by the real Codex (the second
  listing comes from codex-acp and is not always there); the mock lists
  twice. The length of a failing background ladder is not recorded: the
  recorder stops the adapter 1.5 s after the turn, so the recordings hold only
  its first requests, and the mock runs the agent's full ladder for it. A check
  in Nessa should not rely on any of these.

## Verification

1. **State exploration** (`test/model-state.test.ts`). Two calls share one
   credential cache; every sequence of answers (each status, a cut stream),
   waits, cancels, helper results (fresh, failed, superseded), duplicated
   credentials and TTL expiry is explored up to nine steps on Claude- and
   Codex-shaped ladders, and seven on the recorded policies. After each step:
   at most one helper run; a superseded run gives nothing; the cache never
   moves back; a refresh gets a newer credential; a send uses the credential
   given for the call's latest request; at most one request in flight; a retry
   that refreshes uses a new key and one that does not keeps it; sends stay
   within the ladder; a failed answer ends the call only when its ladder is
   spent; a call finishes once, and a cancelled call sends nothing more.
   The same ladders are explored with the credential pinned (`staleCredential`,
   [eval-seam.md](eval-seam.md#adversarial-behaviour)): once the helper gave
   a credential it never runs again and every request carries that first
   credential, and the first credential stays the first. Fourteen negative
   controls each remove one guard from the compiled reducers and must fail
   the exploration on their own rule.
2. **Differential test** (`test/model-client.test.ts`). Every recorded case is
   replayed by the mock against the same loopback provider. The turn's
   requests must match one for one: method, path, status or cut, which
   credential (first, second, ... or none), which credential headers were sent
   (Claude sends `x-api-key` and `Authorization` with the same key, both empty
   when the helper failed), and the body's model, stream, store, include,
   reasoning, max tokens, thinking and metadata. `/models` must be listed when
   the real CLI lists it, at most twice; the recorded background requests must
   be a prefix of the mock's. Then the final frame and the text the client
   sees. Codex is compared with the committed recordings in
   `recordings/native/codex-0.154.0/credentials/`; Claude Code is run live,
   since its output is not ours to commit. A negative control replays with a
   helper that never changes its key and must differ. The nightly workflow
   (`.github/workflows/nightly.yml`) sets `MOCK_AGENTS_LONG=1`, which adds the
   six three-minute Claude ladders and a live run of the pinned Codex for
   every case, and `MOCK_AGENTS_REQUIRE_LIVE=1`, which fails, instead of
   skipping, when Claude Code is missing.
3. **Through the engine** (`test/model-turn.test.ts`), on all four routes
   (ACP `mock-claude`, `mock-codex`, and the native mocks under the real
   claude-agent-acp and codex-acp): a credentialed launch opens the turn with
   a model call carrying the helper's key; a 401 runs the helper again and the
   retry carries the new key; a refused key fails the turn as the real CLI
   does; no credential and no login means nothing reaches the provider; a
   model step calls the provider with the launch's credential, once on every
   route, and `calls.jsonl` names each call without the key. The native route
   must send the same requests (the background call compared by its first
   request) and end the same way as the ACP route. The tests wait for the
   background call's line in `calls.jsonl`, not for a fixed time. These tests are
   what `agent.modelClient` and `agent.apiKeyTurn` in
   `capabilities/model.json` stand on.
4. A recording folder named after a Codex version other than the pinned one
   fails the suite: re-record with `node scripts/record-native/credentials.mjs
   codex` when the pin moves.
