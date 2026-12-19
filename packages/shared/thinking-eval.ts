import type { FailureKind, TaskDifficulty, ThinkingBalance } from "./policy-schema.ts";

export const DEFAULT_OVERTHINKING_BUDGETS = [300, 600, 1200, 2500, 5000] as const;

export interface ThinkingEvalSample {
  id: string;
  bucket: "overthinking_check" | "underthinking_check";
  /** Normalized task completion/correctness score in [0, 1]. */
  completion: number;
  outputTokens: number;
  /** Optional explicit reasoning/thinking token count; takes precedence over outputTokens when provided. */
  thinkingTokens?: number;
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
  /** Exact closed-form normalized AUC of the step-function OAC curve over `[0, B_max]` in `[0, 1]`. */
  aucOac: number;
  /** Mean completion across underthinking_check samples in [0, 1]. */
  scoreUt: number;
  /** Harmonic mean of aucOac and scoreUt (OptimalThinkingBench F1_otb). */
  f1Otb: number;
  avgCompletion: number;
  /** Mean explicit thinkingTokens across samples providing finite thinkingTokens, or null when absent. */
  avgThinkingTokens: number | null;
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

function finiteNonNeg(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function resolveSampleTokenCost(sample: ThinkingEvalSample): number {
  if (typeof sample.thinkingTokens === "number" && Number.isFinite(sample.thinkingTokens)) {
    return Math.max(0, sample.thinkingTokens);
  }
  if (typeof sample.outputTokens === "number" && Number.isFinite(sample.outputTokens)) {
    return Math.max(0, sample.outputTokens);
  }
  return Number.POSITIVE_INFINITY;
}

function computeClosedFormAucOac(overSamples: readonly ThinkingEvalSample[], maxBudget: number): number {
  if (overSamples.length === 0 || maxBudget <= 0) return 0;
  let totalContribution = 0;
  for (const sample of overSamples) {
    if (sample.falseClarifyOrIsolate === true) continue;
    const tokens = resolveSampleTokenCost(sample);
    const areaRatio = tokens < maxBudget ? Math.max(0, 1 - tokens / maxBudget) : 0;
    totalContribution += clamp01(sample.completion) * areaRatio;
  }
  return round4(totalContribution / overSamples.length);
}

/**
 * Evaluates agent routing outcomes jointly against overthinking (wasted reasoning tokens
 * or false orchestration on simple tasks) and underthinking (quality loss on hard tasks),
 * producing exact closed-form AUC_OAC over `[0, B_max]`, Score_ut, F1_otb, and deltas.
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
  const maxB = effectiveBudgets[effectiveBudgets.length - 1]!;
  const warnTokens = options?.overthinkingWarnTokens ?? 1_200;
  const utFailThreshold = options?.underthinkingFailThreshold ?? 0.7;

  const overSamples = samples.filter((s) => s.bucket === "overthinking_check");
  const underSamples = samples.filter((s) => s.bucket === "underthinking_check");

  const oacByBudget: BudgetOacPoint[] = effectiveBudgets.map((budgetTokens) => {
    if (overSamples.length === 0) return { budgetTokens, oac: 0 };
    const total = overSamples.reduce((sum, s) => {
      const withinBudget = !s.falseClarifyOrIsolate && resolveSampleTokenCost(s) <= budgetTokens;
      return sum + (withinBudget ? clamp01(s.completion) : 0);
    }, 0);
    return { budgetTokens, oac: round4(total / overSamples.length) };
  });

  const aucOac = computeClosedFormAucOac(overSamples, maxB);

  const scoreUt =
    underSamples.length > 0
      ? round4(underSamples.reduce((sum, s) => sum + clamp01(s.completion), 0) / underSamples.length)
      : 0;

  const f1Otb = aucOac + scoreUt > 0 ? round4((2 * aucOac * scoreUt) / (aucOac + scoreUt)) : 0;

  const avgCompletion =
    samples.length > 0
      ? round4(samples.reduce((sum, s) => sum + clamp01(s.completion), 0) / samples.length)
      : 0;

  const thinkingSamples = samples.filter(
    (s) => typeof s.thinkingTokens === "number" && Number.isFinite(s.thinkingTokens),
  );
  const avgThinkingTokens =
    thinkingSamples.length > 0
      ? round4(thinkingSamples.reduce((sum, s) => sum + Math.max(0, s.thinkingTokens!), 0) / thinkingSamples.length)
      : null;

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
    .filter((s) => s.falseClarifyOrIsolate === true || resolveSampleTokenCost(s) > warnTokens)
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
    avgThinkingTokens,
    gainOverBaseline,
    costDeltaPct,
    overthinkingFlaggedIds,
    underthinkingFlaggedIds,
    cascadeCount,
    cascadeSuccessRate,
  };
}

function exceedsDifficultyThinkingCap(
  difficulty: TaskDifficulty | undefined,
  outTok: number | undefined,
  thinkTok: number | undefined,
  durMs: number | undefined,
): boolean {
  switch (difficulty) {
    case "trivial":
      return (
        (thinkTok !== undefined && thinkTok > 400) ||
        (outTok !== undefined && outTok > 800) ||
        (durMs !== undefined && durMs > 20_000)
      );
    case "standard":
      return (thinkTok !== undefined && thinkTok > 1_500) || (outTok !== undefined && outTok > 3_500);
    case "complex":
      return thinkTok !== undefined && thinkTok > 4_000;
    case "deep_reasoning":
      return thinkTok !== undefined && thinkTok > 8_000;
    default:
      return false;
  }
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
  thinkingTokens?: number;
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

  const failedOrReworked =
    input.outcome === "failed" ||
    input.outcome === "verified_rework" ||
    input.outcome === "rejected_rework" ||
    (typeof input.reworkCount === "number" && input.reworkCount > 0);
  if (failedOrReworked) {
    return "underthinking";
  }

  const outTok = finiteNonNeg(input.outputTokens);
  const thinkTok = finiteNonNeg(input.thinkingTokens);
  const durMs = finiteNonNeg(input.durationMs);

  const clarifyingTokenCap = input.hasExistingProject === true ? 2_500 : 1_200;
  const clarifyingThinkingCap = input.hasExistingProject === true ? 1_600 : 800;
  const clarifyingDurationCapMs = input.hasExistingProject === true ? 90_000 : 30_000;

  if (
    input.phase === "clarifying" &&
    ((outTok !== undefined && outTok > clarifyingTokenCap) ||
      (thinkTok !== undefined && thinkTok > clarifyingThinkingCap) ||
      (durMs !== undefined && durMs > clarifyingDurationCapMs))
  ) {
    return "overthinking";
  }

  if (exceedsDifficultyThinkingCap(input.difficulty, outTok, thinkTok, durMs)) {
    return "overthinking";
  }

  return "optimal";
}
