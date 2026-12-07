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
    Running --> Asking: ask(turn) / asked(turn, ask)
    Asking --> Running: answer(turn, ask) / resume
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
| Running(turn) | ask(turn), not cancelled | Asking(turn, ask) | asked |
| Asking(turn, ask) | answer(turn, ask) | Running(turn) | resume |
| Asking | answer for another turn or ask | same | none: a stale answer is dropped |
| Running | cancel | Running, cancelled | abort(turn): a waiting step, such as an MCP call, stops now |
| Asking | cancel | Running, cancelled | withdraw(ask), resume, abort(turn) |
| AwaitingCancel | cancel | next queued turn or Idle | abort(turn), settle(turn, cancelled) |
| Running(turn) | finish(turn, reason) | next queued turn or Idle | abort(turn), settle(turn, cancelled if marked, else reason) |
| Running(turn) | fail(turn) | next queued turn or Idle | abort(turn), settle(turn, cancelled if marked, else failed) |
| any | finish, fail, ask or await-cancel for a turn that is not current | same | none |
| any | close | Idle, closed | withdraw an open ask, settle the current and every queued turn as cancelled |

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
- A closed session queues nothing, and an idle one carries no cancel mark and
  no queue.

## Verification

`test/session.test.ts` explores every sequence of events up to nine steps
long, over three prompts and two asks, with and without queueing (over a
thousand distinct states each), and checks the rules above after every step.
Seven negative controls each remove one defence from the compiled reducer and
must make that exploration fail:

| Control | Rule it breaks |
| --- | --- |
| a finished turn reports `end_turn` although it was cancelled | a cancelled turn ends `cancelled` |
| a session that does not queue queues a second prompt anyway | a session without queueing never queues |
| a cancel while asking leaves the ask open | a cancelled turn has no open ask |
| a close drops queued prompts without answering them | every prompt is answered exactly once |
| a stale answer resumes the turn | only the open ask's own answer resumes a turn |
| a cancelled turn may still send updates | a settled or cancelled turn sends nothing more |
| a cancel of a running turn does not abort its work | a cancelled turn has been aborted |
