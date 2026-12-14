<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/pacegate-logo-dark.svg">
  <img src="assets/pacegate-logo-light.svg" alt="PaceGate" width="360"/>
</picture>

<p>An open, cache-safe <strong>lifecycle &amp; compute harness</strong> for stateful AI agents.</p>

<p>
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="#getting-started">Getting Started</a> |
  <a href="#how-it-works">How It Works</a> |
  <a href="#latest-news">Latest News</a> |
  <a href="#research-foundation--citations">Research &amp; Citations</a> |
  <a href="#roadmap">Roadmap</a> |
  <a href="#contributing">Contributing</a>
</p>

[![CI](https://github.com/vincent-lxc/pacegate/actions/workflows/ci.yml/badge.svg)](https://github.com/vincent-lxc/pacegate/actions/workflows/ci.yml)
![Node >= 22](https://img.shields.io/badge/Node-%3E%3D22-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-Runtime-3178C6?logo=typescript&logoColor=white)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

</div>

---

## About

**Cache-safe compute routing that respects agent state.**

`PaceGate` wraps multi-turn coding and tool-using agent hosts **outside each turn** — combining deterministic local heuristics, read-only planning guardrails, ephemeral isolated execution workers, signal-driven verification loops, and a **Prompt-Cache-Safe Dual-Axis Allocator**.

Your host keeps its agent runtime, tools, credentials, workspace management, and UI. `PaceGate` coordinates lifecycle phases (`direct`, `clarifying`, `executing_isolated`, `verifying`, `awaiting_fix`, `awaiting_acceptance`), reasoning and model-tier policies, and redacted evaluation telemetry.

It runs **100% locally with zero external cloud dependencies** via deterministic Layer 0 rules (plus optional local or host-engine classification), or connects to the optional [`cloud/`](cloud/) Cloudflare Worker for edge inference, KV hot-policy updates, and daily telemetry buckets.

| Dimension | Stateless routers today | With PaceGate |
| --- | --- | --- |
| **Prompt KV-Cache** | Swapping models mid-thread invalidates provider prefix caches and forces costly context rebuilds. | Keeps the primary model byte-fixed intra-thread (scaling `effort` / `variant`) and switches model tiers only at clean session boundaries. |
| **Workspace Side Effects** | Naive cascade retries re-run prompts blindly even after tools modify files or spawn background jobs. | Confirms underspecified goals in read-only planning, isolates edits in ephemeral workers, and drives in-place rework before escalating. |
| **Workload Diversity** | Research, coordination or approval waits, and coding builds share the same triggers and failure rules. | Routes by `executionKind` (`workspace_build`, `research_or_audit`, `interactive_or_coordination`), keeps coordination in the main thread, and distinguishes human-input waits from hard build failures. |
| **Compute Balance** | Optimizing solely for token savings degrades hard multi-step reasoning (`underthinking`). | Ships `OptimalThinkingBench` metrics ($\text{AUC}_{\text{OAC}}$, $\text{Score}_{\text{ut}}$, $F_1^{\text{otb}}$, `Gain@Std`) and separates infrastructure drops (`infraFailed`) from `underthinking`. |

---

## Getting Started

### Run the zero-cloud demo

Requires **Node.js `>= 22`** and **`pnpm`** (no API keys or cloud account required):

```bash
pnpm install
pnpm example
```

[`examples/minimal-agent/demo.ts`](examples/minimal-agent/demo.ts) walks through an end-to-end lifecycle run: read-only clarifying -> side question preserving `planAnchor` -> confirmation spawning an isolated worker upgraded at a clean boundary -> deterministic L1 verification -> computing $\text{AUC}_{\text{OAC}}$, $\text{Score}_{\text{ut}}$, $F_1^{\text{otb}}$, and `Gain@Std` via `evaluateOptimalThinking()`. Note that the offline evaluation block in `demo.ts` uses **synthetic sample records** for demonstration rather than live benchmark measurements.

### Run checks & tests

```bash
pnpm check
```

Runs `oxlint --deny-warnings`, TypeScript checks (`tsconfig.server.json`, `tsconfig.ui.json`, and `@pacegate/cloud`), Vitest suites (`tests/` and `cloud/test/`), and the standalone demo.

### Embed in your agent host

Implement [`HarnessHostAdapter`](packages/shared/contracts.ts) and wrap your turn dispatcher with [`createPaceGateHost`](packages/core/host-adapter.ts):

```ts
import { createPaceGateHost } from "pacegate/core";

const { lifecycle, routeHandler } = createPaceGateHost({
  dataDir: "./.pacegate-data",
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

To offload classification, hot policy distribution, and daily telemetry aggregation to Cloudflare Workers, copy [`cloud/wrangler.example.jsonc`](cloud/wrangler.example.jsonc) and expose [`createPaceGateCloudWorker`](cloud/src/worker.ts) (`/v1/harness/decide`, `/v1/harness/capabilities`, `/v1/harness/telemetry`, and policy endpoints).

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

- **Axis A — Intra-Thread Effort & Variant Scaling**: Inside an active thread, PaceGate keeps the primary model identifier fixed to preserve provider KV prefix caches while scaling reasoning `effort` (`none` to `max`) or `variant` according to `taskDifficulty`, unless effort is pinned by the user (`pinnedEffort`).
- **Axis B — Cross-Boundary Model Tiering**: Switches across `fast`, `balanced`, and `flagship` tier profiles happen strictly at cache-clean boundaries (ephemeral isolated workers and `auto_fresh` new threads), supporting dynamic runtime catalogs, capability passthrough, and automatic vendor/tier inference ([`packages/shared/policy-eval.ts`](packages/shared/policy-eval.ts)).

### Adaptive Verification & Optimal-Thinking Eval

- **Narrowed Verification & Human-Input Gate**:
  - **L0 (`none`)**: Greetings, lookups, and coordination skip verification overhead.
  - **L1 (`checkpoint`)**: Runs async multi-repo git baseline diffs (excluding `.worktrees` and pre-existing dirty files), syntax AST checks (`node --check`, HTML/ESM `<script>`, JSON, Python), and HTML asset checks. Unresolved paths mentioned in prose downgrade to non-blocking `warn` checks, and worker replies requesting user authorization or decisions pause cleanly instead of triggering rework.
  - **L2 (`full_signoff`)**: Adds grounded read-only requirement auditing over workspace diffs/excerpts and holds in `awaiting_acceptance` until user sign-off or targeted in-place rework.
- **Honest Telemetry & OptimalThinkingBench**: Records `verified_pass` and `accepted` outcomes under `completed` alongside `passed`, `accepted`, `rework`, wall-clock duration from `startedAt`, numeric `*Tokens` evaluation stats, and separate `infraFailed` tracking so transport/provider failures are never miscounted as `underthinking` ([`cloud/src/telemetry.ts`](cloud/src/telemetry.ts), [`packages/shared/thinking-eval.ts`](packages/shared/thinking-eval.ts)).

<details>
<summary>Repository layout</summary>

```text
pacegate/
├── assets/pacegate-logo-{light,dark}.svg   # Theme-aware wordmark SVGs
├── packages/
│   ├── shared/                             # Runtime-agnostic Zod contracts, policy & thinking eval
│   │   ├── contracts.ts                    # Phases, Decisions, HarnessHostAdapter, redaction helpers
│   │   ├── policy-schema.ts                # HarnessPolicyBundle, ExecutionKind, FailureKind, Telemetry
│   │   ├── default-policy.ts               # Generic multi-vendor baseline policy bundle
│   │   ├── policy-eval.ts                  # Dual-axis selector, dynamic model & vendor/tier inference
│   │   ├── thinking-eval.ts                # AUC_OAC, Score_ut, F1_otb, Gain@Std & balance tagger
│   │   └── wire.ts                         # Edge decider HTTP/RPC schemas
│   ├── core/                               # Node >= 22 orchestration engine (erasableSyntaxOnly)
│   │   ├── layer0-signals.ts               # Deterministic EN/ZH heuristics & verification tiering
│   │   ├── readonly-policy.ts              # Volatile clarifying protocol, brief & criteria extraction
│   │   ├── routing-selector.ts             # Policy-backed TurnExecutionPolicy resolution
│   │   ├── judge-client.ts                 # Multi-tier judge (Layer 0 -> Edge -> Local -> Own-engine)
│   │   ├── verification-engine.ts          # Async multi-repo git baselines, L1 checks & L2 audit
│   │   ├── lifecycle-engine.ts             # State machine (clarify / isolate / verify / accept / compact)
│   │   ├── state-store.ts                  # Atomic JSON persistence & stale worker tracking
│   │   ├── eval-client.ts                  # Redacted evaluation feedback capture client
│   │   ├── session-lifecycle.ts            # Lifecycle HTTP routes & coordinator factory
│   │   └── host-adapter.ts                 # createPaceGateHost / createHarnessHost wrapper
│   └── react-ui/                           # React widgets & Tier-1 i18n (en / zh-Hans / zh-Hant)
│       ├── ClarifyingBadge.tsx             # Planning badge, auto-route pill & skip action
│       ├── IsolatedTaskCard.tsx            # Step progress, L1/L2 report & sign-off/rework controls
│       ├── AutoFreshActions.tsx            # Auto start-fresh banner with prior-context restore
│       ├── HarnessModelMenuRow.tsx         # Smart Orchestration toggle row
│       ├── FeatureEvalModal.tsx            # Redacted feedback modal with rating-grouped quick tags
│       └── locales/{en,zh-Hans,zh-Hant}.json
├── cloud/                                  # Optional Cloudflare Worker (@pacegate/cloud)
│   ├── wrangler.example.jsonc              # Template config (Workers AI + KV policy/telemetry)
│   └── src/                                # createPaceGateCloudWorker, decider, policy & telemetry
├── examples/minimal-agent/                 # Zero-cloud standalone lifecycle & eval demo
└── tests/                                  # Core, shared, UI & regression Vitest suites
```

</details>

---

## Latest News

- `[2026/12/14]` **CI Workflow on Main & PRs** ([PR #1](https://github.com/vincent-lxc/pacegate/pull/1)) — Added GitHub Actions checks running `pnpm check` (`oxlint`, `tsc`, core & cloud Vitest, standalone demo) on every push to `main` and pull request.
- `[2026/12/14]` **Infrastructure Failure Separation in Telemetry** ([PR #7](https://github.com/vincent-lxc/pacegate/pull/7)) — Distinguished runtime/infrastructure errors (`failureKind: "infra"`, `infraFailed` KV counters) from quality failures so transport drops no longer skew `underthinking` metrics.
- `[2026/12/13]` **Dynamic Model Routing & Capability Passthrough** ([PR #6](https://github.com/vincent-lxc/pacegate/pull/6)) — Hardened dynamic runtime catalog passthrough and automatic vendor/tier inference across heterogeneous providers.
- `[2026/12/13]` **Trilingual React UI & Locale Normalization** ([PR #5](https://github.com/vincent-lxc/pacegate/pull/5)) — Completed Traditional Chinese (`zh-Hant`) alongside `en` and `zh-Hans`, normalized locale tags, and separated eval quick tags by rating (`good` / `bad` / `suggestion`).
- `[2026/12/11]` **Workload Profiles, Narrowed Blocking & Multi-Repo Diffing** ([PR #4](https://github.com/vincent-lxc/pacegate/pull/4)) — Added `executionKind` routing, non-blocking prose-path warnings, async multi-repo git baseline diffs, host-assisted dead-worker recovery, Chinese follow-up matching, and numeric token-stat preservation.

<details>
<summary>Earlier updates</summary>

- `[2026/12/11]` **Isolated Worker Interruption & Concurrency Hardening** ([PR #3](https://github.com/vincent-lxc/pacegate/pull/3)) — Added per-thread `beforeUserTurn` locking, clean parent interruption teardown, and host adapter APIs.
- `[2026/12/11]` **Existing-Project Read-Only Planning & Git Baselines** ([PR #2](https://github.com/vincent-lxc/pacegate/pull/2)) — Added brownfield workspace probing, targeted read-only inspection during planning, and git HEAD/dirty baselines for L1 verification.
- `[2026/12/10]` **Initial Open-Source Release (`v0.1`)** — Published `packages/shared`, `packages/core`, `packages/react-ui`, optional `@pacegate/cloud` worker, and zero-cloud demo under Apache-2.0.

</details>

---

## Research Foundation & Citations

PaceGate's routing policies, verification escalation, and evaluation suite build on four published research works. Empirical benchmark claims in those papers belong exclusively to the original authors and experimental setups; the table below clarifies what PaceGate **implements directly in code**, **adapts architecturally for stateful agents**, or **tracks on its roadmap**.

| Research Paper | Core Idea | Integration Status in PaceGate | Mapping in Code / Roadmap |
| --- | --- | --- | --- |
| **RouteLLM** — Ong et al. (ICLR 2025, [`arXiv:2406.18665`](https://arxiv.org/abs/2406.18665)) | Preference-trained routing between weak and strong models to balance quality and cost. | **Research Inspiration + Roadmap (`v0.4–v1.0`)** | Current v0.1 uses policy rules at clean session boundaries ([`policy-eval.ts`](packages/shared/policy-eval.ts)) and collects acceptance/rework telemetry ([`telemetry.ts`](cloud/src/telemetry.ts)) to prepare for preference-trained marginal-gain routing. |
| **FrugalGPT** — Chen, Zaharia, & Zou (Stanford, [`arXiv:2305.05176`](https://arxiv.org/abs/2305.05176)) | Cascaded escalation triggered by a scoring step after a smaller model responds. | **Adapted Pattern (In-Place Rework Implemented; Tier Cascade in `v0.3`)** | Because blind full-prompt retries break stateful tool edits, PaceGate adapts quality-gated escalation into `L1`/`L2` in-place rework ([`verification-engine.ts`](packages/core/verification-engine.ts), [`lifecycle-engine.ts`](packages/core/lifecycle-engine.ts)), with clean cross-tier escalation planned for `v0.3`. |
| **LLMRouterBench** — Li et al. (Findings of ACL 2026, [`ACL Anthology`](https://aclanthology.org/2026.findings-acl.1881/)) | Unified multi-model, multi-baseline routing evaluation protocol and baseline gain comparisons. | **Partially Implemented (`Gain@Std` Implemented; Suite in `v0.2`)** | `evaluateOptimalThinking()` computes relative completion and cost deltas (`gainOverBaseline`, `costDeltaPct`) over fixed baselines ([`thinking-eval.ts`](packages/shared/thinking-eval.ts)); an automated multi-provider agent benchmark harness is planned for `v0.2`. |
| **OptimalThinkingBench** — Aggarwal et al. (Meta FAIR & CMU, [`arXiv:2508.13141`](https://arxiv.org/abs/2508.13141)) | Jointly evaluating overthinking on simple tasks and underthinking on hard tasks so token savings do not mask quality loss. | **Directly Implemented (Offline Evaluator + Online Tagging)** | [`packages/shared/thinking-eval.ts`](packages/shared/thinking-eval.ts) implements $\text{AUC}_{\text{OAC}}$, $\text{Score}_{\text{ut}}$, and $F_1^{\text{otb}}$ (`evaluateOptimalThinking`) alongside online `classifyThinkingBalance` tagging that excludes infrastructure errors (`infraFailed`). |

If your work builds on PaceGate or its underlying evaluation metrics, please cite PaceGate alongside the foundational papers below (see [Citation](#citation)).

---

## Roadmap

- **`v0.1` (Current)**: Stateful lifecycle state machine, workload profiles (`executionKind`), cache-safe dual-axis compute allocation, L0/L1/L2 verification with narrowed blocking, trilingual React UI (`en` / `zh-Hans` / `zh-Hant`), zero-cloud local mode + optional Cloudflare Worker, `OptimalThinkingBench` offline evaluator (`AUC_OAC`, `Score_ut`, `F1_otb`, `Gain@Std`), and online telemetry separating `infraFailed`.
- **`v0.2`**: Automated online over/underthinking threshold calibration and a reproducible multi-provider coding, planning, and verification benchmark suite (`LLMRouterBench` protocol).
- **`v0.3`**: **Stateful Cascade** (FrugalGPT adapted for coding agents) — inspect workspace diffs and remaining verification gaps when a `fast`/`balanced` worker fails L1/L2 checks, then escalate cleanly to a `flagship` tier without discarding partial workspace state.
- **`v0.4 – v1.0`**: **Marginal-Gain Preference Router** (RouteLLM) trained on real acceptance/rework outcomes with an explicit cost-vs-quality budget parameter (`alpha`) and standard adapters for common agent runtimes.

---

## Contributing

Contributions are welcome! Start with **[CONTRIBUTING.md](CONTRIBUTING.md)** for setup details, architectural rules (keeping `packages/shared/` runtime-agnostic and compatible with Node `>= 22` `erasableSyntaxOnly`), and the PR checklist (`pnpm check` must pass with zero warnings or errors).

---

## Citation

If you find PaceGate useful in your research or engineering systems, please cite it:

```bibtex
@misc{pacegate2026,
  title={PaceGate: Cache-Safe Session Lifecycle and Adaptive Compute Harness for Stateful AI Agents},
  author={PaceGate Contributors},
  year={2026},
  howpublished={\url{https://github.com/vincent-lxc/pacegate}}
}
```

<details>
<summary>BibTeX for referenced papers</summary>

```bibtex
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
