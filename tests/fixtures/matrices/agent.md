# Agent

What target status and outcome does `Agent` reach across its `(from, event)` lifecycle states?

## Reading

Every row matches when all non-blank condition cells hold under the matrix evaluator. Blank condition cells accept any value. Outcomes use single positive scalars; `holds` means the transition matches the current implementation, `owed <unit>` marks planned behavior not yet implemented, and `out` marks retired transitions.

## Axes

| column  | part      | from                                                                         |
| ------- | --------- | ---------------------------------------------------------------------------- |
| from    | condition | `Agent.status` before the event (`idle`, `running`, `done`, `error`)         |
| event   | condition | Lifecycle trigger applied to the agent (`start`, `finish`, `abort`, `fail`)  |
| to      | outcome   | `Agent.status` observed after the event (`idle`, `running`, `done`, `error`) |
| outcome | outcome   | Observable run result (`live`, `complete`, `partial`, `failed`, `noop`)      |

### Lifecycle

| id       | from    | event                   | to      | outcome  | why                                                                                                | state | today |
| -------- | ------- | ----------------------- | ------- | -------- | -------------------------------------------------------------------------------------------------- | ----- | ----- |
| agent-1  | idle    | start                   | running | live     | Starting a run from `idle` moves `Agent.status` to `running` and keeps the run live.               | holds |       |
| agent-2  | idle    | abort \| finish \| fail | idle    | noop     | Applying `abort`, `finish`, or `fail` when `idle` with no active run is a `noop` keeping `idle`.   | holds |       |
| agent-3  | running | start                   | running | live     | Starting another run while `running` keeps `Agent.status` `running` and leaves the run live.       | holds |       |
| agent-4  | running | finish                  | done    | complete | Settling a `running` provider turn normally moves `Agent.status` to `done` with `complete`.        | holds |       |
| agent-5  | running | abort                   | done    | partial  | Cancelling a `running` turn with `abort` moves `Agent.status` to `done` and commits `partial`.     | holds |       |
| agent-6  | running | fail                    | error   | failed   | Raising a genuine provider `fail` while `running` moves `Agent.status` to `error` as `failed`.     | holds |       |
| agent-7  | done    | start                   | running | live     | Starting a fresh run from `done` moves `Agent.status` back to `running` as `live`.                 | holds |       |
| agent-8  | done    | abort \| finish \| fail | done    | noop     | Applying `abort`, `finish`, or `fail` when `done` with no active run is a `noop` keeping `done`.   | holds |       |
| agent-9  | error   | start                   | running | live     | Starting a fresh run from `error` recovers `Agent.status` to `running` as `live`.                  | holds |       |
| agent-10 | error   | abort \| finish \| fail | error   | noop     | Applying `abort`, `finish`, or `fail` when `error` with no active run is a `noop` keeping `error`. | holds |       |
