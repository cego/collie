# Steering Capabilities Evidence

Recorded by `tools/steering-live.ts <harness> --agent <name>` against isolated `herdr-core` sessions. Every `proven` entry in `src/steering-caps.ts` must correspond to a recorded `pass` row here.

### claude 2.1.263 — 2026-09-11

| capability  | result  | note                                                                   |
| ----------- | ------- | ---------------------------------------------------------------------- |
| now         | pass    | acknowledged within 10s while working                                  |
| ack         | pass    | wrote ack file                                                         |
| interrupt   | pass    | was working; left working on Escape; acknowledged                      |
| attribution | not-run | unproven until a human records a pane typing pass on the fixed release |

### pi 0.85.1 — 2026-09-11

| capability  | result  | note                                                  |
| ----------- | ------- | ----------------------------------------------------- |
| now         | fail    | prompt typed mid-turn waits in editor until turn ends |
| ack         | fail    | no mid-turn ack while working                         |
| interrupt   | pass    | was working; left working on Escape; acknowledged     |
| attribution | not-run | no hook surface Collie can install on this harness    |

### antigravity 1.5.31 — 2026-12-15

| capability  | result  | note                                                                         |
| ----------- | ------- | ---------------------------------------------------------------------------- |
| now         | pass    | acknowledged within 120s                                                     |
| ack         | pass    | wrote `/tmp/collie-live-antigravity-qbs8mN/run/steering/acks/live-now-1.txt` |
| interrupt   | pass    | was working; left working within 10000ms: true; acknowledged: true           |
| attribution | not-run | requires a human typing at the pane; automated probes cannot prove it        |

### opencode 2.5.1 — 2026-12-15

| capability  | result  | note                                                                      |
| ----------- | ------- | ------------------------------------------------------------------------- |
| now         | pass    | acknowledged within 120s                                                  |
| ack         | pass    | wrote `/tmp/collie-live-opencode-4OcRex/run/steering/acks/live-now-1.txt` |
| interrupt   | pass    | was working; left working within 10000ms: true; acknowledged: true        |
| attribution | not-run | no hook surface Collie can install on this harness                        |
