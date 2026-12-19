import { describe, expect, it } from "vitest";
import {
  classifyThinkingBalance,
  DEFAULT_OVERTHINKING_BUDGETS,
  evaluateOptimalThinking,
  type ThinkingEvalSample,
} from "../../packages/shared/thinking-eval.ts";

describe("OptimalThinkingBench evaluator", () => {
  it("computes AUC_OAC, Score_ut, F1_otb, absolute completion delta, and cost delta across budgets", () => {
    const samples: ThinkingEvalSample[] = [
      {
        id: "r1",
        bucket: "overthinking_check",
        completion: 1,
        outputTokens: 200,
        baselineCompletion: 1,
        costUsd: 0.001,
        baselineCostUsd: 0.005,
      },
      {
        id: "r5",
        bucket: "overthinking_check",
        completion: 1,
        outputTokens: 900,
        baselineCompletion: 1,
        costUsd: 0.002,
        baselineCostUsd: 0.005,
      },
      {
        id: "r4",
        bucket: "underthinking_check",
        completion: 0.9,
        outputTokens: 1_900,
        baselineCompletion: 0.6,
        costUsd: 0.02,
        baselineCostUsd: 0.025,
      },
      {
        id: "p2",
        bucket: "underthinking_check",
        completion: 0.8,
        outputTokens: 2_400,
        baselineCompletion: 0.6,
        costUsd: 0.027,
        baselineCostUsd: 0.025,
      },
    ];

    const summary = evaluateOptimalThinking(samples, { budgets: DEFAULT_OVERTHINKING_BUDGETS });
    expect(summary.sampleCount).toBe(4);
    expect(summary.overthinkingCount).toBe(2);
    expect(summary.underthinkingCount).toBe(2);
    expect(summary.oacByBudget).toEqual([
      { budgetTokens: 300, oac: 0.5 },
      { budgetTokens: 600, oac: 0.5 },
      { budgetTokens: 1200, oac: 1 },
      { budgetTokens: 2500, oac: 1 },
      { budgetTokens: 5000, oac: 1 },
    ]);
    // Trapezoidal integral over [300..5000] (span = 4700):
    // [300..600]: 0.5*300 = 150; [600..1200]: 0.75*600 = 450; [1200..2500]: 1*1300 = 1300; [2500..5000]: 1*2500 = 2500
    // Total = 4400 / 4700 = 0.9362
    expect(summary.aucOac).toBeCloseTo(4400 / 4700, 4);
    expect(summary.scoreUt).toBeCloseTo(0.85, 4);
    expect(summary.f1Otb).toBeCloseTo((2 * summary.aucOac * 0.85) / (summary.aucOac + 0.85), 4);
    expect(summary.gainOverBaseline).toBeCloseTo(0.125, 4);
    // Actual = 0.050, Baseline = 0.060 -> -16.6667%
    expect(summary.costDeltaPct).toBeCloseTo(-16.6667, 3);
    expect(summary.overthinkingFlaggedIds).toEqual([]);
    expect(summary.underthinkingFlaggedIds).toEqual([]);
  });

  it("penalizes falseClarifyOrIsolate in overthinking checks and flags imbalanced runs", () => {
    const summary = evaluateOptimalThinking([
      {
        id: "false-clarify",
        bucket: "overthinking_check",
        completion: 1,
        outputTokens: 180,
        falseClarifyOrIsolate: true,
      },
      {
        id: "verbose-trivial",
        bucket: "overthinking_check",
        completion: 1,
        outputTokens: 1_800,
      },
      {
        id: "failed-hard",
        bucket: "underthinking_check",
        completion: 0.45,
        outputTokens: 320,
        reworkCount: 2,
      },
    ]);

    expect(summary.aucOac).toBeLessThan(0.5);
    expect(summary.scoreUt).toBe(0.45);
    expect(summary.overthinkingFlaggedIds).toEqual(["false-clarify", "verbose-trivial"]);
    expect(summary.underthinkingFlaggedIds).toEqual(["failed-hard"]);
  });

  it("handles empty subsets cleanly without division by zero", () => {
    const empty = evaluateOptimalThinking([]);
    expect(empty).toMatchObject({
      sampleCount: 0,
      aucOac: 0,
      scoreUt: 0,
      f1Otb: 0,
      avgCompletion: 0,
      gainOverBaseline: null,
      costDeltaPct: null,
    });
  });

  it("classifies telemetry outcomes deterministically into optimal, overthinking, or underthinking", () => {
    expect(
      classifyThinkingBalance({
        difficulty: "trivial",
        phase: "direct",
        outcome: "completed",
        outputTokens: 180,
        durationMs: 1_200,
      }),
    ).toBe("optimal");

    expect(
      classifyThinkingBalance({
        difficulty: "trivial",
        phase: "direct",
        outcome: "completed",
        outputTokens: 1_400,
        durationMs: 8_000,
      }),
    ).toBe("overthinking");

    expect(
      classifyThinkingBalance({
        difficulty: "complex",
        phase: "clarifying",
        outcome: "completed",
        outputTokens: 1_500,
      }),
    ).toBe("overthinking");

    expect(
      classifyThinkingBalance({
        difficulty: "standard",
        phase: "executing_isolated",
        outcome: "verified_rework",
        outputTokens: 420,
        reworkCount: 1,
      }),
    ).toBe("underthinking");
  });

  it("relaxes clarifying overthinking thresholds when inspecting an existing project", () => {
    expect(
      classifyThinkingBalance({
        difficulty: "complex",
        phase: "clarifying",
        outcome: "completed",
        outputTokens: 1_800,
        durationMs: 60_000,
        hasExistingProject: true,
      }),
    ).toBe("optimal");

    expect(
      classifyThinkingBalance({
        difficulty: "complex",
        phase: "clarifying",
        outcome: "completed",
        outputTokens: 2_600,
        hasExistingProject: true,
      }),
    ).toBe("overthinking");

    expect(
      classifyThinkingBalance({
        difficulty: "complex",
        phase: "clarifying",
        outcome: "completed",
        durationMs: 95_000,
        hasExistingProject: true,
      }),
    ).toBe("overthinking");

    expect(
      classifyThinkingBalance({
        difficulty: "complex",
        phase: "clarifying",
        outcome: "completed",
        outputTokens: 1_500,
        hasExistingProject: false,
      }),
    ).toBe("overthinking");

    expect(
      classifyThinkingBalance({
        difficulty: "complex",
        phase: "clarifying",
        outcome: "completed",
        durationMs: 35_000,
      }),
    ).toBe("overthinking");
  });

  it("classifies infrastructure/execution failures as unknown without polluting underthinking or overthinking", () => {
    expect(
      classifyThinkingBalance({
        difficulty: "standard",
        phase: "executing_isolated",
        outcome: "failed",
        failureKind: "infra",
        outputTokens: 120,
        durationMs: 4_000,
      }),
    ).toBe("unknown");

    expect(
      classifyThinkingBalance({
        difficulty: "trivial",
        phase: "clarifying",
        outcome: "failed",
        failureKind: "infra",
        outputTokens: 3_000,
        durationMs: 60_000,
        reworkCount: 1,
      }),
    ).toBe("unknown");

    expect(
      classifyThinkingBalance({
        difficulty: "standard",
        phase: "executing_isolated",
        outcome: "failed",
        outputTokens: 120,
      }),
    ).toBe("unknown");

    expect(
      classifyThinkingBalance({
        difficulty: "standard",
        phase: "verifying",
        outcome: "failed",
        failureKind: "quality",
        outputTokens: 300,
      }),
    ).toBe("underthinking");

    expect(
      classifyThinkingBalance({
        difficulty: "trivial",
        phase: "verifying",
        outcome: "failed",
      }),
    ).toBe("underthinking");

    expect(
      classifyThinkingBalance({
        difficulty: "complex",
        phase: "verifying",
        outcome: "failed",
        failureKind: "quality",
        outputTokens: 900,
      }),
    ).toBe("optimal");
  });

  it("tracks cascadeCount and cascadeSuccessRate separately without altering AUC_OAC, Score_ut, or F1_otb", () => {
    const baseSamples: ThinkingEvalSample[] = [
      { id: "o1", bucket: "overthinking_check", completion: 1, outputTokens: 250 },
      { id: "u1", bucket: "underthinking_check", completion: 0.9, outputTokens: 1_500 },
      { id: "u2", bucket: "underthinking_check", completion: 0.7, outputTokens: 1_800 },
    ];
    const baseSummary = evaluateOptimalThinking(baseSamples);
    expect(baseSummary.cascadeCount).toBe(0);
    expect(baseSummary.cascadeSuccessRate).toBeNull();

    const withCascadeSamples: ThinkingEvalSample[] = [
      { id: "o1", bucket: "overthinking_check", completion: 1, outputTokens: 250 },
      {
        id: "u1",
        bucket: "underthinking_check",
        completion: 0.9,
        outputTokens: 1_500,
        cascadeHops: 1,
        cascadeSucceeded: true,
      },
      {
        id: "u2",
        bucket: "underthinking_check",
        completion: 0.7,
        outputTokens: 1_800,
        cascadeHops: 1,
        cascadeSucceeded: false,
      },
    ];
    const cascadeSummary = evaluateOptimalThinking(withCascadeSamples);
    expect(cascadeSummary.aucOac).toBe(baseSummary.aucOac);
    expect(cascadeSummary.scoreUt).toBe(baseSummary.scoreUt);
    expect(cascadeSummary.f1Otb).toBe(baseSummary.f1Otb);
    expect(cascadeSummary.cascadeCount).toBe(2);
    expect(cascadeSummary.cascadeSuccessRate).toBe(0.5);
  });
});
