# ADR-0068: Work routes by role and domain across a model pool

**Status: accepted.**

Each Operation declares its `role` and optionally its work `domain`. When an operator populates the `models` pool setting, Collie selects the highest-ranked available Model in that pool for the `(role, domain)` pair and uses the remaining eligible pool entries as its fallback chain before global `fallbacks`. When `models` is empty, Collie keeps the single `harness`/`model` default with zero configuration.

## Context

Three structural constraints prevented operators with multiple Harnesses and Models from routing work to the strongest Model for each task:

1. Shipped Workflows pinned `harness: "claude"` and `model: "opus"` in their definitions, which sat above operator configuration in [ADR-0030](0030-a-workflow-is-one-definition-and-its-agent-is-decided-in-scope.md)'s preference fold.
2. [ADR-0049](0049-work-goes-to-an-agent-with-usage-left.md)'s `fallbacks` setting was a single flat list that activated only when a Subscription became Exhausted, not by model suitability.
3. Workflows such as `implement` treated every slice as one undifferentiated `implementer` role, even though frontend UI work, backend services, DevOps infrastructure, performance tuning, planning, and code review favor different Models.

Operators had to fork and maintain local overrides for every shipped Workflow whenever they added or changed a Model, and multi-domain Runs could not route backend and frontend tickets to different Models.

## Decision

**D1. Decouple work requirements from the operator's `models` pool.** Shipped Workflows no longer hardcode `claude` or `opus`. They declare only their `role`s and effort hints (for example, `high` for planning, architecture, investigation, review, tuning, and retrospective). Operators list the Harnesses and Models they pay for in one shared `models` setting (a comma-separated list of `harness` or `harness/model` entries). When `models` is empty, every Operation resolves to the configured `harness`/`model` default (`claude`/`opus`), and legacy `fallbacks` continues to act only as the exhaustion fallback chain without altering primary Models.

**D2. Layer auto-routing inside ADR-0030's preference fold.** Auto-routing sits at the operator-configuration layer of [ADR-0030](0030-a-workflow-is-one-definition-and-its-agent-is-decided-in-scope.md). Explicit Workflow overrides (such as a user fork), Run-level `--harness`/`--model`/`--effort`, `withAgents(...)`, and call-level `agentWork` options still win above it. Operators can override a single role or `(role, domain)` pair without forking any Workflow by setting `role_models` (a JSON map from `<role>` or `<role>:<domain>` to an ordered list of `harness` or `harness/model` entries, where `<role>:<domain>` takes precedence over `<role>`).

**D3. Rank pool candidates by `(role, domain)` and resolve against the live Harness catalogue.** A closed vocabulary of six work domains (`frontend`, `design`, `backend`, `devops`, `performance`, `general`) drives a pure capability table in `src/routing.ts`:

- `implementer` (`frontend`, `design`, `general`) and `generalist`: `claude/opus` → `opencode/deepseek-v4.1-flash` → `antigravity/gemini-4-neon-medium` → `codex/gpt-6.3-astra`.
- `implementer` (`backend`): `antigravity/gemini-4-neon-medium` → `claude/opus` → `opencode/deepseek-v4.1-flash` → `codex/gpt-6.3-astra`.
- `implementer` (`devops`), `renovate`, `release`, and `healer`: `antigravity/gemini-4-neon-medium` → `opencode/deepseek-v4.1-flash` → `claude/opus` → `codex/gpt-6.3-astra`.
- `implementer` (`performance`) and `tuner`: `antigravity/gemini-4-neon-high` → `claude/opus` → `opencode/deepseek-v4.1-flash` → `codex/gpt-6.3-astra`.
- `planner`: `claude/opus` (`high`) → `antigravity/gemini-4-neon-high` (`high`) → `opencode/deepseek-v4.1-flash` → `codex/gpt-6.3-astra` (`high`).
- `architect`, `investigator`, and `retrospective`: `antigravity/gemini-4-neon-high` (`high`) → `claude/opus` (`high`) → `opencode/deepseek-v4.1-flash` → `codex/gpt-6.3-astra` (`high`).
- `reviewer`: `codex` / `pi/openai-codex/gpt-6.3-astra` (`high`) → `antigravity/gemini-4-neon-high` (`high`) → `claude/opus` (`high`) → `opencode/deepseek-v4.1-flash`.

Role effort defaults are `high` for `planner`, `architect`, `reviewer`, `investigator`, `tuner`, `retrospective`, and `performance`-domain work, and `medium` otherwise. Each pool entry resolves against the Machine's live Harness catalogue: family prefixes match tier variants (for example, `antigravity/gemini-4-neon` resolves to `gemini-4-neon-high` at `high` effort and `gemini-4-neon-medium` at `medium` effort), and `effort` is omitted (`null`) for Harnesses that do not accept an effort flag (such as `opencode`).

**D4. Combine capability routing with ADR-0049's Subscription exhaustion fallback.** The remaining eligible Models in the ranked `(role, domain)` chain become the Operation's fallback chain before global `fallbacks`. Using [ADR-0049](0049-work-goes-to-an-agent-with-usage-left.md)'s `roomFor` check, Collie skips Exhausted Subscriptions before launch and falls back mid-work through the same chain without holding the Run.

**D5. Prefer cross-vendor review automatically.** When `role` is `reviewer` and the preceding `implementer` or `planner` passed its provider (`avoidProvider`), candidates drawing on that same Subscription or provider are moved behind eligible candidates on other providers. If no other provider has room, the same provider remains in the chain so work never stalls.

**D6. Infer repository stack domains and support single-domain plan tickets.** An Operation resolves its domain in strict precedence order:

1. Explicit `domain` on the `agentWork` call or the ticket's `**Domain:** <domain>` header.
2. Explicit `domain` in `.collie/project.json` in the checkout.
3. Fast, deterministic top-level marker inspection of the checkout (`src/repo-domain.ts`): frontend frameworks and configs (`frontend`), Terraform/Helm/Kubernetes/Ansible/CI-only repos (`devops`), backend language and API markers without frontend markers (`backend`), and mixed or monorepo checkouts (`general`).
4. Opt-in fallback classification through the Gemini Decisions API (`gemini-decision-2`, configured via `decision_api_key` or `GEMINI_API_KEY`, and `decision_model`) when steps 1–3 produce `general` and a prompt summary is present. The classifier fails open to `general` on missing keys, network or HTTP errors, timeouts, or confidence below `0.6`, so it never blocks or fails a Run.

The `plan` Workflow and `planner` Persona instruct the planner to assign one primary `**Domain:**` per ticket and split cross-domain work along domain boundaries without creating artificial micro-tickets. Invalid `**Domain:**` headers are refused at plan validation before any agent starts.

**D7. Route every slice independently without changing a running Harness.** [ADR-0030](0030-a-workflow-is-one-definition-and-its-agent-is-decided-in-scope.md) forbids changing a running conversation's Harness. In `implement`, each slice starts a fresh builder agent (`build` for the first slice, `build-<stem>` taking over via Hand-over for each subsequent slice) with `domain` set from the ticket's `**Domain:**` header or the repository stack domain. Because each slice starts fresh, backend, frontend, devops, and performance tickets route to their strongest Models without changing a running conversation's Harness.

**D8. Keep routing deterministic and inspectable.** Every `.agent` Activity records a `routing` provenance object (`{ role, domain, source }`, where `source` is `auto`, `role-override`, `explicit`, or `default`) alongside the resolved `AgentChoice` so replays remain deterministic and older records without `routing` still decode. Operators inspect the live resolved chains for every role and domain on a Machine with `collie routing [--domain <domain>] [--json]`.

## Consequences

- A new user with only Claude Code installed configures nothing and gets `claude/opus` on every shipped Workflow.
- Adding a Harness or Model to `models` immediately routes suitable roles and domains to it and adds it to fallback chains across all shipped Workflows without forking them.
- Multi-domain plans route backend, frontend, devops, and performance tickets to their strongest Models while handing over cleanly between slices and preserving cross-vendor review on every slice.
- User forks, Run flags, `withAgents`, and `role_models` remain explicit overrides above auto-routing.
- Opt-in `gemini-decision-2` classification stays strictly off until the operator supplies a Gemini API key, and never fails a Run if the external endpoint is unavailable.
