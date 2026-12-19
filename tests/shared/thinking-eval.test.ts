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
    // Exact closed-form integral over [0, 5000] (B_max = 5000):
    // r1 (200 tok): 1 - 200/5000 = 0.96; r5 (900 tok): 1 - 900/5000 = 0.82
    // Mean = (0.96 + 0.82) / 2 = 0.89
    expect(summary.aucOac).toBeCloseTo(0.89, 4);
    expect(summary.avgThinkingTokens).toBeNull();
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
    ).toBe("underthinking");

    expect(
      classifyThinkingBalance({
        difficulty: "deep_reasoning",
        phase: "verifying",
        outcome: "failed",
        failureKind: "quality",
        outputTokens: 1_200,
      }),
    ).toBe("underthinking");

    expect(
      classifyThinkingBalance({
        difficulty: "deep_reasoning",
        phase: "verifying",
        outcome: "verified_rework",
        reworkCount: 1,
      }),
    ).toBe("underthinking");

    expect(
      classifyThinkingBalance({
        difficulty: "complex",
        phase: "verifying",
        outcome: "rejected_rework",
      }),
    ).toBe("underthinking");

    expect(
      classifyThinkingBalance({
        difficulty: "deep_reasoning",
        phase: "executing_isolated",
        outcome: "failed",
      }),
    ).toBe("unknown");

    expect(
      classifyThinkingBalance({
        difficulty: "complex",
        phase: "verifying",
        outcome: "failed",
        failureKind: "infra",
      }),
    ).toBe("unknown");
  });

  it("computes grid-independent closed-form AUC_OAC over [0, B_max] and honors thinkingTokens across tiers", () => {
    const samples: ThinkingEvalSample[] = [
      { id: "s1", bucket: "overthinking_check", completion: 1, outputTokens: 200 },
      { id: "s2", bucket: "overthinking_check", completion: 1, outputTokens: 900 },
    ];
    const dense = evaluateOptimalThinking(samples, { budgets: DEFAULT_OVERTHINKING_BUDGETS });
    const single = evaluateOptimalThinking(samples, { budgets: [5_000] });
    expect(dense.aucOac).toBe(0.89);
    expect(single.aucOac).toBe(dense.aucOac);

    // Boundary values: t === 0 -> completion, t === maxB -> 0, falseClarifyOrIsolate -> 0
    const bounds = evaluateOptimalThinking(
      [
        { id: "zero", bucket: "overthinking_check", completion: 0.8, outputTokens: 0 },
        { id: "at-max", bucket: "overthinking_check", completion: 1, outputTokens: 5_000 },
        { id: "false-iso", bucket: "overthinking_check", completion: 1, outputTokens: 0, falseClarifyOrIsolate: true },
      ],
      { budgets: [5_000] },
    );
    expect(bounds.aucOac).toBeCloseTo(0.8 / 3, 4);

    // thinkingTokens takes precedence over outputTokens in evaluator and flags
    const withThinking = evaluateOptimalThinking(
      [
        { id: "long-final-short-think", bucket: "overthinking_check", completion: 1, outputTokens: 2_000, thinkingTokens: 250 },
        { id: "short-final-long-think", bucket: "overthinking_check", completion: 1, outputTokens: 300, thinkingTokens: 1_500 },
      ],
      { budgets: [500, 5_000], overthinkingWarnTokens: 1_200 },
    );
    expect(withThinking.oacByBudget).toEqual([
      { budgetTokens: 500, oac: 0.5 },
      { budgetTokens: 5_000, oac: 1 },
    ]);
    // ((1 - 250/5000) + (1 - 1500/5000)) / 2 = (0.95 + 0.70) / 2 = 0.825
    expect(withThinking.aucOac).toBe(0.825);
    expect(withThinking.avgThinkingTokens).toBe(875);
    expect(withThinking.overthinkingFlaggedIds).toEqual(["short-final-long-think"]);

    // thinkingTokens differentiation in classifyThinkingBalance
    expect(classifyThinkingBalance({ difficulty: "trivial", phase: "direct", outcome: "completed", thinkingTokens: 450 })).toBe("overthinking");
    expect(classifyThinkingBalance({ difficulty: "trivial", phase: "direct", outcome: "completed", thinkingTokens: 350 })).toBe("optimal");
    expect(classifyThinkingBalance({ difficulty: "standard", phase: "direct", outcome: "completed", thinkingTokens: 1_600 })).toBe("overthinking");
    expect(classifyThinkingBalance({ difficulty: "complex", phase: "direct", outcome: "completed", thinkingTokens: 4_100 })).toBe("overthinking");
    expect(classifyThinkingBalance({ difficulty: "complex", phase: "direct", outcome: "completed", thinkingTokens: 3_500 })).toBe("optimal");
    expect(classifyThinkingBalance({ difficulty: "deep_reasoning", phase: "direct", outcome: "completed", thinkingTokens: 8_100 })).toBe("overthinking");
    expect(classifyThinkingBalance({ difficulty: "deep_reasoning", phase: "direct", outcome: "completed", thinkingTokens: 7_000 })).toBe("optimal");
    expect(classifyThinkingBalance({ difficulty: "complex", phase: "clarifying", outcome: "completed", thinkingTokens: 900 })).toBe("overthinking");
    expect(classifyThinkingBalance({ difficulty: "complex", phase: "clarifying", outcome: "completed", thinkingTokens: 1_200, hasExistingProject: true })).toBe("optimal");
    expect(classifyThinkingBalance({ difficulty: "complex", phase: "clarifying", outcome: "completed", thinkingTokens: 1_700, hasExistingProject: true })).toBe("overthinking");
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
