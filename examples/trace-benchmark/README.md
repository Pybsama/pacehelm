# Trace Benchmark Harness

This directory provides a schema-validated, zero-cloud benchmark harness for comparing **three routing policies** over multi-turn coding agent traces:

1. **Fixed Flagship** — Single flagship model throughout the thread (retains warm prefix cache across turns).
2. **Stateless Mid-Thread Router** — Swaps model tiers mid-thread, invalidating Prompt KV-Caches (`cacheBustEvents`) and counting blind full-prompt retries executed after workspace writes (`dirtyWorkspaceRetryEvents`).
3. **PaceHelm Cache-Safe** — Keeps the primary model fixed on `main_thread` turns (Axis A: KV-cache preserved) and performs tier changes only at clean `isolated_worker` / `cascade_worker` boundaries (Axis B).

## Provenance Policy (Strict)

Every trace dataset **must** declare `"provenance": "synthetic" | "real-trace"`:

- **`synthetic`** (default fixture [`sample-synthetic.trace.json`](sample-synthetic.trace.json)): Used strictly to verify the pipeline and accounting math. Outputs always print `[SYNTHETIC FIXTURE — NOT EMPIRICAL BENCHMARK DATA]`. **Never cite synthetic outputs as empirical cost savings or production benchmarks.**
- **`real-trace`**: Requires non-empty `providers` and a `methodology` field documenting how sessions, token counts, pricing snapshots, and completion labels were collected. All string values and keys across the entire trace dataset (including `collectedAt`, model/session IDs, and metadata) are screened against credential-like strings (`sk-`, `ghp_`, `npm_`, `AKIA...`, PKCS#8 and labeled private keys such as `-----BEGIN PRIVATE KEY-----`, and `Bearer ...`).

## Usage

```bash
# Default synthetic smoke fixture (Markdown output with SYNTHETIC banner)
pnpm bench:traces

# JSON output
pnpm bench:traces -- --json

# Evaluate your own anonymized real-trace JSON file
node examples/trace-benchmark/run.ts ./path/to/real-traces.json
node examples/trace-benchmark/run.ts ./path/to/real-traces.json --json
```

## Accounting Formula

For each turn with `promptTokens`, `stablePrefixTokens`, and `outputTokens`:

- **Warm cache hit (`cachedTokens = stablePrefixTokens`)**:
  - `uncached = promptTokens - cachedTokens`
  - `cost = (uncached * inputUsdPer1M + cachedTokens * cachedInputUsdPer1M + outputTokens * outputUsdPer1M) / 1e6`
- **Cache bust (mid-thread model swap or clean-boundary worker start)**: `cachedTokens = 0`, so the entire prompt is billed at `inputUsdPer1M`.
- **Dirty workspace retries (`dirtyWorkspaceRetryEvents`)**: Increments when `statelessBlindRetry: true` occurs on a turn with `hasWorkspaceSideEffect: true` or on any subsequent turn after a prior workspace write in the same session.
- **Session model attribution (`benchmarkRouting`)**: Attributes each PaceHelm session to its highest escalated model tier (`flagship > balanced > fast`; ties favor worker boundaries over `main_thread`, then later turns) so Axis A+B sessions (`main_thread -> isolated_worker -> main_thread`) are scored accurately.

The harness also passes session summaries directly into PaceHelm's shared `evaluateOptimalThinking()` (`AUC_OAC`, `Score_ut`, `F1_otb`, `gainOverBaseline`) and `benchmarkRouting()` (`Gain@R`, `Gain@B`, `Gap@O`) evaluators.

## Convert a Codex rollout offline

From the repository root, try the synthetic example with Node.js 22.18 or newer.

```sh
node examples/trace-benchmark/converters/codex-jsonl.ts \
  --manifest examples/trace-benchmark/converters/sample-synthetic-codex.manifest.json \
  --out sample-codex.trace.json
node examples/trace-benchmark/run.ts sample-codex.trace.json
```

Omit `--out` to print JSON. For your own inputs, use a dedicated working directory. Supply a relative `.json` manifest path inside it and a relative `.jsonl` `inputPath` per session below the manifest directory. Use forward slashes and simple filenames containing letters, digits, underscores, dots or hyphens. The converter accepts only a new `.json` filename in the working directory for output. It never searches for logs. Review the manifest before running it. Use anonymized IDs and review the output before sharing it.

Start with the [example manifest](converters/sample-synthetic-codex.manifest.json). Supply the pricing snapshot, model outcomes, difficulty, bucket, and completion flags from your experiment. Each session needs one routing and side-effect annotation per measured response. The converter cannot recover these labels from usage alone. Keep fixtures marked `synthetic`. For measured runs, set `provenance` to `real-trace`, list the providers and describe the collection methodology. The benchmark validates the result, including its checks for secret-like strings.

The converter reads [Codex token usage](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs) from `event_msg` records whose payload type is `token_count`. Only numeric fields from `info.last_token_usage` enter the trace. The input path, raw session ID, prompts, source code and tool output stay out of the result. Text supplied **in the manifest** can appear in the output.

| Codex counter | Trace field | Interpretation |
| --- | --- | --- |
| `input_tokens` | `promptTokens` | Includes cached input |
| `cached_input_tokens` | `stablePrefixTokens` | Observed cache hit, an estimate for other routing policies. Defaults to zero |
| `output_tokens` | `outputTokens` | Includes reasoning |
| `reasoning_output_tokens` | `thinkingTokens` | Omitted when unavailable |

Use complete logs. With `total_token_usage`, identical snapshots count once and each increase must agree with the last response. Mixed or inconsistent counters fail conversion. Without cumulative counters every usage event counts, so duplicate snapshots cannot be distinguished from equally sized responses.
