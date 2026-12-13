# PaceGate

**Cache-Safe Session Lifecycle & Adaptive Compute Harness for Stateful AI Agents**

*Built by the MeldBots team · Apache-2.0*

`PaceGate` wraps multi-turn AI coding and productivity agent hosts **outside each turn** — combining deterministic 0 ms signals, read-only planning guardrails, ephemeral isolated execution workers, signal-driven L0/L1/L2 verification loops, and a **Prompt-Cache-Safe Dual-Axis Allocator** across heterogeneous engines (`OpenAI / Codex`, `Anthropic / Claude`, `Google / Gemini`, `xAI / Grok`, and OpenAI-compatible runtimes).

---

## Why PaceGate Exists

Most LLM routers assume **stateless single-turn API calls**. Stateful coding and tool-using agents break those assumptions in three ways:

1. **Switching models mid-thread destroys Prompt KV-Cache.**
   Multi-turn coding sessions commonly hit 85–95%+ cached input tokens by Turn 2. Naively swapping between a "strong" and "weak" model mid-conversation invalidates provider KV prefix caches and forces expensive context rebuilds.
2. **Simple "cascade and retry" breaks when tools mutate files.**
   In single-turn QA, if a cheap model gives a weak answer you can re-run the prompt on a flagship model. In coding agents, the worker may already have edited workspace files, spawned background servers, or partially solved the task.
3. **Underspecified prompts trigger premature edits, while simple lookups trigger overthinking.**
   Broad goals (`"build me a Pomodoro app"`) cause agents to guess architecture and pollute the workspace, whereas trivial lookups (`"what HTTP status is 422?"`) burn heavy reasoning budgets.

### How PaceGate Solves All Three

1. **Stateful Plan → Isolated Execute → Adaptive Verify/Sign-Off Loop**
   - **Read-Only Clarifying (`clarifying`)**: Broad requests enter read-only planning enforced at the volatile prompt layer (keeping the stable system prefix byte-identical for KV-Cache hits) plus host sandbox guards. Side questions cleanly exit clarifying without discarding the accumulated `planAnchor`.
   - **Ephemeral Isolated Execution (`executing_isolated`)**: Confirmed plans spawn an isolated worker session with a distilled Execution Brief, keeping main-thread context compact.
   - **Signal-Driven Adaptive Verification (`verifying` / `awaiting_acceptance`)**:
     - **L0 (`none`)**: Greetings, Q&A, and trivial edits skip verification at 0 ms overhead.
     - **L1 (`checkpoint`)**: Prototypes and single-module tasks run fast deterministic artifact, syntax (`node --check`, `<script>` ESM/JS AST parsing, JSON, Python), and HTML local-asset checks, auto-reworking 1 round on failure before closing cleanly.
     - **L2 (`full_signoff`)**: Release-grade, multi-role, or multi-viewport (desktop + mobile) builds add read-only independent requirement auditing grounded in workspace diffs/excerpts and hold in `awaiting_acceptance` until user sign-off — or **0 ms targeted rework** inside the retained worker if the user requests changes.
   - **Phase-Closed Warm Compaction & Auto Start-Fresh**: Natural phase closures trigger proactive compaction, and unrelated topic shifts automatically start a clean context with one-click undo (`Resend with prior context`).

2. **Prompt-Cache-Safe Dual-Axis Compute Allocation**
   - **Axis A — Intra-Thread Effort/Variant Tuning (Cache-Safe)**: Inside an active thread, PaceGate keeps the primary model byte-fixed to protect provider KV-Cache while dynamically scaling reasoning `effort` (`low` / `medium` / `high` / `xhigh`) or `variant` based on estimated `taskDifficulty` (unless pinned by the user).
   - **Axis B — Cross-Boundary Model Tiering (Cache-Clean)**: Model tier switches (`fast` / `balanced` / `flagship`) within the same provider family happen **only** at clean session boundaries (ephemeral isolated workers, `auto_fresh` / new threads) via a hot-reloadable policy bundle (`HarnessPolicyBundle`).

3. **Optimal-Thinking & Routing Evaluation Built In (`packages/shared/thinking-eval.ts`)**
   - Ships a zero-dependency evaluator computing Overthinking-Adjusted Completion ($\text{AUC}_{\text{OAC}}$), Underthinking Score ($\text{Score}_{\text{ut}}$), their harmonic mean ($F_1^{\text{otb}}$), and relative baseline gain (`Gain@Std`), paired with deterministic online telemetry tagging (`optimal` / `overthinking` / `underthinking`).

4. **Edge or Zero-Cloud Pluggable Decider**
   - Works **100% locally with zero external cloud services** (0 ms deterministic Layer 0 heuristics + optional local/BYO small model fallback), or connects to an optional Cloudflare Worker (`cloud/`) running edge Workers AI + KV hot policy updates.

---

## Architecture Overview

```mermaid
flowchart LR
    U["User Prompt + Thread Context"] --> L0["Layer 0 Signals (0ms ZH/EN Rules)"]
    L0 -->|ambiguous / multi-step| Decider["Optional Edge / Local Fast Decider"]
    L0 -->|greeting / ack / slash cmd| Engine["SessionLifecycleEngine + RoutingSelector"]
    Decider --> Eval["Signal-Decision Policy Evaluator"]
    KV["Hot-Reloadable Policy Bundle (JSON / KV)"] --> Eval
    Eval --> Engine
    Engine --> Policy["TurnExecutionPolicy { planReadOnly, modelOverride, effortOverride, variantOverride }"]
    Policy --> Host["HarnessHostAdapter (Any Agent Runtime)"]
    Host --> Verify["L0 / L1 / L2 Verification & Acceptance Loop"]
    Verify -->|Telemetry| OTB["OptimalThinking Evaluator (AUC_OAC, Score_ut, F1_otb)"]
```

---

## Quickstart

### 1. Run the Zero-Cloud Interactive Lifecycle & Eval Demo

Requires **Node.js `>= 22`** and **`pnpm`** (no API keys or cloud account required):

```bash
pnpm install
pnpm example
```

The demo (`examples/minimal-agent/demo.ts`) walks through:
- Read-only clarifying → side question preserving `planAnchor` → plan confirmation spawning an isolated worker with cache-safe dual-axis policy → L1 verification check
- Computing $\text{AUC}_{\text{OAC}}$, $\text{Score}_{\text{ut}}$, $F_1^{\text{otb}}$, and `Gain@Std` via `evaluateOptimalThinking()`.

### 2. Run All Checks & Tests

```bash
pnpm check
```

### 3. Embed PaceGate in Your Agent Host

Implement the compact `HarnessHostAdapter` contract (`packages/shared/contracts.ts`) and wrap your turn dispatcher with `createPaceGateHost`:

```ts
import { createPaceGateHost } from "pacegate/core";

const { lifecycle, routeHandler } = createPaceGateHost({
  dataDir: "./.pacegate-data",
  adapter,
  botIdForMainThread: (threadId) => threadToBot.get(threadId),
  runTurn: (botId, threadId, text, policy) => myAgent.runTurn({ botId, threadId, text, policy }),
  readBody,
  json,
  pass: PASS_SYMBOL,
  mayChat: () => true,
  isOwnerOrAdmin: () => true,
});

// Before each user turn:
const outcome = await lifecycle.beforeUserTurn({ botId, threadId, text });
if (outcome.kind === "handled_by_worker") {
  return; // Ephemeral worker owns execution & L1/L2 verification
}
// Otherwise run normal turn enforcing outcome.planReadOnly & outcome.policy
```

---

## Repository Layout

```text
pacegate/
├── packages/
│   ├── shared/                    # Zero-dependency Zod wire contracts, policy & thinking eval
│   │   ├── contracts.ts           # Phases, Decisions, HarnessHostAdapter, TurnExecutionPolicy
│   │   ├── policy-schema.ts       # HarnessPolicyBundle, ModelTierProfile, HarnessTelemetryEvent
│   │   ├── default-policy.ts      # Default multi-provider tiers & difficulty rules
│   │   ├── policy-eval.ts         # Cache-safe intra-thread & cross-boundary model/effort selector
│   │   ├── thinking-eval.ts       # OptimalThinkingBench metrics (AUC_OAC, Score_ut, F1_otb) & tagger
│   │   └── wire.ts                # Edge decider HTTP/RPC schemas
│   ├── core/                      # Node >= 22 runtime orchestration engine (erasableSyntaxOnly)
│   │   ├── layer0-signals.ts      # 0ms deterministic multilingual heuristics & verification tiering
│   │   ├── readonly-policy.ts     # Volatile clarifying protocol, AC extraction & Execution Brief
│   │   ├── routing-selector.ts    # Policy-backed TurnExecutionPolicy selector
│   │   ├── judge-client.ts        # Multi-tier judge (Layer 0 -> Edge -> Local -> Own-engine fallback)
│   │   ├── verification-engine.ts # L1 deterministic workspace/syntax/asset checks + L2 audit loop
│   │   ├── lifecycle-engine.ts    # Full state machine (clarify / isolate / verify / accept / compact)
│   │   ├── state-store.ts         # Atomic JSON persistence for per-thread snapshots & metrics
│   │   ├── eval-client.ts         # Redacted user feedback collection client
│   │   ├── session-lifecycle.ts   # HTTP route & lifecycle coordinator factory
│   │   ├── host-adapter.ts        # Clean createPaceGateHost / createHarnessHost wrapper
│   │   └── index.ts
│   └── react-ui/                  # Drop-in React lifecycle widgets & i18n (en / zh-Hans / zh-Hant)
│       ├── ClarifyingBadge.tsx    # Read-only planning badge, auto-route pill & skip control
│       ├── IsolatedTaskCard.tsx   # Cross-engine progress formatter, L1/L2 report & sign-off actions
│       ├── HarnessModelMenuRow.tsx# Per-bot Smart Orchestration switch
│       ├── AutoFreshActions.tsx   # Auto start-fresh banner with one-click prior context restore
│       └── FeatureEvalModal.tsx   # Redacted feedback collector with over/underthinking tags
├── cloud/                         # Optional Cloudflare Worker (@pacegate/cloud)
│   ├── wrangler.example.jsonc     # Template config (Workers AI + KV hot policy reload)
│   └── src/
│       ├── index.ts               # createPaceGateCloudWorker factory (/v1/harness/*)
│       ├── decider.ts             # Workers AI / HTTP decider + rate limits
│       ├── policy.ts              # KV hot policy loader
│       └── telemetry.ts           # Daily bucket telemetry including over/underthinking counts
├── examples/minimal-agent/        # Zero-cloud end-to-end demo
└── tests/                         # Unit & happy-dom React test suites
```

---

## Research Foundation

PaceGate's routing policy, verification escalation, and evaluation methodology are grounded in four foundational papers:

1. **Preference-Guided Cost/Quality Routing — RouteLLM**
   - Ong, I., Almahairi, A., Wu, V., Chiang, W.-L., Wu, T., Gonzalez, J. E., Kadous, M. W., & Stoica, I. (ICLR 2025). *RouteLLM: Learning to Route LLMs with Preference Data*. https://arxiv.org/abs/2406.18665
   - **How PaceGate builds on it**: Rather than predicting raw prompt difficulty alone, PaceGate uses telemetry and acceptance/rework outcomes to move toward marginal-gain routing — allocating stronger models only when they measurably improve task completion, while adapting routing strictly at cache-clean boundaries for stateful multi-turn threads.

2. **Quality-Gated Escalation — FrugalGPT**
   - Chen, L., Zaharia, M., & Zou, J. (Stanford). *FrugalGPT: How to Use Large Language Models While Reducing Cost and Improving Performance*. https://arxiv.org/abs/2305.05176
   - **How PaceGate adapts it for agents**: Standard LLM cascades re-run an entire prompt on failure, which breaks when coding agents have already mutated workspace files or invoked tools. PaceGate adapts quality-gated escalation into **stateful verification loops** (`L1`/`L2` checks → incremental rework inside the retained isolated workspace → optional boundary escalation).

3. **Unified Multi-Provider Routing Evaluation — LLMRouterBench**
   - Li, H., Zhang, Y., Guo, Z., Wang, C., Tang, S., Zhang, Q., Chen, Y., Qi, B., Ye, P., Bai, L., Wang, Z., & Hu, S. (Findings of ACL 2026). *LLMRouterBench: A Massive Benchmark and Unified Framework for LLM Routing*. https://aclanthology.org/2026.findings-acl.1881/
   - **How PaceGate applies it**: Provides the baseline-comparison (`Gain@Std` over fixed standard-model defaults) and cost-completion Pareto evaluation methodology, extended with agent-specific metrics (unit test pass rate, zero dirty workspace writes, rework overhead, and multi-cycle progression).

4. **Joint Overthinking & Underthinking Balance — OptimalThinkingBench**
   - Aggarwal, P., et al. (Meta FAIR & CMU). *OptimalThinkingBench: Evaluating Over and Underthinking in LLMs*. https://arxiv.org/abs/2508.13141
   - **How PaceGate implements it**: Directly integrated into `packages/shared/thinking-eval.ts` (`evaluateOptimalThinking` and `classifyThinkingBalance`) to prevent routers from "saving tokens by hurting hard tasks." Tracks Overthinking-Adjusted Completion ($\text{AUC}_{\text{OAC}}$), Underthinking Score ($\text{Score}_{\text{ut}}$), and their harmonic mean ($F_1^{\text{otb}}$).

---

## Research-Driven Roadmap

- **`v0.1` (Current)**: Stateful lifecycle state machine, prompt-cache-safe dual-axis compute allocation, L0/L1/L2 verification & sign-off loop, zero-cloud local mode + optional Cloudflare Worker, and `OptimalThinkingBench` offline evaluator (`AUC_OAC`, `Score_ut`, `F1_otb`, `Gain@Std`).
- **`v0.2`**: Automated online over/underthinking telemetry calibration, multi-provider benchmark reports across real coding/planning/verification cycles, and per-policy Pareto threshold tuning.
- **`v0.3`**: **Stateful Cascade** (FrugalGPT adapted safely for coding agents) — inspect workspace diffs and verification gaps when a `fast`/`balanced` worker fails L1/L2 checks, and cleanly escalate or hand off to a `flagship` tier without losing or corrupting workspace state.
- **`v0.4 – v1.0`**: **Marginal-Gain Preference Router** (RouteLLM) trained on real acceptance/rework outcomes with an end-user cost-vs-quality budget slider (`alpha`) and standard adapters for MCP and popular agent runtimes.

---

## License

Apache-2.0 — see [LICENSE](LICENSE).
