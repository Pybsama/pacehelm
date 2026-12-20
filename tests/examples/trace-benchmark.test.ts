import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  TraceDatasetSchema,
  evaluateTraceDataset,
  formatTraceReportMarkdown,
  type TraceDataset,
} from "../../examples/trace-benchmark/schema.ts";

function buildBaseDataset(overrides?: Partial<TraceDataset>): TraceDataset {
  return {
    schemaVersion: 1,
    name: "unit-trace-fixture",
    provenance: "synthetic",
    providers: [],
    models: [
      {
        id: "cheap",
        provider: "p1",
        tier: "fast",
        inputUsdPer1M: 1,
        cachedInputUsdPer1M: 0.1,
        outputUsdPer1M: 2,
      },
      {
        id: "strong",
        provider: "p1",
        tier: "flagship",
        inputUsdPer1M: 10,
        cachedInputUsdPer1M: 1,
        outputUsdPer1M: 20,
      },
    ],
    sessions: [
      {
        id: "s1",
        dataset: "d1",
        difficulty: "standard",
        bucket: "overthinking_check",
        flagshipModelId: "strong",
        modelOutcomes: { cheap: true, strong: true },
        statelessCompleted: true,
        pacehelmCompleted: true,
        falseClarifyOrIsolate: false,
        reworkCount: 0,
        turns: [
          {
            turnIndex: 0,
            boundary: "main_thread",
            promptTokens: 1_000_000,
            stablePrefixTokens: 800_000,
            outputTokens: 100_000,
            hasWorkspaceSideEffect: true,
            statelessModelId: "cheap",
            statelessBlindRetry: false,
            pacehelmModelId: "cheap",
          },
          {
            turnIndex: 1,
            boundary: "main_thread",
            promptTokens: 1_000_000,
            stablePrefixTokens: 800_000,
            outputTokens: 100_000,
            hasWorkspaceSideEffect: false,
            statelessModelId: "strong",
            statelessBlindRetry: true,
            pacehelmModelId: "cheap",
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("trace-benchmark schema & evaluator", () => {
  it("enforces provenance requirements and rejects secret-like metadata", () => {
    const missingRealMeta = buildBaseDataset({ provenance: "real-trace", providers: [] });
    expect(TraceDatasetSchema.safeParse(missingRealMeta).success).toBe(false);

    const missingMethod = buildBaseDataset({ provenance: "real-trace", providers: ["openai"] });
    expect(TraceDatasetSchema.safeParse(missingMethod).success).toBe(false);

    const validReal = buildBaseDataset({
      provenance: "real-trace",
      providers: ["openai"],
      methodology: "Anonymized CI replay with snapshot pricing.",
    });
    expect(TraceDatasetSchema.safeParse(validReal).success).toBe(true);

    const leaked = buildBaseDataset({
      methodology: "collected with Bearer abcdefghijklmnopqrstuvwxyz1234",
    });
    expect(TraceDatasetSchema.safeParse(leaked).success).toBe(false);

    const unknownModel = buildBaseDataset();
    unknownModel.sessions[0]!.turns[0]!.pacehelmModelId = "nonexistent";
    expect(TraceDatasetSchema.safeParse(unknownModel).success).toBe(false);
  });

  it("accounts KV-cache hits, mid-thread cache busts, and dirty retries exactly", () => {
    const report = evaluateTraceDataset(buildBaseDataset());
    expect(report.isEmpirical).toBe(false);
    expect(report.banner).toContain("SYNTHETIC");

    // Fixed flagship: T0 cold (10 + 2 = 12), T1 warm 800k cached (0.2*10 + 0.8*1 + 2 = 4.8) -> 16.8
    expect(report.fixedFlagship.totalCostUsd).toBe(16.8);
    expect(report.fixedFlagship.cachedHitTokens).toBe(800_000);
    expect(report.fixedFlagship.cacheBustEvents).toBe(0);

    // Stateless router: T0 cheap cold (1 + 0.2 = 1.2), T1 swap to strong busts cache (10 + 2 = 12) -> 13.2
    expect(report.statelessMidThreadRouter.totalCostUsd).toBe(13.2);
    expect(report.statelessMidThreadRouter.cachedHitTokens).toBe(0);
    expect(report.statelessMidThreadRouter.cacheBustEvents).toBe(1);
    expect(report.statelessMidThreadRouter.dirtyWorkspaceRetryEvents).toBe(1);

    // PaceHelm cache-safe: T0 cheap cold (1.2), T1 cheap warm 800k cached (0.2*1 + 0.8*0.1 + 0.2 = 0.48) -> 1.68
    expect(report.pacehelmCacheSafe.totalCostUsd).toBe(1.68);
    expect(report.pacehelmCacheSafe.cachedHitTokens).toBe(800_000);
    expect(report.pacehelmCacheSafe.cacheBustEvents).toBe(0);
    expect(report.pacehelmCacheSafe.dirtyWorkspaceRetryEvents).toBe(0);

    expect(report.optimalThinking.sampleCount).toBe(1);
    expect(report.routingBenchmark.avgAcc).toBe(1);

    const md = formatTraceReportMarkdown(report);
    expect(md).toContain("SYNTHETIC FIXTURE");
  });

  it("rejects PKCS#8 private keys and secrets anywhere in the dataset", () => {
    const pkcs8Leak = buildBaseDataset({
      methodology: "-----BEGIN PRIVATE KEY----- redacted-test",
    });
    expect(TraceDatasetSchema.safeParse(pkcs8Leak).success).toBe(false);

    const secret = "sk-abcdefghijklmnop1234";
    const collectedAtLeak = buildBaseDataset({ collectedAt: secret });
    expect(TraceDatasetSchema.safeParse(collectedAtLeak).success).toBe(false);

    const providerLeak = buildBaseDataset();
    providerLeak.models[0]!.provider = secret;
    expect(TraceDatasetSchema.safeParse(providerLeak).success).toBe(false);

    const datasetLeak = buildBaseDataset();
    datasetLeak.sessions[0]!.dataset = secret;
    expect(TraceDatasetSchema.safeParse(datasetLeak).success).toBe(false);

    const sessionIdLeak = buildBaseDataset();
    sessionIdLeak.sessions[0]!.id = secret;
    expect(TraceDatasetSchema.safeParse(sessionIdLeak).success).toBe(false);
  });

  it("rejects whitespace-only strings without throwing RangeError", () => {
    expect(TraceDatasetSchema.safeParse(buildBaseDataset({ name: "   " })).success).toBe(false);
    expect(TraceDatasetSchema.safeParse(buildBaseDataset({ providers: ["  "] })).success).toBe(false);
    expect(TraceDatasetSchema.safeParse(buildBaseDataset({ methodology: "\t\n" })).success).toBe(false);

    const blankDataset = buildBaseDataset();
    blankDataset.sessions[0]!.dataset = "   ";
    expect(TraceDatasetSchema.safeParse(blankDataset).success).toBe(false);

    const blankModelId = buildBaseDataset();
    blankModelId.models[0]!.id = "   ";
    expect(TraceDatasetSchema.safeParse(blankModelId).success).toBe(false);
  });

  it("attributes Axis A+B sessions to highest escalated tier and favors worker ties", () => {
    const axisAB: TraceDataset = {
      schemaVersion: 1,
      name: "axis-ab-attribution",
      provenance: "synthetic",
      providers: [],
      models: [
        { id: "cheap", provider: "p1", tier: "fast", inputUsdPer1M: 1, cachedInputUsdPer1M: 0.1, outputUsdPer1M: 2 },
        { id: "balanced", provider: "p1", tier: "balanced", inputUsdPer1M: 3, cachedInputUsdPer1M: 0.3, outputUsdPer1M: 10 },
        { id: "strong", provider: "p1", tier: "flagship", inputUsdPer1M: 10, cachedInputUsdPer1M: 1, outputUsdPer1M: 20 },
      ],
      sessions: [
        {
          id: "ab-1",
          dataset: "d1",
          difficulty: "complex",
          bucket: "underthinking_check",
          flagshipModelId: "strong",
          modelOutcomes: { cheap: false, balanced: false, strong: true },
          statelessCompleted: false,
          pacehelmCompleted: true,
          falseClarifyOrIsolate: false,
          reworkCount: 0,
          turns: [
            { turnIndex: 0, boundary: "main_thread", promptTokens: 1000, stablePrefixTokens: 500, outputTokens: 100, hasWorkspaceSideEffect: false, statelessModelId: "balanced", statelessBlindRetry: false, pacehelmModelId: "balanced" },
            { turnIndex: 1, boundary: "isolated_worker", promptTokens: 1000, stablePrefixTokens: 0, outputTokens: 100, hasWorkspaceSideEffect: true, statelessModelId: "strong", statelessBlindRetry: false, pacehelmModelId: "strong" },
            { turnIndex: 2, boundary: "main_thread", promptTokens: 1000, stablePrefixTokens: 500, outputTokens: 100, hasWorkspaceSideEffect: false, statelessModelId: "balanced", statelessBlindRetry: false, pacehelmModelId: "balanced" },
          ],
        },
      ],
    };
    expect(evaluateTraceDataset(axisAB).routingBenchmark.avgAcc).toBe(1);

    const sameTierTie: TraceDataset = {
      schemaVersion: 1,
      name: "same-tier-worker-tie",
      provenance: "synthetic",
      providers: [],
      models: [
        { id: "balanced-a", provider: "p1", tier: "balanced", inputUsdPer1M: 3, cachedInputUsdPer1M: 0.3, outputUsdPer1M: 10 },
        { id: "balanced-b", provider: "p2", tier: "balanced", inputUsdPer1M: 3, cachedInputUsdPer1M: 0.3, outputUsdPer1M: 10 },
      ],
      sessions: [
        {
          id: "tie-1",
          dataset: "d1",
          difficulty: "standard",
          bucket: "underthinking_check",
          flagshipModelId: "balanced-b",
          modelOutcomes: { "balanced-a": false, "balanced-b": true },
          statelessCompleted: true,
          pacehelmCompleted: true,
          falseClarifyOrIsolate: false,
          reworkCount: 0,
          turns: [
            { turnIndex: 0, boundary: "main_thread", promptTokens: 1000, stablePrefixTokens: 500, outputTokens: 100, hasWorkspaceSideEffect: false, statelessModelId: "balanced-a", statelessBlindRetry: false, pacehelmModelId: "balanced-a" },
            { turnIndex: 1, boundary: "isolated_worker", promptTokens: 1000, stablePrefixTokens: 0, outputTokens: 100, hasWorkspaceSideEffect: true, statelessModelId: "balanced-b", statelessBlindRetry: false, pacehelmModelId: "balanced-b" },
            { turnIndex: 2, boundary: "main_thread", promptTokens: 1000, stablePrefixTokens: 500, outputTokens: 100, hasWorkspaceSideEffect: false, statelessModelId: "balanced-a", statelessBlindRetry: false, pacehelmModelId: "balanced-a" },
          ],
        },
      ],
    };
    expect(evaluateTraceDataset(sameTierTie).routingBenchmark.avgAcc).toBe(1);
  });

  it("counts same-turn dirty retries, skips read-only retries, and evaluates default fixture accurately", () => {
    const sameTurnDirty = buildBaseDataset();
    sameTurnDirty.sessions[0]!.turns[0]!.statelessBlindRetry = true;
    sameTurnDirty.sessions[0]!.turns[1]!.statelessBlindRetry = false;
    expect(evaluateTraceDataset(sameTurnDirty).statelessMidThreadRouter.dirtyWorkspaceRetryEvents).toBe(1);

    const readOnlyRetry = buildBaseDataset();
    readOnlyRetry.sessions[0]!.turns[0]!.hasWorkspaceSideEffect = false;
    readOnlyRetry.sessions[0]!.turns[1]!.hasWorkspaceSideEffect = false;
    readOnlyRetry.sessions[0]!.turns[1]!.statelessBlindRetry = true;
    expect(evaluateTraceDataset(readOnlyRetry).statelessMidThreadRouter.dirtyWorkspaceRetryEvents).toBe(0);

    const fixtureRaw = fs.readFileSync(
      path.resolve("examples/trace-benchmark/sample-synthetic.trace.json"),
      "utf8",
    );
    const report = evaluateTraceDataset(JSON.parse(fixtureRaw));
    expect(report.isEmpirical).toBe(false);
    expect(report.statelessMidThreadRouter.dirtyWorkspaceRetryEvents).toBe(4);
    expect(report.routingBenchmark.avgAcc).toBe(1);
    expect(report.pacehelmCacheSafe.completionRate).toBe(1);
    expect(report.pacehelmCacheSafe.cacheBustEvents).toBe(0);
  });

  it("prints explicit SYNTHETIC banner from CLI default sample fixture", () => {
    const cliPath = path.resolve("examples/trace-benchmark/run.ts");
    const stdout = execFileSync(process.execPath, [cliPath], { encoding: "utf8" });
    expect(stdout).toContain("SYNTHETIC FIXTURE — NOT EMPIRICAL BENCHMARK DATA");
    expect(stdout).toContain("PaceHelm Cache-Safe");
    expect(stdout).toContain("OptimalThinkingBench");
  });
});
