import type { FailureKind, TaskDifficulty, ThinkingBalance } from "./policy-schema.ts";

export const DEFAULT_OVERTHINKING_BUDGETS = [300, 600, 1200, 2500, 5000] as const;

export interface ThinkingEvalSample {
  id: string;
  bucket: "overthinking_check" | "underthinking_check";
  /** Normalized task completion/correctness score in [0, 1]. */
  completion: number;
  outputTokens: number;
  totalTokens?: number;
  costUsd?: number;
  durationMs?: number;
  /** Baseline fixed-model completion in [0, 1] for absolute completion delta computation. */
  baselineCompletion?: number;
  baselineCostUsd?: number;
  /** True when a simple/direct prompt falsely triggered read-only clarifying or isolated execution. */
  falseClarifyOrIsolate?: boolean;
  /** Number of automatic verification or user-requested rework cycles. */
  reworkCount?: number;
  /** Number of stateful cascade escalations performed for this sample, if any. */
  cascadeHops?: number;
  /** Whether the sample ultimately succeeded after a stateful cascade escalation. */
  cascadeSucceeded?: boolean;
}

export interface BudgetOacPoint {
  budgetTokens: number;
  oac: number;
}

export interface ThinkingEvalSummary {
  sampleCount: number;
  overthinkingCount: number;
  underthinkingCount: number;
  oacByBudget: BudgetOacPoint[];
  /** Normalized trapezoidal AUC across output token budgets in [0, 1]. */
  aucOac: number;
  /** Mean completion across underthinking_check samples in [0, 1]. */
  scoreUt: number;
  /** Harmonic mean of aucOac and scoreUt (OptimalThinkingBench F1_otb). */
  f1Otb: number;
  avgCompletion: number;
  /** Mean completion gain relative to baseline single-model configuration (absolute completion delta). */
  gainOverBaseline: number | null;
  /** Percentage delta in total USD cost vs baselineCostUsd when baseline costs are provided. */
  costDeltaPct: number | null;
  overthinkingFlaggedIds: string[];
  underthinkingFlaggedIds: string[];
  cascadeCount: number;
  cascadeSuccessRate: number | null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Evaluates agent routing outcomes jointly against overthinking (wasted reasoning tokens
 * or false orchestration on simple tasks) and underthinking (quality loss on hard tasks),
 * producing AUC_OAC, Score_ut, F1_otb, and absolute completion delta.
 */
export function evaluateOptimalThinking(
  samples: readonly ThinkingEvalSample[],
  options?: {
    budgets?: readonly number[];
    overthinkingWarnTokens?: number;
    underthinkingFailThreshold?: number;
  },
): ThinkingEvalSummary {
  const rawBudgets = options?.budgets?.length ? options.budgets : DEFAULT_OVERTHINKING_BUDGETS;
  const budgets = [...new Set(rawBudgets.filter((b) => Number.isFinite(b) && b > 0))].sort((a, b) => a - b);
  const effectiveBudgets = budgets.length > 0 ? budgets : [...DEFAULT_OVERTHINKING_BUDGETS];
  const warnTokens = options?.overthinkingWarnTokens ?? 1_200;
  const utFailThreshold = options?.underthinkingFailThreshold ?? 0.7;

  const overSamples = samples.filter((s) => s.bucket === "overthinking_check");
  const underSamples = samples.filter((s) => s.bucket === "underthinking_check");

  const oacByBudget: BudgetOacPoint[] = effectiveBudgets.map((budgetTokens) => {
    if (overSamples.length === 0) return { budgetTokens, oac: 0 };
    const total = overSamples.reduce((sum, s) => {
      const withinBudget = !s.falseClarifyOrIsolate && s.outputTokens <= budgetTokens;
      return sum + (withinBudget ? clamp01(s.completion) : 0);
    }, 0);
    return { budgetTokens, oac: round4(total / overSamples.length) };
  });

  let aucOac = 0;
  if (overSamples.length > 0) {
    if (oacByBudget.length === 1) {
      aucOac = oacByBudget[0]!.oac;
    } else {
      const minB = oacByBudget[0]!.budgetTokens;
      const maxB = oacByBudget[oacByBudget.length - 1]!.budgetTokens;
      const span = maxB - minB;
      if (span > 0) {
        let area = 0;
        for (let i = 0; i < oacByBudget.length - 1; i += 1) {
          const left = oacByBudget[i]!;
          const right = oacByBudget[i + 1]!;
          area += ((left.oac + right.oac) / 2) * (right.budgetTokens - left.budgetTokens);
        }
        aucOac = round4(area / span);
      }
    }
  }

  const scoreUt =
    underSamples.length > 0
      ? round4(underSamples.reduce((sum, s) => sum + clamp01(s.completion), 0) / underSamples.length)
      : 0;

  const f1Otb = aucOac + scoreUt > 0 ? round4((2 * aucOac * scoreUt) / (aucOac + scoreUt)) : 0;

  const avgCompletion =
    samples.length > 0
      ? round4(samples.reduce((sum, s) => sum + clamp01(s.completion), 0) / samples.length)
      : 0;

  const gainSamples = samples.filter(
    (s) => typeof s.baselineCompletion === "number" && Number.isFinite(s.baselineCompletion),
  );
  const gainOverBaseline =
    gainSamples.length > 0
      ? round4(
          gainSamples.reduce((sum, s) => sum + (clamp01(s.completion) - clamp01(s.baselineCompletion!)), 0) /
            gainSamples.length,
        )
      : null;

  const costSamples = samples.filter(
    (s) =>
      typeof s.costUsd === "number" &&
      Number.isFinite(s.costUsd) &&
      typeof s.baselineCostUsd === "number" &&
      Number.isFinite(s.baselineCostUsd) &&
      s.baselineCostUsd > 0,
  );
  let costDeltaPct: number | null = null;
  if (costSamples.length > 0) {
    const actualCost = costSamples.reduce((sum, s) => sum + s.costUsd!, 0);
    const baselineCost = costSamples.reduce((sum, s) => sum + s.baselineCostUsd!, 0);
    if (baselineCost > 0) {
      costDeltaPct = round4(((actualCost - baselineCost) / baselineCost) * 100);
    }
  }

  const overthinkingFlaggedIds = overSamples
    .filter((s) => s.falseClarifyOrIsolate === true || s.outputTokens > warnTokens)
    .map((s) => s.id);

  const underthinkingFlaggedIds = underSamples
    .filter((s) => clamp01(s.completion) < utFailThreshold || (s.reworkCount ?? 0) >= 2)
    .map((s) => s.id);

  const cascadeSamples = samples.filter((s) => typeof s.cascadeHops === "number" && s.cascadeHops > 0);
  const cascadeCount = cascadeSamples.length;
  const cascadeSuccessRate =
    cascadeCount > 0
      ? round4(cascadeSamples.filter((s) => s.cascadeSucceeded === true).length / cascadeCount)
      : null;

  return {
    sampleCount: samples.length,
    overthinkingCount: overSamples.length,
    underthinkingCount: underSamples.length,
    oacByBudget,
    aucOac,
    scoreUt,
    f1Otb,
    avgCompletion,
    gainOverBaseline,
    costDeltaPct,
    overthinkingFlaggedIds,
    underthinkingFlaggedIds,
    cascadeCount,
    cascadeSuccessRate,
  };
}

/**
 * Deterministic zero-LLM online classifier tagging lifecycle telemetry outcomes as
 * optimal, overthinking, underthinking, or unknown (for infrastructure/execution failures)
 * for threshold calibration.
 */
export function classifyThinkingBalance(input: {
  difficulty?: TaskDifficulty;
  phase?: string;
  outcome?: string;
  failureKind?: FailureKind;
  outputTokens?: number;
  durationMs?: number;
  reworkCount?: number;
  hasExistingProject?: boolean;
}): ThinkingBalance {
  const isInfraFailure =
    input.failureKind === "infra" ||
    (input.failureKind === undefined &&
      input.outcome === "failed" &&
      input.phase === "executing_isolated");
  if (isInfraFailure) {
    return "unknown";
  }

  const isLightweightTier = input.difficulty === "trivial" || input.difficulty === "standard";
  const failedOrReworked =
    input.outcome === "failed" ||
    input.outcome === "verified_rework" ||
    input.outcome === "rejected_rework" ||
    (typeof input.reworkCount === "number" && input.reworkCount > 0);

  if (isLightweightTier && failedOrReworked) {
    return "underthinking";
  }

  const clarifyingTokenCap = input.hasExistingProject === true ? 2_500 : 1_200;
  const clarifyingDurationCapMs = input.hasExistingProject === true ? 90_000 : 30_000;

  if (
    input.phase === "clarifying" &&
    ((typeof input.outputTokens === "number" && input.outputTokens > clarifyingTokenCap) ||
      (typeof input.durationMs === "number" && input.durationMs > clarifyingDurationCapMs))
  ) {
    return "overthinking";
  }

  if (
    input.difficulty === "trivial" &&
    ((typeof input.outputTokens === "number" && input.outputTokens > 800) ||
      (typeof input.durationMs === "number" && input.durationMs > 20_000))
  ) {
    return "overthinking";
  }

  if (input.difficulty === "standard" && typeof input.outputTokens === "number" && input.outputTokens > 3_500) {
    return "overthinking";
  }

  return "optimal";
}
