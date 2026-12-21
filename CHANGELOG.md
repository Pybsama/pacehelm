# Changelog

All notable changes to **PaceHelm** (formerly PaceGate) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Historical entries below `0.3.0` summarize pre-release milestones merged to `main` prior to the first GitHub Release; no release date is claimed until a tag is formally published.

## [Unreleased]

## [0.3.0] — 2026-12-21

First public release of **`vincent-lxc/pacehelm`** (`@pacehelm/core`).

### Added
- **npm packaging pipeline & trace benchmark harness (`#21`)**: Added `dist/` ESM + `.d.ts` + Tier-1 `locales/*.json` build script (`scripts/build-dist.mjs`), external-consumer tarball smoke verification (`scripts/smoke-pack.mjs` covering ESM imports, TypeScript `NodeNext`/`bundler` checks with `skipLibCheck: false`, and tar path/symlink/hardlink guards), and `examples/trace-benchmark/` distinguishing `synthetic` fixtures from real traces with recursive credential scanning.
- **Launch & onboarding assets (`#20`, `#23`)**: Light/dark side-by-side comparison SVGs (`assets/pacehelm-contrast-{light,dark}.svg`), a compact terminal walkthrough GIF generated from `pnpm example`, root `llms.txt` for agent discovery, and this `CHANGELOG.md`.
- **Stateful Cascade escalation (`#16`)**: Redacted, baseline-grounded handoff packet builder (`packages/core/cascade-handoff.ts`), bounded escalation from `fast`/`balanced` L1/L2 quality failures to a fresh `flagship` isolated worker without invalidating main-thread Prompt KV-Caches, and capability-gated cascade telemetry (`cascaded`, `cascadeSucceeded`).
- **Offline quota headroom routing (`#11`)**: `headroom` dynamic selection in `replayQuota` with per-window integer `reserve` protection for `critical` tasks, optional relative cost penalties, and expanded `examples/minimal-agent/replay.ts`.

### Changed
- **Renamed project to PaceHelm & bumped versions to `0.3.0` (`#23`, release prep)**: Renamed repository/package identity from `pacegate` to `vincent-lxc/pacehelm` (`@pacehelm/core` with root `"."` export and `publishConfig.access = "public"`, and private `@pacehelm/cloud`), bumped both package versions from `0.1.0` to `0.3.0`, renamed public `PaceGate*` symbols to `PaceHelm*`, retained backward-compatible `PaceGateStateDO` export aliases and dual `x-pacehelm-{ts,sig,seam}` / `x-pacegate-{ts,sig,seam}` transition headers (mixed pairs rejected fail-closed), added dual-header CORS allowlisting, refreshed `assets/pacehelm-*.{svg,gif}`, and added `.github/workflows/publish-npm.yml` for npm OIDC trusted publishing.
- **npm OIDC workflow hardening (release prep)**: Removed `cache: pnpm` and `registry-url` from `actions/setup-node@v7` with explicit `package-manager-cache: false` (keeping `node-version: 24` for clean OIDC trusted publishing without placeholder `.npmrc` auth masking), required explicit `refType === "tag" && refName === expectedTag` on `push` events, added strict linear SemVer 2.0 validation plus `@pacehelm/core` package name check, and derived allowlisted `--tag` dist-tags automatically for prereleases (passed to both `dry_run` and live `npm publish --provenance`).
- **Batch 2 routing & metric calibration (`#18`, `#19`)**: Calibrated D1–D5 metrics and difficulty/cascade routing; preserved `difficultyProbs` during cascade escalation; gated mixed missing `cost` penalties in `replayQuota`; forwarded `nowMs` in `/v1/harness/capabilities`; and removed legacy transition defaults in favor of fail-closed behavior.

### Fixed & Hardened
- **Pre-`v0.3.0` audit hardening (`#22`)**: Resolved 3 P1, 5 P2, and deployment documentation findings — added optional `durableStateDo` to wire capabilities schema; added per-caller `POST /v1/harness/telemetry` rate limiting, `event.at` window clamping, and server-side `recordedAtMs` DO expiry; added `/api/ext/feature-eval/assignments` to both lifecycle route allowlists (`11 → 12`), gated `?refresh=1` to admins, and added keyed single-flight coalescing in `FeatureEvalClient.getAssignments`; unified worker baseline cleanup; limited `state-store` clarifying exemption to active 24h records with bounded exponential backoff retries; fixed `policy-eval` edge cases, `routing-benchmark` `referenceMaxCost`, and `route-scoring` `infraPriorWeight`; hardened cloud/JSON/internal-URI redaction, dynamic backtick fences, read-only anti-injection notices, Windows `git.exe` lookup with quoted `PATH` stripping, and HMAC/`/v1`/DO configuration docs (`wrangler.example.jsonc` & bilingual READMEs).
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
