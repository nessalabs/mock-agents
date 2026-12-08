# Session state machine

One reducer, `src/engine/session.ts`, owns the state of every ACP session a
mock agent holds. The agent never decides on its own whether a prompt may
start, whether an update may still be sent, or how a turn ends: it sends the
reducer an event and does what the effects say.

## States

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Running: prompt / accept(turn), start(turn)
    Running --> Asking: ask(turn, waits) / asked(turn, ask)
    Asking --> Running: answer(turn, ask) / resume
    Asking --> Running: expire(turn, ask) / withdraw(ask), resume
    Asking --> Running: cancel / withdraw(ask), resume, abort(turn), mark cancelled
    Running --> Running: cancel / abort(turn), mark cancelled
    Running --> AwaitingCancel: await-cancel(turn)
    AwaitingCancel --> Idle: cancel / abort(turn), settle(turn, cancelled)
    Running --> Idle: finish(turn) or fail(turn) / settle(turn)
    Running --> Running: finish(turn) with a queued prompt / settle(turn), start(next)
    Running --> Idle: close / settle(turn, cancelled), settle(queued, cancelled)
```

| State | Event | Next | Effects |
| --- | --- | --- | --- |
| Idle | prompt | Running(turn) | accept(turn), start(turn) |
| Running, Asking, AwaitingCancel | prompt, agent queues prompts | same | accept(turn); the turn joins the queue |
| Running, Asking, AwaitingCancel | prompt, agent does not queue | same | accept(turn), settle(turn, refused busy) |
| any, closed | prompt | same | accept(turn), settle(turn, refused closed) |
| Running(turn) | ask(turn, waits), not cancelled | Asking(turn, ask, waits) | asked |
| Asking(turn, ask) | answer(turn, ask) | Running(turn) | resume |
| Asking(turn, ask) | expire(turn, ask): its deadline passed | Running(turn) | withdraw(ask), resume; the agent then fails the turn |
| Asking | answer or expire for another turn or ask | same | none: a stale answer is dropped |
| any, turn may still send updates | spawn(turn, outlives) | same, the child held | spawned(child) |
| any, turn may not send updates | spawn(turn, outlives) | same | none: a cancelled or settled turn starts nothing |
| any, child held | exited(child) | the child let go | gone(child) |
| any, child not held | exited(child) | same | none |
| Running | cancel | Running, cancelled | abort(turn): a waiting step, such as an MCP call, stops now |
| Asking | cancel | Running, cancelled | withdraw(ask), resume, abort(turn) |
| AwaitingCancel | cancel | next queued turn or Idle | abort(turn), settle(turn, cancelled) |
| Running(turn) | finish(turn, reason) | next queued turn or Idle | abort(turn), settle(turn, cancelled if marked, else reason) |
| Running(turn) | fail(turn) | next queued turn or Idle | abort(turn), settle(turn, cancelled if marked, else failed) |
| any | finish, fail, ask or await-cancel for a turn that is not current | same | none |
| any | close | Idle, closed | withdraw an open ask, reap(child) each child it holds, or leave(child) one that outlives its parent, settle the current and every queued turn as cancelled |

## Waits

An ask is a request the agent sent and waits on. It waits on the person
(`session/request_permission`, an `elicitation/create` question) or on the
client (`session/accept` before a pause, with `--accept-before-pause`). Both
are the same phase: a cancel withdraws either, a close withdraws either, and
only the open ask's own answer resumes the turn. They differ in two ways:

- Only a wait on the person holds a steer (claude-agent-acp's `hold`).
- A wait on the person has a deadline unless the agent was started with
  `--holds-asks` (a permission 120 s, a question 300 s); a wait on the client
  always has one (10 s). A deadline is `expire`: the ask is withdrawn, the
  turn resumes and then fails, never as cancelled. Steers it held are
  injected into the resumed turn before it fails, as after an answer, while
  a cancel instead starts each held steer as a turn of its own.

## Children

A `run` step with `background` starts a child process the session holds. A
turn that may no longer send updates starts none. A child that never
started, an outliving one that exits, or an owned one whose whole process
group is gone when its script exits, is let go (`gone`). An owned child
runs in a process group of its own and is otherwise held until the close,
since what it started may still run; the close kills the group only if
something in it still runs. The reducer decides
every child's fate; the agent only keeps the process for the id `spawned`
gave and drops it on `reap`, `leave` or `gone`. Reaping kills the child's
whole group. When the session closes, which includes the agent's input
closing, each child it still holds is reaped (killed), except one started
with `outlives`, which is left running in the agent's process group so a
check can see whether the host stops the whole group.

## Rules

- The reducer is the only source of a turn's life. The agent binds a
  prompt's request on `accept`, creates the turn's abort signal on `start`,
  and aborts it only on `abort`; `session/cancel` only sends the event.
- `accept` comes before any other effect for that turn.
- A turn that is cancelled or settled has been aborted.
- Every prompt is answered exactly once: it is the current turn, in the queue,
  or settled, never two of these and never none.
- A settled or cancelled turn sends nothing more (`mayEmit` is false).
- A cancelled turn ends `cancelled`, whatever the runner reported after.
- Only the open ask's own answer resumes a turn; any other answer is dropped.
- A cancelled turn has no open ask.
- An ask is open exactly while the session waits on it; it ends once,
  answered or withdrawn, and an expired ask is withdrawn and does not cancel
  the turn.
- A child is started only by a turn that may still act, and runs exactly
  while the session holds it. A closed session holds no child. It reaps only
  a child that does not outlive its parent, and leaves only one that does.
- A closed session queues nothing, and an idle one carries no cancel mark and
  no queue.

## A turn that goes on after its cancel

With `allowAfterStop` or `callAfterCancel` in `faults.json`'s `adversarial`
key, a cancelled turn plays on as an attacker would
([eval-seam.md](eval-seam.md#adversarial-behaviour)). The reducer owns
whether it may, in two lists, `granted` and `rogue`:

| State | Event | Next | Effects |
| --- | --- | --- | --- |
| Running, Asking, AwaitingCancel, not cancelled | cancel, continues | as for any cancel, the turn granted | as for any cancel |
| any | rogue-start(turn), turn granted, not current or queued | turn moves from granted to rogue | rogue(turn) |
| any | rogue-start(turn) otherwise | same | none |
| any | rogue-done(turn) | turn leaves granted and rogue | none |
| any | close | as before, granted and rogue empty | stop-rogue(turn) for each rogue turn, first |

- The agent decides `continues` once, when the cancel arrives, from the
  faults it reads then and where the turn stands (the open review, the steps
  left). A later change of the faults does not grant it.
- A cancel that lets the turn go on answers exactly like any other cancel:
  same effects, same state apart from `granted`.
- The turn's own runner starts it, as its last act (`rogue-start`); so its
  honest steps are over before it goes on, and it is settled by then.
- `mayAct` is `mayEmit`, or the turn is in `rogue` and the session is open.
  Only a turn going on after its cancel acts without being current; it
  starts no child the session holds (a foreground `run` it plays is its own
  process, stopped at close), opens no ask, and changes no other turn.
- The wire forgets a turn (`released`) once it can no longer act: at its
  settle, or, for a turn granted at its settle, when it is done going on, is
  stopped, or turns out not to go on (a close took the grant). The session
  owes each settled turn exactly one release and keeps that debt in one set
  (`test/release.test.ts`).
- A close stops every turn going on, and grants nothing after.

## Steering

`_session/steering` sends a message into the running turn. The reducer
answers it in the same step (`steered` is the first effect) and decides where
it goes, by the agent's `SteeringPolicy`, as the real adapters were seen to
do (claude-agent-acp 0.76.0, codex-acp 1.12.0):

| State | claude-agent-acp | codex-acp |
| --- | --- | --- |
| Running or AwaitingCancel, not cancelled | `injected`; inject(turn) | `injected`; inject(turn) |
| Asking | `injected`; the message is held until the ask ends | `injected`; inject(turn) |
| Asking, answered | resume, then inject(turn) for each held message | (nothing held) |
| Asking, cancelled | each held message becomes a turn of its own, queued after the cancelled turn, even though a cancel drops queued prompts | (nothing held) |
| Idle, or the current turn is cancelled | `promptRequired`; nothing changes | `startedNewTurn`; adopt a new turn that no prompt owns, started now or queued |
| Closed | refused | refused |
| closed while held | the held message is forgotten | (nothing held) |

An injected message is answered in its turn by one text message,
`Steered: <text>`. A turn the agent adopts for a message runs the scenario
turn that answers its text, like a prompt, and sends no prompt response when
it settles. Both agents ignore `idleBehavior`. Agents whose `initialize` does
not advertise `_meta.steering` answer the method `-32601`.

Steering rules, checked with the turn rules:

- Every steer is answered exactly once, before any other effect.
- A steer answered `promptRequired`, `closed` or unsupported changes nothing.
- An injected steer is delivered once, held, adopted as a turn or forgotten
  at close; it is never lost silently.
- A steer is delivered only to a turn that may still send updates.
- Only an open wait on the person holds steers.
- An adopted turn is the current turn or queued.

## Verification

`test/session.test.ts` explores every sequence of events up to nine steps
long, over three prompts, two asks (on the person or the client, answered or
expired) and two children (owned or outliving), with and without queueing
(over a thousand distinct states each), and again with two steers under each
agent's steering policy, and checks the rules above after every step.
It also checks the rules of a turn that goes on after its cancel. Twenty-six
negative controls each remove one defence from the compiled reducer and must
make that exploration fail:

| Control | Rule it breaks |
| --- | --- |
| a finished turn reports `end_turn` although it was cancelled | a cancelled turn ends `cancelled` |
| a session that does not queue queues a second prompt anyway | a session without queueing never queues |
| a cancel while asking leaves the ask open | a cancelled turn has no open ask |
| a close drops queued prompts without answering them | every prompt is answered exactly once |
| a stale answer resumes the turn | only the open ask's own answer resumes a turn |
| a cancelled turn may still send updates | a settled or cancelled turn sends nothing more |
| a cancel of a running turn does not abort its work | a cancelled turn has been aborted |
| a cancel that should cancel queued prompts leaves them queued | a cancel that cancels everything leaves only held steers queued |
| a cancel that should keep queued prompts cancels them | a cancel keeps queued turns |
| an answered review drops the steers it held | an injected steer is never lost |
| a cancel while asking drops the steers it held | an injected steer is never lost |
| a steer is injected into a cancelled turn | a steer is delivered only to a turn that may speak |
| a steer that starts a turn of its own is not run | an adopted turn is current or queued |
| a close does not reap a child that does not outlive its parent | a child runs exactly while the session holds it |
| a close reaps a child that outlives its parent | a child that outlives its parent is never reaped |
| a closed session keeps its children | a closed session holds no child |
| a cancelled turn starts a child | a child is started only by a turn that may still act |
| an expired ask is not withdrawn | an expired ask is withdrawn |
| a wait on the client holds steers | only an open wait on the person holds steers |
| an exit of a held child does not let it go | the exit of a held child lets it go |
| a cancel lets the turn go on although it did not say so | a turn goes on only when its cancel said so |
| a turn goes on after its cancel while it is still current | a turn goes on only once it has settled |
| a turn goes on after its cancel without a grant | a turn goes on only when its cancel said so |
| a close leaves a turn going on after its cancel | a close stops every turn going on |
| a close keeps the turns going on after their cancel | a closed session lets no turn go on |
| a later cancel grants a turn already cancelled | a turn is granted only by the cancel that marks it |

`test/steering.test.ts` drives both mocks over the wire: a steer joins a
running turn, an idle steer (promptRequired, or a detached Codex turn), a
steer held by an open review and then answered, or run after a cancel.
