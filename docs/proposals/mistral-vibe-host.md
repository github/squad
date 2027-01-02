# Proposal: Mistral Vibe Host Support

**Issue:** #2733
**Author:** Frickeldave
**Date:** 2027-01-01
**Status:** Design (spike-validated)

---

## Problem Statement

Squad ships seven host projections (`copilot`, `claude`, `kiro`, `opencode`, `cursor`,
`codex`, `antigravity`) behind `CLIENT_IDS` / `HostProjection`, plus experimental
execution harnesses behind `HarnessAdapter`. Mistral Vibe is missing on both levels.

This proposal covers the **host projection** (`squad init --client vibe`): running a
Squad team natively inside the Mistral Vibe CLI. A Mistral execution harness
(Agents SDK) is a separate, later effort and out of scope here.

The central design constraint was verified empirically: **Vibe subagents cannot use
MCP, connector, or plugin tools and return text-only results.** Squad's canonical
coordinator protocol lets specialists call `squad_state_*` / `squad_decide` directly,
so the Vibe projection must mediate all mutable-state access through the coordinator.

## Verified Platform Findings

Real-tested on Vibe CLI 3.2.10 (Windows, 2027-01-01, headless runs with `--trust`
in a scratch project; desktop app bundle was on 3.2.8 at test time):

| Finding | Status |
|---|---|
| Custom agents as `.vibe/agents/NAME.toml` (primary and `agent_type = "subagent"`) | real-tested |
| Subagents have **no MCP tool access**, text-only results | real-tested (critical) |
| Project config `.vibe/config.toml` loads only in trusted folders; `--trust` grants session trust | real-tested |
| Additive `[[mcp_servers]]` blocks in project config merge with user config | real-tested |
| stdio MCP server end-to-end (load, list, call) | real-tested |
| MCP tool naming: `mcp_<server>.<tool>` (dot notation) | real-tested |
| Headless runs deny approval-requiring tool calls | real-tested |
| Per-tool permission keys `[tools.<server>_<tool>] permission = "always"` | real-tested |
| Project skills `.vibe/skills/<name>/SKILL.md` load and are followable | real-tested |
| Project hooks `.vibe/hooks.toml` (`session_start`, ...) fire | real-tested |
| `--worktree NAME` creates real git worktrees under `$VIBE_HOME/worktrees/<repo>-<hash>/` | real-tested |
| Agent-file model overrides: `active_model` + `thinking`; unknown aliases are hard config errors, **no silent fallback** to the session model | real-tested |
| Parallel spawn of two subagents in one turn | executed; strict timing parallelism not independently verified |
| Background subagents, cancel/resume of subagent runs | **not validated** |
| `http-backend` transport end-to-end | **not validated** (streamable-http MCP servers exist in the wild; Vibe supports them) |
| macOS / Linux | **not tested** (single Windows machine) |

Example model catalog seen on a test account: `mistral-large-4-0` (reasoning
low/medium/high), `mistral-5-0-flash`, `mistral-5-0-nano`, `mistral-medium-latest`,
plus partner models. Thinking levels are model-specific; `thinking` requires
`active_model` in an agent file.

## Proposed Projection

```text
.vibe/agents/squad.toml          # user-facing Squad coordinator (primary agent)
.vibe/agents/<member>.toml       # one subagent per team member (full parity)
.vibe/config.toml                # additive [[mcp_servers]] entry for squad_state (stdio)
.vibe/skills/<name>/SKILL.md     # squad skills (full parity)
.vibe/hooks.toml                 # squad hooks (full parity)
AGENTS.md                        # optional short managed discovery hint
```

Start:

```bash
squad init --client vibe
vibe --agent squad --approval-policy ask
```

The generated config must not set `default_agent` or `auto-approve` globally.
`--client vibe` (and mixes without `copilot`) must produce no Copilot files and
require no Copilot login; without `--client`, Copilot remains the default and
`all` includes Copilot explicitly.

## Dispatch Adapter Design: Coordinator-Mediated State

The host-agnostic core protocol (`coordinator.ts`, items 4, 5, 11) has specialists
call `squad_state_*` / `squad_decide` directly. The Vibe dispatch section
(`STRATEGIES` entry) overrides this for subagents:

```text
Specialist                 Coordinator                 State-Backend
   |                           |                            |
   | local read (static +      |                            |
   | local state files)        |                            |
   |-------------------------->|                            |
   |                           | non-local read             |
   |                           |--------------------------->|
   |                           |                            |
   | structured text handoff   |                            |
   |-------------------------->| validated write            |
   |                           |--------------------------->|
```

- Specialists may read static configuration and **local** state files directly
  (Copilot-near rule); non-local reads and **all** writes to mutable state go
  through the coordinator via `mcp_squad_state.*` tools.
- Specialists return structured text handoffs. Fixed format:

  ```text
  action: merge-decision
  path: .squad/decisions.md
  source: .squad/decisions/inbox/example.md
  reason: Accepted team decision
  content: ...
  ```

- The coordinator validates role, allowed action, allowed path, current state
  backend, and suspicious content; on inbox merges it re-reads before deleting
  the source.
- Scribe never writes directly. Scribe handoffs may only touch `decisions.md`
  and `decisions/inbox/`; casting, config, charters, secrets, and git operations
  are excluded.
- A denied action stays denied (core protocol item 8 applies unchanged).
- Tool names in prompts must use the Vibe form `mcp_squad_state.squad_state_read`
  etc. (dot notation), not the Claude/opencode forms.

## Capability Tokens (proposed, to be validated during MVP)

- `RUNTIME_TOKENS`: `approvals`, `mcp-bridge`, `subagents` — real-tested.
  `background-runs`, `cancel-run`, `cursor-reconnect`, `typed-content-parts` only
  after explicit validation (subagent results are text-only).
- `PROJECTION_TOKENS`: `native-hooks`, `steering-files` — real-tested.
- `TRANSPORTS`: `['mcp-bridge', 'http-backend']` like the other hosts;
  `http-backend` marked not-end-to-end-validated.

## Model Selection

- Members inherit the active Vibe session model by default.
- Validated Mistral overrides (`active_model`, `thinking`) per member via
  `.vibe/agents/<member>.toml`.
- Foreign model IDs from existing charters (Claude/GPT/Copilot) are reported, never
  passed through or silently reinterpreted. The platform rejects unknown aliases as
  hard config errors; Squad must pre-validate and surface this clearly.

## Scope Deviations and Not-Validated Items

- Official surface is the **Vibe CLI only**; Desktop app, web app, and VS Code are
  private test environments, not supported surfaces.
- Background subagents, cancel/resume: not validated; advertise as degraded until
  interactively tested.
- `http-backend` end-to-end, macOS/Linux, rollback detail against Vibe's own config
  writes (Vibe discards comments when it saves settings itself): not validated.
- The MVP does not solve host-agnostic open Squad gaps (GitLab, Azure DevOps,
  marketplace features unsupported on all hosts).

## Specification Changes Required (v0.2 → v0.3)

- `packages/squad-sdk/src/client/adapters/types.ts`: `CLIENT_IDS`, `ClientId`.
- `capabilities.ts`: `RUNTIME_TOKENS`, `PROJECTION_TOKENS`, `TRANSPORTS` entries.
- `coordinator.ts`: `STRATEGIES` dispatch section for `vibe`.
- `adapters.ts`: `HOST_PROJECTIONS` entry; `adapter-contract.ts` host kind and
  agent/MCP anchors; CLI help and next steps.
- `docs/specification/client-harness-adapters` v0.3 and the `README.md`
  dependency graph.
- `test-fixtures/spec/suite-v0.3/`: `capability-matrix.json`,
  `host-feature-matrix.json`, `golden-trace.json`, `upgrade-matrix.json`,
  `preview-tarball-matrix.json`.

## Acceptance Criteria (MVP summary)

1. `squad init --client vibe` produces no Copilot files; Vibe works without a
   Copilot login.
2. Init, upgrade, sync, and rollback are idempotent and preserve foreign config.
3. The real Vibe coordinator loads team, routing, and `squad_state_health`.
4. Local reads, non-local reads, and coordinator-mediated writes follow the rules
   above; Scribe never writes directly.
5. All existing state backends and worktree scenarios of the Copilot reference
   scope are tested.
6. Session model, validated Mistral overrides, and thinking work as specified.
7. Start with `ask` works; denied actions stay denied; no implicit auto-approve.
8. Real-tested vs. not-tested platforms are reported separately in the host
   feature matrix.
9. Build, typecheck, test, lint, and documentation checks pass.

## Open Questions for Maintainers

1. Is coordinator-mediated persistence (specialists deliver structured reports,
   only the coordinator writes via `squad_state`) compatible with Squad's backend
   and governance model?
2. What are the requirements for `squad init --client vibe` to work without any
   Copilot scaffolding?
3. Should the spec bump to client-harness-adapters v0.3 be split into a separate
   PR before the Vibe projection lands?
