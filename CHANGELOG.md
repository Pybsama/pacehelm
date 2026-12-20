# Changelog

All notable changes to **PaceHelm** (formerly PaceGate) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Historical entries below `0.3.0` summarize pre-release milestones merged to `main` prior to the first GitHub Release; no release date is claimed until a tag is formally published.

## [Unreleased]

Prepared for the upcoming **`v0.3.0`** GitHub Release (date TBD upon formal release approval) and repository onboarding improvements.

### Changed
- **Renamed project to PaceHelm (`@pacehelm/core` / `@pacehelm/cloud`)**: Renamed repository/package identity from `pacegate` to `vincent-lxc/pacehelm` (`@pacehelm/core` with root `"."` export and `publishConfig.access = "public"`, keeping `version: "0.1.0"` until formal release), renamed public `PaceGate*` symbols to `PaceHelm*`, retained backward-compatible `PaceGateStateDO` export aliases and dual `x-pacehelm-{ts,sig,seam}` / `x-pacegate-{ts,sig,seam}` transition headers (mixed pairs rejected fail-closed), added dual-header CORS allowlisting, refreshed `assets/pacehelm-*.{svg,gif}`, and added `.github/workflows/publish-npm.yml` for npm OIDC trusted publishing.

### Added
- **Phase 1 launch assets**: Light/dark side-by-side comparison SVGs (`assets/pacehelm-contrast-{light,dark}.svg`), a compact terminal walkthrough GIF generated from `pnpm example`, root `llms.txt` for agent discovery, and this `CHANGELOG.md`.
- **Stateful Cascade escalation (`#16`)**: Redacted, baseline-grounded handoff packet builder (`packages/core/cascade-handoff.ts`), bounded escalation from `fast`/`balanced` L1/L2 quality failures to a fresh `flagship` isolated worker without invalidating main-thread Prompt KV-Caches, and capability-gated cascade telemetry (`cascaded`, `cascadeSucceeded`).
- **Offline quota headroom routing (`#11`)**: `headroom` dynamic selection in `replayQuota` with per-window integer `reserve` protection for `critical` tasks, optional relative cost penalties, and expanded `examples/minimal-agent/replay.ts`.

### Changed & Calibrated
- **Batch 2 routing & metric calibration (`#18`, `#19`)**: Calibrated D1–D5 metrics and difficulty/cascade routing; preserved `difficultyProbs` during cascade escalation; gated mixed missing `cost` penalties in `replayQuota`; forwarded `nowMs` in `/v1/harness/capabilities`; and removed legacy transition defaults in favor of fail-closed behavior.
- **Batch 1 hardening (`#17`)**: Hardened authentication, Durable Object state backend support, `state-store` atomicity, routing normalization, and verification checks (D6–D13).

## [0.2.0-milestone] — Pre-Release Milestone (Stage 0–2 & Offline Replay)

Merged to `main` prior to GitHub Releases.

### Added
- **Stage 2 managed routing & local usage (`#14`)**: Group-level managed routing inheritance with tri-state per-agent overrides (`true` / `false` / `null`), read-only introspection routes, privacy-safe 5h/24h local usage and 429 cooldown contracts/UI (`local-usage.ts`, `LocalUsageSummaryRow.tsx`), and `GroupManagedRoutingControl.tsx`.
- **Stage 1 read-only retry & execution badge (`#13`)**: Branch-safe alternate-model retry gating (`ReadOnlyRetryAction.tsx`), sanitized reply execution pills (`ReplyExecutionBadge.tsx`), and message-scoped evaluation attribution.
- **Stage 0 routing contracts (`#12`)**: Bayesian prior/window fusion and 3-strategy multi-objective route scoring (`route-scoring.ts`), fail-closed exclusivity-group filtering, and credential-sanitized execution trace schemas (`execution-trace.ts`).
- **Offline quota replay & LLMRouterBench baselines (`#10`)**: `replayQuota` and `benchmarkRouting` (`Gain@R`, `Gain@B`, `Gap@O`, stratified `byDataset`/`byDifficulty`, cost-weighted utility, and Pareto frontier reporting).

### Docs
- Refreshed bilingual `README.md` and `README.zh-CN.md` to cover Stage 0–2 modules and roadmap (`#15`).

## [0.1.0-milestone] — Initial Open-Source Milestone

Merged to `main` prior to GitHub Releases.

### Added
- **Core open-source harness**: Stateful lifecycle state machine (`clarifying`, `isolated`, `verifying`, `awaiting_acceptance`), cache-safe dual-axis compute allocator, L0/L1/L2 verification loop, zero-cloud local mode, optional Cloudflare Worker (`@pacehelm/cloud`), `OptimalThinkingBench` evaluator (`AUC_OAC`, `Score_ut`, `F1_otb`, `gainOverBaseline`), and `examples/minimal-agent/demo.ts`.
- **Hardening & i18n (`#2`–`#7`)**: Brownfield read-only planning, isolated worker interruption and `beforeUserTurn` concurrency hardening, multi-repo verification baselines, restart self-healing, `zh-Hant` Tier-1 locale normalization, dynamic model/vendor/tier inference, and separation of `infraFailed` from `underthinking` in telemetry.
- **CI & Docs (`#1`, `#8`, `#9`)**: Added GitHub Actions `CI / check` workflow, rewrote bilingual READMEs, and documented research citations (`RouteLLM`, `FrugalGPT`, `LLMRouterBench`, `Adaptive LLM Routing under Budget Constraints`, `OptimalThinkingBench`).
