# Collie

Collie codifies agent workflows — `plan`, `implement`, `review`, `architecture`,
`renovate`, `release`, `general`, `investigate`, `self-improve` — as TypeScript modules run by one Effect v4 program.
The CLI, Desktop and Collie tools reach the same services; agents run in herdr-core (`hc`).

## Where to look

Each entry: the area you are changing, then where it is decided. Source files not named
here are in [`src/README.md`](src/README.md).

- **Direction** → [`PRODUCT.md`](PRODUCT.md). **Vocabulary** → [`CONTEXT.md`](CONTEXT.md),
  canonical; link to it rather than restate a term. **File ownership** → [`src/README.md`](src/README.md).
- **Personas, layers** → [`docs/authoring.md`](docs/authoring.md), `src/definitions.ts`, `src/discovery.ts`.
- **Workflow authoring commands** (`list`, `show`, check, `needs_input`) → [`docs/authoring.md`](docs/authoring.md),
  [`docs/sdk.md`](docs/sdk.md), `src/authoring.ts`, `src/commands/workflow.ts`.
- **Go to pane** → [ADR-0044](docs/adr/0044-go-to-pane-opens-the-pane-in-desktop.md),
  several panes and the Task chat in core: [ADR-draft-desktop-holds-several-terminals](docs/adr/draft-desktop-holds-several-terminals.md),
  `desktop/src/bun/terminal.ts`, `test/desktop-terminal.test.ts`, `desktop/src/shared/test/terminal-input.test.ts`.
- **Planning a Task**, its Task spec and Hand to Collie → [ADR-draft-a-task-is-planned-in-its-own-chat](docs/adr/draft-a-task-is-planned-in-its-own-chat.md),
  `src/task-spec.ts`, `src/task-context.ts`, `src/handoff.ts`; handing its spec to Collie:
  `src/task-hand-over.ts`, `task_start` in `src/run-actions.ts`, `test/task-hand-over.test.ts`.
- **Placement** of a start → [ADR-0033](docs/adr/0033-a-run-started-from-the-home-is-placed-not-asked.md),
  joining a Task: [ADR-draft-a-tasks-work-is-what-its-runs-worked-on](docs/adr/draft-a-tasks-work-is-what-its-runs-worked-on.md),
  `taskWorking` in `src/engine.ts`, `test/placement.test.ts`, `src/route.ts`, `src/projects.ts`, `src/agent-start.ts`.
- **CLI surface, error codes, `--json`** → [`docs/cli.md`](docs/cli.md), `src/envelope.ts`, `src/operations.ts`.
- **herdr-core (`hc`) client, red `probe:hc`** → [`docs/internals.md`](docs/internals.md#checking-core-against-its-schema-and-live),
  [ADR-draft-collie-runs-its-agents-in-herdr-core](docs/adr/draft-collie-runs-its-agents-in-herdr-core.md),
  `src/hc.ts`, `hc-pin.json`, `test/hc-contract.test.ts`, `tools/hc-probe.ts`, `test/support/fake-hc.ts`;
  a Run's agents on core ([`docs/internals.md`](docs/internals.md#agents-on-core)):
  `src/herdr.ts`, `machineHerd` in `src/steering.ts`, `test/core-agents.test.ts`, `test/core-cli.test.ts`;
  OpenCode's reporter: `opencodeReporter` in `src/harness.ts`, `test/opencode-reporter.test.ts`;
  pi's question tool: `piQuestionTool` in `src/compactors.ts`, `piExtension` in `src/chat.ts`,
  `test/pi-question.test.ts`; the `hc` a release carries: `tools/hc-release.ts`,
  `src/hc-install.ts`, the `hc` and `core` checks in `src/doctor.ts`,
  `test/hc-release.test.ts`, `test/upgrade-release.test.ts`, `test/doctor.test.ts`.
- **Compaction** → [`docs/using.md`](docs/using.md#compaction-between-pieces-of-work),
  [`docs/internals.md`](docs/internals.md#compaction-at-a-work-boundary),
  [ADR-0007](docs/adr/0007-compact-a-reused-agent-at-a-work-boundary.md), `src/compaction.ts`, `src/compactors.ts`.
- **Steering, delivery** → [`docs/steering.md`](docs/steering.md), `src/intent.ts`, `src/dispatcher.ts`,
  `src/steering.ts`, `src/steering-caps.ts`, the host's `steer` in `src/host.ts`
  ([ADR-0051](docs/adr/0051-a-review-comment-is-written-on-desktops-own-views.md)).
- **Steering a finished Run** → [ADR-0041](docs/adr/0041-a-finished-run-still-takes-steering.md),
  `admit` in `src/proposals.ts`, `src/engine.ts`, `steerRun` in `src/lifecycle.ts`, `test/finished-steer.test.ts`.
- **Task names, labels** → [`docs/using.md`](docs/using.md#what-a-task-workspace-is-called),
  `src/tasknames.ts`, `prompts/namer.md`, `src/naming.ts`.
- **Board** → [`docs/using.md`](docs/using.md#the-control-plane),
  [ADR-0009](docs/adr/0009-the-collie-tab-is-the-herds.md), [ADR-0013](docs/adr/0013-the-board-is-cards-of-tasks.md)
  (supersedes [ADR-0005](docs/adr/0005-collie-tab-is-an-application.md) on what it draws),
  its Phase columns: [ADR-draft-the-board-is-the-loop](docs/adr/draft-the-board-is-the-loop.md),
  what the host works on and when: [ADR-draft-the-host-works-only-when-asked-or-told](docs/adr/draft-the-host-works-only-when-asked-or-told.md),
  its History-size bench: `bench/history-size/`, `src/costs.ts`, `test/history-size-bench.test.ts`,
  `src/board-model.ts`, `src/board.ts`, what a Run did to each merge request and its Disposition on a Task:
  [ADR-draft-a-run-records-what-it-did-to-each-merge-request](docs/adr/draft-a-run-records-what-it-did-to-each-merge-request.md),
  `src/task-changes.ts`, `src/task-context-model.ts`, the Home's board and chat
  terminals: `keepTerminals` in `src/side-jobs.ts`, `test/board-chat-terminals.test.ts`.
- **Archive, Done-days, Endings** → [ADR-draft-a-done-task-is-archived-by-hand-or-by-its-age](docs/adr/draft-a-done-task-is-archived-by-hand-or-by-its-age.md),
  `src/board.ts`, `src/task-record.ts`, `test/archive.test.ts`, `test/finished-tasks-host.test.ts`,
  `desktop/board/src/pages/archived.rs`, `desktop/board/tests/finished.rs`.
- **Agent to agent, agent reports** → [ADR-0058](docs/adr/0058-an-agent-speaks-to-another-as-itself.md),
  `src/harness.ts`, `src/tools.ts`, `asksRun` in `src/lifecycle.ts`, `src/dispatcher.ts`, `src/handoff.ts`,
  `src/reports.ts`, `requestedBy` in `src/engine.ts`, `src/agent-start.ts`, `workflows/investigate.workflow.ts`,
  `test/agent-origin.test.ts`, `test/mcp.test.ts`, `test/reports.test.ts`.
- **Collaboration Threads** (`collie ask`, `collie reply`, `collie escalate`, `collie notify`, `collie threads`, `collie delegate`) → [ADR-draft-agents-collaborate-on-threads](docs/adr/draft-agents-collaborate-on-threads.md),
  [`docs/cli.md`](docs/cli.md#collaboration-threads), where a Run's agent is told to ask: `src/handoff.ts`,
  `renderBriefing` in `src/task-context.ts`, `test/handoff.test.ts`; `helper` delegation:
  `workflows/helper.workflow.ts`, `personas/helper.md`; the `cache_ttl` policy
  ([`docs/using.md`](docs/using.md#your-defaults)): `src/cache-ttl-model.ts`, `src/cache-ttl.ts`,
  `test/cache-ttl.test.ts`, `test/cache-ttl-host.test.ts`, `test/delegation-host.test.ts`,
  `src/collaboration-model.ts`, `src/collaboration.ts`, `src/commands/thread.ts`,
  `src/thread-outbox.ts`, `src/syncers/thread-outbox.ts`,
  the Task Room and held Task chat questions: `src/task-chat-inbox.ts`, `desktop/src/shared/task-room.ts`,
  `desktop/board/src/record/room.rs`, `test/task-chat-inbox.test.ts`,
  `test/collaboration.test.ts`, `test/collaboration-host.test.ts`,
  `test/thread-outbox.test.ts`, `test/collaboration-peers.test.ts`, `test/query-plans.test.ts`.
- **Machine to Machine** → [ADR-0057](docs/adr/0057-a-machine-reaches-another-over-a-paired-link.md),
  [`docs/internals.md`](docs/internals.md#reaching-another-machine), `src/peers.ts`, `src/peers-model.ts`,
  `src/channel.ts`, `connectPeer` in `src/host.ts`, `test/peers.test.ts`, `test/support/peers.ts`;
  core's machines as the Machines, added with a `via` riding the SSH master: `machineList` in
  `src/herdr.ts`, `viaCommand` in `src/ssh-argv.ts`, `machineAdd` and `machineForget` in
  `src/lifecycle.ts`, `test/machines-core.test.ts`.
- **Desktop**, its Flock chat, record, Diff tab, bundle and update cutover →
  [`desktop/README.md`](desktop/README.md), [`docs/using.md`](docs/using.md#collie-desktop),
  `test/desktop-*.test.ts`, `test/flock-*.test.ts`, [cutover ADR](docs/adr/0067-collie-replaces-the-webview-desktop-in-place.md),
  `desktop/scripts/bundle.ts`, `desktop/update/`, `tools/rune-types.ts`,
  `tools/rune.fixture.ts`, `test/rune-types.test.ts`, `test/rune-contract.test.ts`.
- **Agent launch profile** → [ADR-0060](docs/adr/0060-a-managed-agent-runs-with-the-operators-profile.md),
  [`docs/using.md`](docs/using.md#what-collies-agents-get), `src/profile.ts`, `src/agents.ts`,
  `test/profile.test.ts`, `test/agents.test.ts`.
- **Attachments** → [ADR-0046](docs/adr/0046-an-attachment-is-uploaded-once-and-belongs-to-the-run.md),
  `src/attachments.ts`, `src/uploads.ts`, `src/host-files.ts`, `test/attachments.test.ts`, `test/host-files.test.ts`;
  a file pasted or dropped on a pane: [ADR-0065](docs/adr/0065-a-file-given-to-a-pane-is-placed-on-its-machine.md),
  `placeStaged` in `desktop/src/bun/carried.ts`, `desktop/board/src/shell/files.rs`,
  `test/desktop-place-files.test.ts`, `desktop/board/tests/pane_files.rs`.
- **Project description** → [`docs/cli.md`](docs/cli.md#projects), `src/project-model.ts`,
  `describe` in `src/run-actions.ts`, `proposeDescription` in `src/operations.ts`,
  `projectAbout` in `src/proposals.ts`, `renderBriefing` in `src/task-context.ts`,
  `projectFocus` in `desktop/src/bun/flock-tools.ts`, `test/project-description.test.ts`.
- **Backlog, finished Linear issues** → [ADR-draft-a-project-names-its-repository](docs/adr/draft-a-project-names-its-repository.md),
  [ADR-draft-a-finished-issue-is-moved-on-the-humans-confirmation](docs/adr/draft-a-finished-issue-is-moved-on-the-humans-confirmation.md),
  `src/backlog.ts`, `src/linear.ts`, `src/proposals.ts`, `productionWait` in `src/forge/forge.ts`.
- **Usage, fallbacks** → [ADR-0049](docs/adr/0049-work-goes-to-an-agent-with-usage-left.md),
  [`docs/using.md`](docs/using.md#usage), `src/usage-model.ts`, `src/usage.ts`, `src/commands/usage.ts`,
  `resolveWithRoom` in `src/harness.ts`, `choose` in `src/agents.ts`, `test/usage-model.test.ts`,
  `test/usage.test.ts`, `test/fallback.test.ts`.
- **A Run's token ledger, trials** → [`docs/cli.md`](docs/cli.md#metrics),
  `src/usage-ledger-model.ts`, `src/usage-ledger.ts`, `usageFor` in `src/lifecycle.ts`,
  `src/trial-model.ts`, `src/trial.ts`, `src/trial-compare.ts`, `test/usage-ledger.test.ts`,
  `test/metrics.test.ts`.
- **Harness catalogue**, `collie models` →
  [ADR-draft-settings-read-what-harnesses-report](docs/adr/draft-settings-read-what-harnesses-report.md),
  [`docs/cli.md`](docs/cli.md#models), `src/catalogue-model.ts`, `src/catalogue.ts`,
  `src/commands/models.ts`, `test/catalogue-model.test.ts`, `test/catalogue.test.ts`.
- **Finding disposition and selection** → [ADR-draft-a-selecting-offer-records-the-findings-it-takes](docs/adr/draft-a-selecting-offer-records-the-findings-it-takes.md),
  `src/finding-status.ts`, `src/engine.ts`, `workflows/selected.ts`, `workflows/slicing.ts`,
  `test/findings-host.test.ts`, `test/improve-selected.test.ts`, `test/single-finding-offers.test.ts`,
  `test/architecture-findings.test.ts`, `desktop/board/src/record/findings.rs`,
  `desktop/board/tests/integration/change_diff.rs`.
- **Review comments** → [ADR-0051](docs/adr/0051-a-review-comment-is-written-on-desktops-own-views.md),
  where they go and a Task's together: [ADR-draft-a-review-comment-goes-where-the-human-sends-it](docs/adr/draft-a-review-comment-goes-where-the-human-sends-it.md),
  the builder or a follow-up, replace and delete, what changed since:
  [ADR-draft-review-comments-go-to-the-builder-or-start-a-follow-up](docs/adr/draft-review-comments-go-to-the-builder-or-start-a-follow-up.md),
  `desktop/src/shared/review-comments.ts`, `desktop/board/src/record/review.rs`. **Desktop Zoom** → [ADR-0047](docs/adr/0047-desktop-draws-at-its-monitors-own-scale.md).
- **Schedules** → [ADR-0052](docs/adr/0052-a-schedule-is-a-saved-start-its-host-fires.md),
  [`docs/using.md`](docs/using.md#schedules), `src/schedule-model.ts`, `src/schedules.ts`,
  `src/schedule-move.ts`, `src/commands/schedule.ts`, the `schedule_*` actions in `src/actions.ts`,
  `desktop/src/shared/schedules.ts`, `test/schedule*.test.ts`, `test/desktop-schedules.test.ts`.
- **`self-improve`** → [ADR-0053](docs/adr/0053-collie-files-and-fixes-what-its-own-runs-show.md),
  [`docs/using.md`](docs/using.md#self-improve), `workflows/self-improve.workflow.ts`,
  `workflows/retrospective.ts`, `personas/retrospective.md`, `test/support/baseline.ts`.
  Its triage uses the installed `retro` skill.
- **Parks, recovery, the Heal** → [ADR-draft-a-run-recovers-where-it-parks](docs/adr/draft-a-run-recovers-where-it-parks.md),
  [`docs/cli.md`](docs/cli.md#stop-and-resume), `src/park-cause.ts`, `src/park-recovery.ts`,
  `src/heal.ts`, `healerBound` in `src/host.ts`, `workflows/heal.workflow.ts`,
  `test/recovery.test.ts`, `test/heal.test.ts`; a Heal's defect filed on cego/collie:
  `src/heal-report.ts`, `healParks` in `src/park-recovery.ts`, `test/heal-report.test.ts`.
- **Settings** → [ADR-0043](docs/adr/0043-a-shared-setting-is-its-latest-edit.md), `src/settings.ts`,
  `setSetting` and `takeShared` in `src/config.ts`. The user Layer's files are shared by the same rule:
  [ADR-0061](docs/adr/0061-a-users-definitions-are-the-flocks.md),
  `src/shared-definitions.ts`, `src/peers.ts`, `desktop/src/bun/flock-settings.ts`,
  `test/shared-definitions.test.ts`, `test/peer-definitions.test.ts`, `test/desktop-settings.test.ts`.
- **Outcomes, proof** → [`docs/cli.md`](docs/cli.md#outcomes), [ADR-0010](docs/adr/0010-a-run-proves-its-outcome.md),
  `src/outcome.ts`, `src/verify.ts`, `src/verify-spec.ts`, `src/metrics.ts`; a check left to CI:
  [ADR-draft-a-check-left-to-ci-is-proved-by-its-pipeline-job](docs/adr/draft-a-check-left-to-ci-is-proved-by-its-pipeline-job.md),
  `src/check-proof.ts`, `src/ci-job.ts`, `test/ci-job.test.ts`.
- **Measurement** → [ADR-draft-a-performance-gain-is-proved-by-the-hosts-measurement](docs/adr/draft-a-performance-gain-is-proved-by-the-hosts-measurement.md),
  [`docs/cli.md`](docs/cli.md#measure), `src/measurement.ts`, `src/measurement-model.ts`,
  `src/measurement-verdict.ts`, `test/measurement.test.ts`, `test/measurement-verdict.test.ts`.
  The `tune-up` Workflow → [`docs/workflows.md`](docs/workflows.md#tune-up),
  `workflows/tune-up.workflow.ts`, `personas/tuner.md`, `test/support/baseline.ts`.
- **Host clocks, syncers** → [ADR-draft-the-host-works-only-when-asked-or-told](docs/adr/draft-the-host-works-only-when-asked-or-told.md)
  D13–D15, `src/syncers/`, `tools/oxlint/collie/host-clocks.ts`, `tools/oxlint/collie/rules/no-host-clock.ts`,
  `test/no-host-clock.test.ts`; core's agent events: `told` in `src/herdr.ts`, `test/board-routing.test.ts`;
  the History-size gate: `bench/history-size/gate.ts`, `test/history-size-gate.test.ts`.
- **Checks Collie runs, as seen** → [ADR-0042](docs/adr/0042-a-check-collie-runs-is-seen-while-it-runs.md),
  `src/checks.ts`, `src/verify.ts`, `src/commands/run.ts`.
- **Home chat** → [`docs/using.md`](docs/using.md#talking-to-collie-about-a-herd),
  [ADR-0011](docs/adr/0011-the-conversation-is-a-native-harness.md), [ADR-0032](docs/adr/0032-a-chat-starts-new-on-the-latest-opus.md),
  [ADR-0012](docs/adr/0012-the-boards-selection-is-an-explicit-chat-input.md), `src/chat.ts`, `src/toolkit.ts`,
  `src/selection.ts`, `src/statusline.ts`.
- **Workflow module contract**, Steps and the Flow → [`docs/sdk.md`](docs/sdk.md),
  [ADR-draft-a-step-is-declared-where-its-work-is-written](docs/adr/draft-a-step-is-declared-where-its-work-is-written.md),
  `src/sdk.ts`, `src/steps.ts`, `src/flow.ts`, `src/flow-read.ts`, `src/output.ts`, `test/flow.test.ts`.
- **Engine, loading, recovery** → [ADR-0014](docs/adr/0014-native-workflows-run-on-effects-own-engine.md),
  its shard: [ADR-draft-one-runner-holds-one-shard](docs/adr/draft-one-runner-holds-one-shard.md),
  `src/engine.ts`, `test/engine.test.ts`.
- **Naming, host tests** → [ADR-0028](docs/adr/0028-names-are-the-domains-and-the-proof-drives-the-shipped-host.md),
  `test/support/host.ts`.
- **Writing tests, front-door imports** → [`docs/internals.md#writing-fast-tests`](docs/internals.md#writing-fast-tests)
  and [`#keeping-the-suite-and-a-start-fast`](docs/internals.md#keeping-the-suite-and-a-start-fast).
- **Slow host, where its time goes** → [`docs/internals.md`](docs/internals.md#tracing-the-host): `~/.collie/user/telemetry.json` (or `OTEL_EXPORTER_OTLP_ENDPOINT`) exports the live host's metrics, traces and logs via OTLP.
- **Module discovery** → [ADR-0016](docs/adr/0016-a-workflow-module-is-found-where-it-was-saved.md),
  [`docs/sdk.md`](docs/sdk.md#where-a-module-lives), `src/discovery.ts`, `test/discovery.test.ts`, `test/autoload.test.ts`;
  the user's directory: [ADR-draft-an-installation-is-the-release-its-runner-carries](docs/adr/draft-an-installation-is-the-release-its-runner-carries.md).
- **A project's own files** → [ADR-0031](docs/adr/0031-what-collie-provides-lives-under-collie.md).
- **Host ownership, version mismatch** → [ADR-0015](docs/adr/0015-one-local-host-owns-a-state-directory.md),
  [`docs/cli.md`](docs/cli.md#the-local-workflow-host), `src/host.ts`, `src/lock.ts`, `test/host.test.ts`.
- **Board protocol, actors, only writer** → [ADR-0038](docs/adr/0038-the-host-builds-and-serves-the-board.md),
  [ADR-0039](docs/adr/0039-every-operation-records-who-asked.md), [ADR-0040](docs/adr/0040-the-host-is-the-only-writer.md),
  the Run model: [ADR-draft-a-runs-record-is-read-from-its-hosts-run-model](docs/adr/draft-a-runs-record-is-read-from-its-hosts-run-model.md),
  `src/run-model.ts`, `src/record.ts`, `test/run-model.test.ts`, `test/run-model-host.test.ts`,
  `test/record.test.ts`, `test/record-host.test.ts`, `test/record-acts.test.ts`,
  a Run's own records in `host.db`: [ADR-draft-a-runs-own-records-are-rows-in-the-hosts-database](docs/adr/draft-a-runs-own-records-are-rows-in-the-hosts-database.md),
  `src/run-records.ts`, `src/records-import.ts`, `collie host rollback` in `src/commands/host.ts`,
  `test/run-records.test.ts`,
  the door thread that reads records: [ADR-draft-the-host-reads-records-on-a-thread-of-its-own](docs/adr/draft-the-host-reads-records-on-a-thread-of-its-own.md),
  `src/door.ts`, `doorFeedLayer` in `src/host.ts`, `test/door.test.ts`,
  `FrontDoorRpcs` in `src/board-model.ts`, `src/board-stream.ts`, `src/audit.ts`, `src/run-detail.ts`,
  `test/board-stream.test.ts`, `test/actor.test.ts`, `test/only-writer.test.ts`, `test/run-detail.test.ts`.
- **Admission, recovery** → [ADR-0017](docs/adr/0017-one-request-is-one-run.md), `src/store.ts`,
  `test/store.test.ts`, `test/admission.test.ts`.
- **Run lifecycle** (start, show, list, wait) → [ADR-0018](docs/adr/0018-a-native-run-is-a-run.md),
  [`docs/cli.md`](docs/cli.md#a-workflow-saved-as-a-module), `src/lifecycle.ts`, `src/commands/run.ts`,
  `test/lifecycle.test.ts`.
- **Inputs, strategies** → [ADR-0019](docs/adr/0019-a-strategy-not-a-field-name.md), `src/strategies.ts`,
  `src/inputs.ts`, `test/strategies.test.ts`.
- **Forge** (`glab`, `gh`, `forges`) → [ADR-0050](docs/adr/0050-a-merge-request-is-its-forges.md),
  [ADR-draft-a-forge-is-asked-over-http-with-its-clis-login](docs/adr/draft-a-forge-is-asked-over-http-with-its-clis-login.md),
  [`docs/internals.md`](docs/internals.md#the-forge-boundary), `src/forge/`, `test/support/forge.ts`,
  `test/forge.test.ts`, `test/forge-boundary.test.ts`.
- **Agent launch, prompt, Output** → [ADR-0020](docs/adr/0020-an-agent-is-launched-once-and-its-output-is-decoded.md),
  [`docs/sdk.md`](docs/sdk.md#having-an-agent-do-the-work), `src/agents.ts`, `test/agents.test.ts`.
- **Controls** (decision, hold, stop) → [ADR-0021](docs/adr/0021-one-host-answers-for-a-run.md),
  [`docs/cli.md`](docs/cli.md#answering-holding-and-steering-one), `src/lifecycle.ts`, `test/control.test.ts`;
  a control outliving its caller: [ADR-draft-an-admitted-control-runs-to-its-end](docs/adr/draft-an-admitted-control-runs-to-its-end.md),
  `auditedControl` in `src/host.ts`;
  stopping an agent: [ADR-0059](docs/adr/0059-a-stopped-agent-is-stopped-where-its-turn-runs.md),
  `stopAgent` in `src/compaction.ts`, `endAgent` in `src/agent-end.ts`, `src/processes.ts`,
  `test/codex-stop.test.ts`, `test/agent-end.test.ts`.
- **Child workflows, services** → [ADR-0022](docs/adr/0022-a-workflow-is-made-of-workflows.md),
  [`docs/sdk.md`](docs/sdk.md#a-workflow-made-of-other-workflows), `test/children.test.ts`.
- **Release Run** → [ADR-draft-a-merge-request-is-released-on-a-humans-go](docs/adr/draft-a-merge-request-is-released-on-a-humans-go.md),
  sharing it for approval: [ADR-draft-a-release-shares-its-merge-request-on-a-humans-say](docs/adr/draft-a-release-shares-its-merge-request-on-a-humans-say.md),
  posted as the human: [ADR-draft-a-message-on-a-humans-say-is-posted-as-that-human](docs/adr/draft-a-message-on-a-humans-say-is-posted-as-that-human.md),
  [`docs/workflows.md`](docs/workflows.md#release), `workflows/release.workflow.ts`,
  `workflows/release.gitlab.md`, `workflows/release.github.md`, `src/review-wait.ts`,
  `src/releasing.ts`, `src/landing.ts`, `test/release-content.test.ts`, `test/review-wait.test.ts`,
  `test/landing.test.ts`, `test/support/baseline.ts`. A **Stage Run** →
  [ADR-draft-an-open-merge-request-is-staged-by-a-run-of-its-own](docs/adr/draft-an-open-merge-request-is-staged-by-a-run-of-its-own.md),
  [`docs/workflows.md`](docs/workflows.md#stage), `workflows/stage.workflow.ts`,
  `workflows/stage.gitlab.md`, `workflows/stage.github.md`, and the claims and staging both
  share, `workflows/staging.ts`; `test/stage-content.test.ts`.
- **Shared branches, a Run's target branch** → [ADR-draft-tasks-merge-into-a-shared-branch](docs/adr/draft-tasks-merge-into-a-shared-branch.md),
  [`docs/workflows.md`](docs/workflows.md#shared-branch), `workflows/shared-branch.workflow.ts`,
  `workflows/shared-branch.md`, `src/shared-branches.ts`, `test/shared-branch-shipping.test.ts`,
  `test/support/baseline.ts`.
- **Rallies, checks as proof** → [ADR-0023](docs/adr/0023-a-rally-is-a-loop-and-a-claim-is-not-proof.md),
  [ADR-0055](docs/adr/0055-a-run-never-asks-to-run-its-checks.md),
  [`docs/sdk.md`](docs/sdk.md#reviewing-and-fixing-until-it-converges), `settleRound`, `test/rally.test.ts`.
- **Lists of work, slices, fan-out** → [ADR-0024](docs/adr/0024-a-list-of-work-is-known-by-its-names.md),
  waiting on another Run's Change: [ADR-draft-a-change-waits-on-another-runs-change-to-merge](docs/adr/draft-a-change-waits-on-another-runs-change-to-merge.md),
  [`docs/sdk.md`](docs/sdk.md#a-list-of-work-one-item-at-a-time), `src/slices.ts`, `src/plan.ts`, `test/listing.test.ts`.
- **Cards, offers** → [ADR-0025](docs/adr/0025-a-card-is-facts-and-an-offer-is-a-declaration.md),
  [`docs/sdk.md`](docs/sdk.md#what-a-definition-declares), `src/standing.ts`, `src/offers.ts`, `src/cards.ts`,
  `test/actions.test.ts`.
- **Shipped workflows** → [ADR-0026](docs/adr/0026-a-shipped-workflow-is-a-module-like-any-other.md),
  `workflows/*.workflow.ts`, `test/support/baseline.ts`, `test/fixtures/workflows/landing.workflow.ts`.
- **Definition, agent choice** → [ADR-0030](docs/adr/0030-a-workflow-is-one-definition-and-its-agent-is-decided-in-scope.md),
  `defineWorkflow`, `Run`, `withAgents`, `registrationOf`, `resolveChoice`, `test/definition.test.ts`,
  `test/harness.test.ts`.
- **Anything in `src/` that reads a workflow id** →
  [ADR-0029](docs/adr/0029-one-host-acts-for-a-run-and-a-workflows-name-decides-nothing.md),
  `test/workflow-names.test.ts`, `test/baseline-unrelated-*.test.ts`.
- **Execution, coordination, records** → [`docs/internals.md`](docs/internals.md), [`docs/adr/`](docs/adr).
- **Install, Control Plane** → [`docs/using.md`](docs/using.md).
- **Release signing, installers, macOS** → [ADR-0048](docs/adr/0048-collie-is-released-for-macos-on-apple-silicon.md),
  `tools/sign.ts`, `src/signing.ts`, `install.sh`, `install-desktop.sh`, `src/script.ts`,
  `test/signing.test.ts`, `test/prepare.test.ts`.

## Commands

`package.json` scripts are the source of truth — read them there rather than from here.

The one pairing they do not record: before touching anything on the release or install
path, run `bun run build && bun run smoke`. The build alone does not prove the compiled
binary still starts.

While you iterate, run what covers what you touched, each through `collie verify`:

- `bun run typecheck`;
- `bun run format` (writes) or `bun run format:check`;
- `bun run tools/rune-types.ts --check` after changing a Schema Desktop speaks;
- `bun test <files>`, which runs the sources and takes no suite lock, and
  `bun test --parallel=N <files>` for more than a few;
- `bun test --changed` (or `bun test --changed=origin/master`) to run only tests whose
  static imports changed — add `--parallel=N` for hub edits (`src/engine.ts`,
  `src/host.ts`, `src/board-model.ts`), and pair with `bun run scenario` for `workflows/`
  or `personas/` and explicit test files for `src/commands/`;
- `bun run scenario "<pattern>"` for baseline scenarios: it runs only the shard files whose
  scenarios match, in parallel, never all of them;
- never `bun run check:static` or the whole suite (`bun run test`, `bun run check`): those
  are the gate's, which runs the Run's Checks on the final tree. Given one of the Run's
  Checks, `collie verify` runs nothing: it answers with that Check's latest record on the
  tree, or refuses with `invalid_state` and names the gate.

Tests are unit tests only: call the code through its own interface using in-process Effect
layers and stand-in servers at its edges (subprocesses only when the test exercises a process
boundary) and MSW for HTTP, never a mock, a stubbed global or a spy that changes behaviour.
No Playwright and no test that drives a built app or a browser — a behaviour of the view is
covered by testing the logic it renders. Every new or edited test follows
[`docs/internals.md#writing-fast-tests`](docs/internals.md#writing-fast-tests).

`bun run lint` runs `oxlint.config.ts`, the `@cloudflare/oxlint-config` preset with Effect's
rules, and holds the code to [landmines](https://github.com/interfere-inc/landmines):
no prose comments (only directives, a one-line `// WARNING:` for a recurring footgun, which
is also how a type assertion states its invariant, and TSDoc on the SDK in `src/sdk.ts`);
no explicit return types: where a contract matters, a typed variable holds the function
(`const f: (a: A) => R = ...`) or a typed local holds the value it returns
(`const returned: R = ...; return returned;`), since `satisfies` checks a type without
widening to it; a test beside the module it owns or in that directory's `test/`; and `.fixture.ts` or
`.test-utils.ts` for test data and helpers. Rationale goes in the ADRs and docs.

For native UI inspection, operate Rune headlessly with its built-in CLI: `--snap out.png`
captures a screen, `--tree out.json` includes the accessibility tree, and `--script input.json`
replays clicks and keyboard input. Use the fake-core scenes and isolated HOME/state described
in [`desktop/README.md`](desktop/README.md); Lavapipe renders on a VM without a GPU.
These tools inspect the native app without installing it or restarting the human's app.

## Invariants

1. **Anything a human can do, an agent can do.** Every action on the board, in the CLI or
   in chat has a route an agent can take, through the same validation and executors. The
   agent is recorded as itself; attribution is audit, never a reason to refuse. A
   safeguard binds humans and agents alike, or it names a concrete harm only an agent
   could cause. Everything else is **ceremony** — a confirmation, question, grant or
   human-only step that protects nothing — and ceremony is a defect: it taxes the user and
   defeats what Collie is for ([`PRODUCT.md`](PRODUCT.md): the human should not have to
   manage each agent). `test/chat-parity.test.ts` holds this for chat.
2. The CLI, Desktop and Collie tools are thin adapters over the same Effect services
   ([ADR-0003](docs/adr/0003-collie-is-one-effect-program.md)).
3. Core's protocol lives in `src/hc.ts`; `src/herdr.ts` adapts it for Collie's agents.
   Desktop attaches terminals through core and reads its Machine roster — see
   [`docs/internals.md`](docs/internals.md#the-core-boundary).
4. One host owns a state directory and everything it is running
   ([ADR-0015](docs/adr/0015-one-local-host-owns-a-state-directory.md)). Mutate a Run
   through it, under a request id, and never by writing its files.
5. Plan artefacts live in the run directory ([ADR-0002](docs/adr/0002-plan-artefacts-live-in-the-run-directory.md)),
   except a Task spec revision a Run is started from, written out once in the Task's folder
   ([ADR-draft-a-task-is-planned-in-its-own-chat](docs/adr/draft-a-task-is-planned-in-its-own-chat.md)).
   Glossary and ADR changes belong in the repository. A branch's new ADR is a draft,
   `docs/adr/draft-<slug>.md`, named in text as `ADR-draft-<slug>`, and takes its number
   only when the branch lands ([`docs/internals.md`](docs/internals.md#numbering-a-branchs-adrs)).
6. Collie has one engine, and nothing an older one recorded is carried over
   ([ADR-0027](docs/adr/0027-one-engine-and-a-hard-cutover.md)). No code reads a `run.json`.
7. Docs change in the same merge request as the behavior they describe.
8. A Run proves its outcome ([ADR-0010](docs/adr/0010-a-run-proves-its-outcome.md)):
   evidence is collected against a revision, and no gate is satisfied by an Output field.
   Usage is recorded and never enforced.
9. Steering's design decisions are [ADR-0008](docs/adr/0008-collie-steers-through-the-driver.md)
   (one Dispatcher sends; the host is the only actor over a Run's agents, per
   [ADR-0029](docs/adr/0029-one-host-acts-for-a-run-and-a-workflows-name-decides-nothing.md)) and
   [ADR-0009](docs/adr/0009-the-collie-tab-is-the-herds.md) (one board per Herd, in the
   Home). ADR-0009 supersedes only ADR-0006's sentence about where the Collie tab is
   created. A Run no longer stays in the workspace it was started from: it belongs to its
   Task, and a fresh start opens one of its own unless it is about a Task's work: a merge
   request one of its Runs opened or was given, or a branch one of a Task's Runs was
   placed on ([`CONTEXT.md`](CONTEXT.md), Task).

## Data & Query Rules

Enforced by `collie/no-effect-decode-in-loop`, `collie/no-n-plus-one-query`,
`collie/no-wide-without-rowid`, `collie/no-json-extract-in-where`, and `test/query-plans.test.ts`:

1. **Relational first, JSON last:** promote hot filter, sort, or join fields to real typed, indexed
   columns; never declare `WITHOUT ROWID` on tables storing multi-KB `TEXT` payloads (`line`,
   `data`, `record`, `body`).
2. **Read deltas or materialized state:** never replay append-only journals from `seq = 0` on hot
   host or board paths; query `seq > lastSeq` deltas or current-state projection tables.
3. **One query per batch, zero SQL for warm held Runs:** batch reads with `sql.in(...)`, `factsOf`,
   `linesOf`, and `withHeldBatch`; avoid single-Run SQL or store point reads inside loops.
4. **Hoist codecs and cache decoded results:** define `Schema.decode*` / `Schema.encode*` codecs at
   module or outer scope, never inside loops or iterators, and memoize decoded records by immutable
   reference.
5. **Prove new hot queries:** verify every new hot query path with `EXPLAIN QUERY PLAN` in
   `test/query-plans.test.ts` (zero unindexed `SCAN` or `TEMP B-TREE`) and statement-count
   assertions (`issued(...)`).
