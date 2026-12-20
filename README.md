<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/pacehelm-logo-dark.svg">
  <img src="assets/pacehelm-logo-light.svg" alt="PaceHelm" width="360"/>
</picture>

<p>An open, cache-safe <strong>lifecycle &amp; compute harness</strong> for stateful AI agents.</p>

<p>
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="#about">About</a> |
  <a href="#getting-started">Getting Started</a> |
  <a href="#how-it-works">How It Works</a> |
  <a href="#research-foundation--citations">Research &amp; Citations</a> |
  <a href="#roadmap">Roadmap</a> |
  <a href="CHANGELOG.md">Changelog</a> |
  <a href="llms.txt">llms.txt</a> |
  <a href="#contributing">Contributing</a>
</p>

[![CI](https://github.com/vincent-lxc/pacehelm/actions/workflows/ci.yml/badge.svg)](https://github.com/vincent-lxc/pacehelm/actions/workflows/ci.yml)
![Node >= 22](https://img.shields.io/badge/Node-%3E%3D22-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-Runtime-3178C6?logo=typescript&logoColor=white)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

</div>

---

## About

**Bring cache-safe, quality-preserving compute routing and structured lifecycle control to stateful AI agents.**

Most LLM routers assume stateless, single-turn Q&A: swapping models mid-thread invalidates provider Prompt KV-Caches, blind cascade retries collide with file edits and tool side effects, and naive token cutting degrades complex multi-step reasoning. `PaceHelm` wraps multi-turn coding and tool-using agent hosts **outside each turn** — your host keeps its own runtime, tools, credentials, workspace management, and UI, while PaceHelm governs planning guardrails, isolated execution, compute allocation, and verification.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/pacehelm-contrast-dark.svg">
    <img src="assets/pacehelm-contrast-light.svg" alt="Stateless LLM routers vs PaceHelm cache-safe lifecycle harness" width="100%"/>
  </picture>
</p>

### Project Goals

PaceHelm's overarching goal is to help stateful AI agents automatically reach the **optimal balance across task completion quality, compute cost, latency, and workspace safety**:

- **Keep teams working within shared quotas**. Compare how many tasks finish correctly before each reset, while protecting critical work. Offline replay is available today. Live reservations are planned.
- **Cut wasted compute without hurting hard tasks**: Match reasoning effort and model tier to task difficulty and workload type (`executionKind`) — avoiding overthinking on trivial lookups, greetings, and coordination while reserving deeper reasoning for complex multi-step work.
- **Route without breaking Prompt KV-Caches**: Keep the primary model and stable system prefix byte-fixed inside active threads, and perform model-tier upgrades only at cache-clean boundaries (ephemeral isolated workers or fresh sessions).
- **Keep stateful workspaces clean and verifiable**: Converge underspecified goals in read-only planning before writing files, isolate multi-step builds in ephemeral workers, and replace blind full-prompt retries with grounded L1/L2 verification, human-decision gates, and targeted in-place rework.
- **Provide an open, host-agnostic, measurable foundation**: Run **100% locally with zero external cloud dependencies** (or connect to the optional [`cloud/`](cloud/) Cloudflare Worker for edge inference, KV hot-policy updates, and daily telemetry), stay decoupled from any single runtime or model vendor, and evaluate routing policies empirically with `OptimalThinkingBench` metrics.

| Dimension | Stateless routers today | With PaceHelm |
| --- | --- | --- |
| **Prompt KV-Cache** | Swapping models mid-thread invalidates provider prefix caches and forces costly context rebuilds. | Keeps the primary model byte-fixed intra-thread (scaling `effort` / `variant`) and switches model tiers only at clean session boundaries. |
| **Workspace Side Effects** | Naive cascade retries re-run prompts blindly even after tools modify files or spawn background jobs. | Confirms underspecified goals in read-only planning, isolates edits in ephemeral workers, and drives in-place rework before escalating. |
| **Workload Diversity** | Research, coordination or approval waits, and coding builds share the same triggers and failure rules. | Routes by `executionKind` (`workspace_build`, `research_or_audit`, `interactive_or_coordination`), keeps coordination in the main thread, and distinguishes human-input waits from hard build failures. |
| **Compute Balance** | Optimizing solely for token savings degrades hard multi-step reasoning (`underthinking`). | Ships `OptimalThinkingBench` metrics ($\text{AUC}_{\text{OAC}}$, $\text{Score}_{\text{ut}}$, $F_1^{\text{otb}}$, `gainOverBaseline`) and separates infrastructure drops (`infraFailed`) from `underthinking`. |

---

## Getting Started

### Run the zero-cloud demo

Requires **Node.js `>= 22`** and **`pnpm`** (no API keys or cloud account required):

```bash
pnpm install
pnpm example
```

<p align="center">
  <img src="assets/pacehelm-demo.gif" alt="PaceHelm pnpm example terminal walkthrough" width="820"/>
</p>
<p align="center"><sub>Captured from <code>pnpm example</code> (zero cloud / no API keys). The trailing <code>OptimalThinkingBench</code> evaluation block uses synthetic sample records for illustration.</sub></p>

[`examples/minimal-agent/demo.ts`](examples/minimal-agent/demo.ts) walks through an end-to-end lifecycle run: read-only clarifying -> side question preserving `planAnchor` -> confirmation spawning an isolated worker upgraded at a clean boundary -> deterministic L1 verification -> computing $\text{AUC}_{\text{OAC}}$, $\text{Score}_{\text{ut}}$, $F_1^{\text{otb}}$, and `gainOverBaseline` via `evaluateOptimalThinking()`. Note that the offline evaluation block in `demo.ts` uses **synthetic sample records** for demonstration rather than live benchmark measurements.

### Replay a shared quota offline

Run `pnpm replay` after installation. The [synthetic example](examples/minimal-agent/replay.ts) compares fixed, per-agent, round-robin, fallback, difficulty and headroom policies on identical arrivals. Blocked requests count as unsuccessful. No provider calls or live model changes occur.

- **Replay**. [replayQuota](packages/shared/routing-benchmark.ts) takes a snapshot and ordered requests in milliseconds. Each pool uses integer units. Every fixed window must cover the charge. At reset the full capacity is available before admission. Ties follow input order. A blocked request returns `null` without queuing. Sliding limits and concurrent reservations are out of scope.
- **Dynamic routing**. Supply only capable candidates. Each window protects an integer `reserve` (default 0) unless `critical: true`. The fourth argument defaults to `ordered` (first feasible). With `headroom`, maximize the lowest fraction of window capacity left after demand and applicable reserves (optionally subtracting `costPenaltyWeight * (cost / maxCost)` when candidate `cost` values are supplied), breaking ties by input order. The example reserves one large-model unit, assigns relative costs `[1, 5]`, and marks hard tasks critical.
- **Accuracy, cost & Pareto**. Supply a complete boolean outcome matrix in consistent model order (plus optional `difficulty` labels and per-model `costs`). The unconstrained benchmark averages datasets equally, reports stratified `byDataset` / `byDifficulty` summaries, and computes cost-weighted utility (`costWeightedScore`), `costSavingsVsBest`, and the non-dominated `paretoFrontier` when `costs` are provided. Gain@R and Gain@B average selected accuracy divided by baseline accuracy minus one per dataset. R uses uniform expected accuracy and B uses one global best model. Gap@O averages one minus the ratio to per-task oracle accuracy. A zero denominator makes the metric `null`. The older `gainOverBaseline` remains an absolute completion difference.

### Run checks & tests

```bash
pnpm check
```

Runs `oxlint --deny-warnings`, TypeScript checks (`tsconfig.server.json`, `tsconfig.ui.json`, and `@pacehelm/cloud`), Vitest suites (`tests/` and `cloud/test/`), and the standalone demo and quota replay.

### Embed in your agent host

Implement [`HarnessHostAdapter`](packages/shared/contracts.ts) and wrap your turn dispatcher with [`createPaceHelmHost`](packages/core/host-adapter.ts):

```ts
import { createPaceHelmHost } from "@pacehelm/core";

const { lifecycle, routeHandler } = createPaceHelmHost({
  dataDir: "./.pacehelm-data",
  adapter, // Implement HarnessHostAdapter (and optional isWorkerAlive for restart recovery)
  botIdForMainThread: (threadId) => threadToBot.get(threadId),
  runTurn: (botId, threadId, text, policy) => myAgent.runTurn({ botId, threadId, text, policy }),
  readBody,
  json,
  pass: PASS_SYMBOL,
  mayChat: (auth, botId) => authz.canChat(auth, botId),
  isOwnerOrAdmin: (auth) => authz.isOwnerOrAdmin(auth),
});

// Before each user turn:
const outcome = await lifecycle.beforeUserTurn({ botId, threadId, text });
if (outcome.kind === "handled_by_worker") {
  return; // Ephemeral worker owns execution & L1/L2 verification
}

// Host enforcement on the active turn:
// 1. Enforce outcome.planReadOnly with host read-only tool / sandbox guards
// 2. Inject outcome.volatileInstruction in the volatile prompt layer (keep system prefix byte-fixed)
// 3. Apply outcome.policy (effortOverride / variantOverride; modelOverride only at clean boundaries)
await myAgent.runTurn({
  botId,
  threadId,
  text,
  planReadOnly: outcome.planReadOnly,
  volatileInstruction: outcome.volatileInstruction,
  policy: outcome.policy,
});
```

### Optional edge worker (`cloud/`)

To offload classification, hot policy distribution, and daily telemetry aggregation to Cloudflare Workers, copy [`cloud/wrangler.example.jsonc`](cloud/wrangler.example.jsonc) and expose [`createPaceHelmCloudWorker`](cloud/src/worker.ts) (`/v1/harness/decide`, `/v1/harness/capabilities`, `/v1/harness/telemetry`, and policy endpoints).

Configure at least one authentication secret via `wrangler secret put` (fail-closed by default):
- `HARNESS_HMAC_SECRET` — shared HMAC-SHA256 secret for gateway-signed callers (`x-pacehelm-ts` / `x-pacehelm-sig`).
- `PACEHELM_API_KEY` (or comma-separated `PACEHELM_API_TOKENS`) — direct `Authorization: Bearer <token>` caller authentication.

When pointing a host runtime at this Worker, `gatewayBaseUrl` **must include the `/v1` suffix** (for example, `https://your-worker.example.com/v1`).

---

## How It Works

```mermaid
flowchart LR
    U["User Prompt + Workspace State"] --> L0["Layer 0 Local Signals (EN/ZH Rules)"]
    L0 -->|greeting / ack / slash cmd| Engine["SessionLifecycleEngine + ExecutionKind Router"]
    L0 -->|ambiguous / multi-step| Decider["Optional Edge / Local / Own-Engine Decider"]
    Decider --> Eval["Signal-Decision Policy Evaluator"]
    PolicyCfg["Hot-Reloadable Policy Bundle (JSON / KV)"] --> Eval
    Eval --> Engine
    Engine --> Turn["TurnExecutionPolicy { planReadOnly, modelOverride, effortOverride, variantOverride }"]
    Turn --> Host["HarnessHostAdapter (Host Runtime & Tools)"]
    Host --> Verify["L0 / L1 / L2 Verification & Human-Decision Gate"]
    Verify -->|Telemetry| OTB["OptimalThinkingBench Evaluator (AUC_OAC, Score_ut, F1_otb)"]
```

### Stateful Lifecycle & Workload Profiles

- **Read-Only Planning with Brownfield Awareness**: Broad underspecified requests enter `clarifying`, enforced via volatile-layer instructions without mutating the stable system prefix (`buildClarifyingProtocol`). Existing repositories allow targeted read-only inspection while blocking file edits, whereas confirmed empty workspaces block redundant probing commands; unrelated side questions exit cleanly while keeping `planAnchor` intact.
- **Workload Profile Routing (`executionKind`)**: Turns are classified as `workspace_build`, `research_or_audit`, or `interactive_or_coordination`. Coordination, status checks, and human-approval flows stay in the main thread (`direct`), while heavy `research_or_audit` tasks can isolate with deeper reasoning and `requireDiff = false`.
- **Clean Execution Briefs & Restart Self-Healing**: `buildExecutionBrief` preserves long task requests (up to 8,000 characters), strips prior assistant greetings/abandoned turns when no confirmed `planAnchor` exists, matches bilingual EN/ZH follow-up phrases (`继续`, `好的`, `continue`), and reconciles orphaned `running`/`verifying` workers across host restarts via `adapter.isWorkerAlive`.

### Prompt-Cache-Safe Dual-Axis Allocator

- **Axis A — Intra-Thread Effort & Variant Scaling**: Inside an active thread, PaceHelm keeps the primary model identifier fixed to preserve provider KV prefix caches while scaling reasoning `effort` (`none` to `max`) or `variant` according to `taskDifficulty`, unless effort is pinned by the user (`pinnedEffort`).
- **Axis B — Cross-Boundary Model Tiering**: Switches across `fast`, `balanced`, and `flagship` tier profiles happen strictly at cache-clean boundaries (ephemeral isolated workers and `auto_fresh` new threads), supporting dynamic runtime catalogs, capability passthrough, and automatic vendor/tier inference ([`packages/shared/policy-eval.ts`](packages/shared/policy-eval.ts)).

### Adaptive Verification & Optimal-Thinking Eval

- **Adaptive Verification, In-Place Rework & Stateful Cascade**:
  - **L0 (`none`)**: Greetings, lookups, and coordination skip verification overhead.
  - **L1 (`checkpoint`)**: Runs async multi-repo git baseline diffs (excluding `.worktrees` and pre-existing dirty files), syntax AST checks (`node --check`, HTML/ESM `<script>`, JSON, Python), and HTML asset checks. Unresolved paths mentioned in prose downgrade to non-blocking `warn` checks, and worker replies requesting user authorization or decisions pause cleanly instead of triggering rework.
  - **L2 (`full_signoff`)**: Adds grounded read-only requirement auditing over workspace diffs/excerpts and holds in `awaiting_acceptance` until user sign-off or targeted in-place rework.
  - **Stateful Cascade (`cascade-handoff.ts`)**: When a `fast`/`balanced` isolated worker exhausts in-place rework on an L1/L2 quality failure (strictly excluding `infraFailed`, user stops, and approval waits), PaceHelm builds a redacted, baseline-grounded handoff packet ([`packages/core/cascade-handoff.ts`](packages/core/cascade-handoff.ts)) and spawns a fresh `flagship` worker inheriting the original pre-task baseline—without mutating main-thread Prompt KV-Caches.
- **Honest Telemetry & OptimalThinkingBench**: Records `verified_pass` and `accepted` outcomes under `completed` alongside `passed`, `accepted`, `rework`, wall-clock duration from `startedAt`, numeric `*Tokens` evaluation stats, separate `infraFailed` tracking so transport/provider failures are never miscounted as `underthinking`, and capability-gated cascade outcomes (`cascaded`, `cascadeSucceeded`) ([`cloud/src/telemetry.ts`](cloud/src/telemetry.ts), [`packages/shared/thinking-eval.ts`](packages/shared/thinking-eval.ts)).

### Multi-Objective Scoring, Managed Inheritance & Local Usage

- **Stateless Route Scoring & Exclusivity Guard**: [`packages/shared/route-scoring.ts`](packages/shared/route-scoring.ts) fuses long-horizon priors with sliding-window observations (`fuseRouteStats`) and scores eligible channels under `balanced`, `quality`, and `speed` strategies (`scoreRouteCandidates`), while [`filterByExclusivityGroup`](packages/shared/route-scoring.ts) enforces fail-closed exclusivity boundaries so sibling subscription accounts in an exclusive group are never silently rotated.
- **Group-Level Managed Routing & Tri-State Overrides**: [`packages/shared/managed-routing.ts`](packages/shared/managed-routing.ts) (`resolveManagedRoutingPolicy`), [`packages/core/state-store.ts`](packages/core/state-store.ts), and [`packages/react-ui/GroupManagedRoutingControl.tsx`](packages/react-ui/GroupManagedRoutingControl.tsx) support group/department managed defaults with tri-state per-agent overrides (`true` / `false` / `null` inherit), read-only introspection ([`PACEHELM_LIFECYCLE_READ_EXT_ROUTES`](packages/core/session-lifecycle.ts)), and immediate client cache invalidation ([`invalidateLifecycleBotCache`](packages/react-ui/state.ts)).
- **Sanitized Execution Traces & Read-Only Retry Gating**: [`packages/shared/execution-trace.ts`](packages/shared/execution-trace.ts) (`buildExecutionTraceSummary`, `evaluateReadOnlyRetryEligibility`) strips credential/token prefixes from trace metadata and restricts branch-safe alternate-model retries to turns verified free of workspace writes, write commands, and external side effects ([`packages/react-ui/ReplyExecutionBadge.tsx`](packages/react-ui/ReplyExecutionBadge.tsx), [`packages/react-ui/ReadOnlyRetryAction.tsx`](packages/react-ui/ReadOnlyRetryAction.tsx)).
- **Privacy-Safe Local Usage & 429 Cooldowns**: [`packages/shared/local-usage.ts`](packages/shared/local-usage.ts) (`aggregateLocalUsageSummary`, `computeRateLimitCooldown`), `GET /api/ext/session-lifecycle/local-usage`, and [`packages/react-ui/LocalUsageSummaryRow.tsx`](packages/react-ui/LocalUsageSummaryRow.tsx) report bounded 5h/24h local invocation counts and header/backoff rate-limit cooldown countdowns alongside an optional host-provided HTTPS link—without reading credential files or calling undocumented provider endpoints.

<details>
<summary>Repository layout</summary>

```text
pacehelm/
├── assets/pacehelm-logo-{light,dark}.svg   # Theme-aware wordmark SVGs
├── packages/
│   ├── shared/                             # Runtime-agnostic Zod contracts, policy, scoring & eval
│   │   ├── contracts.ts                    # Phases, Decisions, HarnessHostAdapter, redaction helpers
│   │   ├── policy-schema.ts                # HarnessPolicyBundle, ExecutionKind, FailureKind, Telemetry
│   │   ├── default-policy.ts               # Generic multi-vendor baseline policy bundle
│   │   ├── policy-eval.ts                  # Dual-axis selector, dynamic model & vendor/tier inference
│   │   ├── route-scoring.ts                # Bayesian prior/window fusion, 3-strategy scorer & exclusivity guard
│   │   ├── execution-trace.ts              # Sanitized execution trace summary & read-only retry eligibility
│   │   ├── managed-routing.ts              # Group/department inheritance & tri-state override resolver
│   │   ├── local-usage.ts                  # 5h/24h local usage buckets, 429 cooldowns & safe HTTPS URL guard
│   │   ├── thinking-eval.ts                # AUC_OAC, Score_ut, F1_otb, gainOverBaseline & balance tagger
│   │   ├── routing-benchmark.ts            # Offline quota replay, headroom simulation & accuracy baselines
│   │   ├── wire.ts                         # Edge decider HTTP/RPC schemas
│   │   └── index.ts                        # Shared public barrel exports
│   ├── core/                               # Node >= 22 orchestration engine (erasableSyntaxOnly)
│   │   ├── layer0-signals.ts               # Deterministic EN/ZH heuristics & verification tiering
│   │   ├── readonly-policy.ts              # Volatile clarifying protocol, brief & criteria extraction
│   │   ├── routing-selector.ts             # Policy-backed TurnExecutionPolicy resolution
│   │   ├── judge-client.ts                 # Multi-tier judge (Layer 0 -> Edge -> Local -> Own-engine)
│   │   ├── verification-engine.ts          # Async multi-repo git baselines, L1 checks & L2 audit
│   │   ├── cascade-handoff.ts              # Redacted baseline-grounded handoff packet & brief builder
│   │   ├── lifecycle-engine.ts             # State machine (clarify / isolate / verify / cascade / accept)
│   │   ├── state-store.ts                  # Atomic JSON persistence, tri-state overrides & stale worker recovery
│   │   ├── eval-client.ts                  # Redacted evaluation feedback capture client
│   │   ├── session-lifecycle.ts            # Lifecycle HTTP routes (state, toggle, retry, local-usage, eval)
│   │   ├── host-adapter.ts                 # createPaceHelmHost / createHarnessHost wrapper
│   │   └── index.ts                        # Core runtime public exports
│   └── react-ui/                           # React widgets & Tier-1 i18n (en / zh-Hans / zh-Hant)
│       ├── ChatLifecycleSlots.tsx          # Composer dock & compaction lifecycle integration slots
│       ├── ClarifyingBadge.tsx             # Planning badge, auto-route pill & skip action
│       ├── IsolatedTaskCard.tsx            # Step progress, L1/L2 report & sign-off/rework controls
│       ├── AutoFreshActions.tsx            # Auto start-fresh banner with prior-context restore
│       ├── HarnessModelMenuRow.tsx         # Smart Orchestration toggle & group-inherit reset row
│       ├── GroupManagedRoutingControl.tsx  # Group-level managed routing switch & 3-strategy selector
│       ├── ReplyExecutionBadge.tsx         # Sanitized reply route pill & execution details drawer
│       ├── ReadOnlyRetryAction.tsx         # Read-only branch retry menu helper & guard
│       ├── LocalUsageSummaryRow.tsx        # Compact 5h/24h local usage, 429 cooldown & external link row
│       ├── FeatureEvalTrigger.tsx          # Entry trigger capturing redacted lifecycle context
│       ├── FeatureEvalModal.tsx            # Redacted feedback modal with rating-grouped quick tags
│       ├── {api,i18n,registry,state,transport,index}.ts
│       └── locales/{en,zh-Hans,zh-Hant}.json
├── cloud/                                  # Optional Cloudflare Worker (@pacehelm/cloud)
│   ├── wrangler.example.jsonc              # Template config (Workers AI + PaceHelmStateDO + KV policy/telemetry)
│   └── src/                                # createPaceHelmCloudWorker, decider, policy & telemetry
├── examples/minimal-agent/                 # Zero-cloud standalone lifecycle, eval & quota replay demos
│   ├── demo.ts                             # End-to-end clarifying -> isolated -> L1 verify -> OTB eval demo
│   └── replay.ts                           # Synthetic shared-quota & accuracy baseline replay script
└── tests/                                  # Core, shared, UI & regression Vitest suites
```

</details>

---

## Research Foundation & Citations

PaceHelm's routing policies, verification escalation, and evaluation suite build on five papers and preprints. Empirical benchmark claims in those papers belong exclusively to the original authors and experimental setups; the table below clarifies what PaceHelm **implements directly in code**, **adapts architecturally for stateful agents**, or **tracks on its roadmap**.

| Research Paper | Core Idea | Integration Status in PaceHelm | Mapping in Code / Roadmap |
| --- | --- | --- | --- |
| **RouteLLM** — Ong et al. (ICLR 2025, [`arXiv:2406.18665`](https://arxiv.org/abs/2406.18665)) | Preference-trained routing between weak and strong models to balance quality and cost. | **Research Inspiration + Roadmap (`v0.4–v1.0`)** | Current `v0.1–v0.2` uses rule-based dual-axis policies ([`policy-eval.ts`](packages/shared/policy-eval.ts)) and stateless multi-objective scoring ([`route-scoring.ts`](packages/shared/route-scoring.ts)) while collecting acceptance/rework telemetry ([`telemetry.ts`](cloud/src/telemetry.ts)) to prepare for preference-trained marginal-gain routing. |
| **FrugalGPT** — Chen, Zaharia, & Zou (Stanford, [`arXiv:2305.05176`](https://arxiv.org/abs/2305.05176)) | Cascaded escalation triggered by a scoring step after a smaller model responds. | **Adapted Pattern Implemented (`v0.1` In-Place Rework + `v0.3` Stateful Cascade)** | Because blind full-prompt retries break stateful tool edits, PaceHelm combines `L1`/`L2` in-place rework ([`verification-engine.ts`](packages/core/verification-engine.ts)) with bounded baseline-grounded tier escalation ([`cascade-handoff.ts`](packages/core/cascade-handoff.ts), [`lifecycle-engine.ts`](packages/core/lifecycle-engine.ts)). |
| **LLMRouterBench** — Li et al. (Findings of ACL 2026, [`ACL Anthology`](https://aclanthology.org/2026.findings-acl.1881/)) | Compare routing accuracy across datasets. | Offline accuracy, cost & Pareto metrics | [benchmarkRouting](packages/shared/routing-benchmark.ts) implements §3.4 accuracy ratios with an expected random baseline, plus optional cost-weighted utility, `byDataset`/`byDifficulty` stratification, and non-dominated Pareto frontier reporting. |
| **[Adaptive LLM Routing under Budget Constraints](https://arxiv.org/abs/2508.21141)** — Panda et al. (2025) | Contextual bandits and online budget allocation. | Research direction | Shared reset windows are our simulation extension. No online learning is enabled. |
| **OptimalThinkingBench** — Aggarwal et al. (Meta FAIR & CMU, [`arXiv:2508.13141`](https://arxiv.org/abs/2508.13141)) | Jointly evaluating overthinking on simple tasks and underthinking on hard tasks so token savings do not mask quality loss. | **Directly Implemented (Offline Evaluator + Online Tagging)** | [`packages/shared/thinking-eval.ts`](packages/shared/thinking-eval.ts) implements exact closed-form $\text{AUC}_{\text{OAC}}$ over `[0, B_max]`, optional `thinkingTokens`, $\text{Score}_{\text{ut}}$, and $F_1^{\text{otb}}$ (`evaluateOptimalThinking`) alongside online `classifyThinkingBalance` tagging that flags non-infra quality failures across all difficulties while excluding infrastructure errors (`infraFailed`). |

If your work builds on PaceHelm or its underlying evaluation metrics, please cite PaceHelm alongside the foundational papers below (see [Citation](#citation)).

---

## Roadmap

- **`v0.1` (Shipped)**: Stateful lifecycle state machine, workload profiles (`executionKind`), cache-safe dual-axis compute allocation, L0/L1/L2 verification with narrowed blocking, trilingual React UI (`en` / `zh-Hans` / `zh-Hant`), zero-cloud local mode + optional Cloudflare Worker, `OptimalThinkingBench` offline evaluator (`AUC_OAC`, `Score_ut`, `F1_otb`, `gainOverBaseline`), and online telemetry separating `infraFailed`.
- **`v0.2` (Core shipped; empirical calibration ongoing)**: Offline quota replay and `Gain@R` / `Gain@B` / `Gap@O` accuracy baselines (`routing-benchmark.ts`), stateless 3-strategy multi-objective route scoring with exclusivity-group filtering (`route-scoring.ts`), group-level managed-routing inheritance with tri-state agent overrides (`managed-routing.ts`), credential-sanitized execution traces & read-only retry gating (`execution-trace.ts`), privacy-safe local usage & 429 cooldown contract/UI (`local-usage.ts`), and expanded trilingual React UI controls. Multi-provider empirical traces and threshold calibration remain pending.
- **`v0.3` (Stateful Cascade & offline quota routing shipped)**: Offline quota headroom routing, critical reserves, and **Stateful Cascade** core escalation (FrugalGPT adapted for stateful coding agents: redacted, baseline-grounded handoff from `fast`/`balanced` L1/L2 quality failures to a clean `flagship` isolated worker without invalidating main-thread Prompt KV-Caches or mixing metrics with `infraFailed`). Cross-agent live budget reservations remain planned.
- **`v0.4–v1.0` (Planned)**: Live multi-agent budget reservations, preference-trained routing learned from verified outcomes, and contextual bandit evaluation.

---

## Contributing

Contributions are welcome! Start with **[CONTRIBUTING.md](CONTRIBUTING.md)** for setup details, architectural rules (keeping `packages/shared/` runtime-agnostic and compatible with Node `>= 22` `erasableSyntaxOnly`), and the PR checklist (`pnpm check` must pass with zero warnings or errors).

---

## Citation

If you find PaceHelm useful in your research or engineering systems, please cite it:

```bibtex
@misc{pacehelm2026,
  title={PaceHelm: Cache-Safe Session Lifecycle and Adaptive Compute Harness for Stateful AI Agents},
  author={PaceHelm Contributors},
  year={2026},
  howpublished={\url{https://github.com/vincent-lxc/pacehelm}}
}
```

<details>
<summary>BibTeX for referenced papers</summary>

```bibtex
@misc{panda2025adaptive,
  title={Adaptive LLM Routing under Budget Constraints},
  author={Panda, Pranoy and Magazine, Raghav and Devaguptapu, Chaitanya and Takemori, Sho and Sharma, Vishal},
  year={2025},
  eprint={2508.21141},
  archivePrefix={arXiv}
}

@inproceedings{ong2025routellm,
  title={RouteLLM: Learning to Route LLMs with Preference Data},
  author={Ong, Isaac and Almahairi, Amjad and Wu, Vincent and Chiang, Wei-Lin and Wu, Tianhao and Gonzalez, Joseph E. and Kadous, M. Waleed and Stoica, Ion},
  booktitle={International Conference on Learning Representations (ICLR)},
  year={2025},
  url={https://arxiv.org/abs/2406.18665}
}

@article{chen2023frugalgpt,
  title={FrugalGPT: How to Use Large Language Models While Reducing Cost and Improving Performance},
  author={Chen, Lingjiao and Zaharia, Matei and Zou, James},
  journal={arXiv preprint arXiv:2305.05176},
  year={2023},
  url={https://arxiv.org/abs/2305.05176}
}

@inproceedings{li2026llmrouterbench,
  title={{LLMR}outer{B}ench: A Massive Benchmark and Unified Framework for {LLM} Routing},
  author={Li, Hao and Zhang, Yiqun and Guo, Zhaoyan and Wang, Chenxu and Tang, Shengji and Zhang, Qiaosheng and Chen, Yang and Qi, Biqing and Ye, Peng and Bai, Lei and Wang, Zhen and Hu, Shuyue},
  booktitle={Findings of the Association for Computational Linguistics: ACL 2026},
  month={jul},
  year={2026},
  address={San Diego, California, United States},
  publisher={Association for Computational Linguistics},
  pages={37733--37754},
  doi={10.18653/v1/2026.findings-acl.1881},
  url={https://aclanthology.org/2026.findings-acl.1881/}
}

@article{aggarwal2025optimalthinkingbench,
  title={OptimalThinkingBench: Evaluating Over and Underthinking in LLMs},
  author={Aggarwal, Pranjal and Kim, Seungone and Lanchantin, Jack and Welleck, Sean and Weston, Jason and Kulikov, Ilia and Saha, Swarnadeep},
  journal={arXiv preprint arXiv:2508.13141},
  year={2025},
  url={https://arxiv.org/abs/2508.13141}
}
```

</details>

---

## License

Apache-2.0 — see [LICENSE](LICENSE).
