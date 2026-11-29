# A measured change is decided by its own trial

**Status: proposed.** Amends the "Measured changes ship off by default" section of the plan
that produced it, and records what the trial decided for the five changes that shipped behind
a setting or as a persona variant.

## What was true before

Each change that might save tokens shipped off by default, with a trial and a decision
ticket: Collie's tools per role (`role_tools`), submitting an Output with a tool
(`output_submit`), a single-pass reviewer, a builder that hands work to sub-agents, and a
static Check marked to run before review. None of them had a decision, so each was an
unexplained option or an unused variant.

## Decision

**D1. Each change is decided by its own measure, on the medians across repeats, and only a
stage-2 pass adopts.** Quality no worse means every measure with a direction is no worse in
every case: accepted, checks passed, the planted regression caught, escaped defects,
reopened findings and interventions. A stage-1 failure rejects; a stage-1 pass is run twice
more before anything flips.

**D2. The trial's arm is one change from the baseline, everything else identical.** Every
trial Run and every audit ran on Pi `opencode/deepseek-v4.1-flash` at high effort, pinned by
the Run's agent choice, with no Fallback, in a state directory of its own, against the fake
forge, on cases A, B and C, with the same two Checks. Case C restarts its host on ticket 8's
build delivery. Each Run that reached its merge request was audited by the shipped reviewer,
which is what "escaped defects" counts.

**D3. What the five changes came to.** The figures are from `runs26.tsv` and the five
comparisons in the trial's `reports/`; every one is on that model. `role_tools` and the
baseline were run three times a case; the other four were rejected on their first, as D1
says a stage-1 failure rejects.

| Change                 | Its own measure                              | Result                                                                                                                                                                                      |
| ---------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `role_tools: role`     | no missing tool, start-up smaller every case | adopted: the Collie tool list fell from 155,588 to 41,778 characters in A, 116,691 to 41,778 in B and 155,588 to 34,854 in C, with no missing-tool error and quality no worse in every case |
| `output_submit: tool`  | fewer reminders and repairs                  | rejected: one reminder or repair in each arm in all, and its audits found 3 escaped defects against the baseline's 1 in B, for 291.4M tokens per accepted change against 253.2M             |
| `reviewer-single-pass` | defects found no fewer, escaped no more      | rejected: 4 escaped defects against 3 in A and 3 against 1 in B, where it also found 1 defect against 2; its reviewer tokens per accepted change were lower, 18.4M against 46.0M            |
| `implementer-handback` | sub-agent output tokens lower                | rejected: no Run in either arm launched a sub-agent, so there was nothing to compare; quality was no worse in A and B                                                                       |
| `before_review`        | no round opened on a failed tree, cheaper    | rejected: nothing opened on a failed tree, but 2 escaped defects against 1 in B and 352.9M tokens per accepted change against 253.2M, lower in one case of three                            |

So `role_tools` now defaults to `role` and the other four keep today's behaviour: `output_submit`
stays `file`, `before_review` stays a project's choice, and the two persona variants are
deleted. `docs/authoring.md` records the variants' figures by way of a fork's notes. `docs/using.md` and `docs/sdk.md` record `output_submit`'s, and `docs/cli.md`
records what `before_review` costs.

**D4. What the figures do not show is said beside them.** Two of the arms' quality failures
are `interventions`: `submit` in case A and `static` in A and C were helped by the operator's
reconciles of a delivery its pane took without Collie seeing the turn, which is a Collie
defect and not the change's. Their rejections rest on the measures above, which are their own.
The baseline's own figures are medians of three repeats; the four rejected arms were compared
with one, because the rule rejects on the first.

## Consequences

A change that is rejected keeps today's behaviour, so a reader of the settings sees no option
whose value nobody settled. The trial's own figures are the record, not a claim of savings:
each is a median of one repeat per cell in stage 1 and three where the rule needed them, and
each is reported beside the model it was measured on, because none of it says what another
model would do.
