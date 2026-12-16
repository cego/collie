# ADR-draft-a-selecting-offer-records-the-findings-it-takes

Status — Draft

## Decision

Review status is the judgement at a revision. The Run host records dismissal and taking
separately. It validates a selecting offer over the source Run's actionable IDs and records
the admitted child with those IDs under the request. Recovery completes that same admission
and disposition. Board reads use a materialized open count. A findings-based hold ends when
the count reaches zero, and other standing rules still apply. The opened record carries full
details.

The [host is the only writer](0040-the-host-is-the-only-writer.md) under ADR-0040.
[Run records](draft-a-runs-own-records-are-rows-in-the-hosts-database.md) keep the
dispositions and counts beside the review so the original note, revision and report remain
available after a dismissal or take.
