import type {
  ExecutionKind,
  HarnessPolicyBundle,
  HarnessThreadRuntimeContext,
  LifecyclePhase,
  TaskDifficulty,
  TurnExecutionPolicy,
} from "../shared/contracts.ts";
import { DEFAULT_HARNESS_POLICY } from "../shared/default-policy.ts";
import { evaluateTurnExecutionPolicy, type TaskDifficultyProbs } from "../shared/policy-eval.ts";

export interface SelectTurnPolicyInput {
  policy?: HarnessPolicyBundle;
  phase: LifecyclePhase;
  planReadOnly: boolean;
  volatileInstruction?: string;
  scope: "intra_thread" | "isolated_worker" | "fresh_turn";
  difficulty: TaskDifficulty;
  difficultyP: number;
  difficultyProbs?: TaskDifficultyProbs;
  runtime?: HarnessThreadRuntimeContext;
  autoRouteEnabled: boolean;
  hasExistingProject?: boolean;
  executionKind?: ExecutionKind;
}

/**
 * Resolves the concrete TurnExecutionPolicy for a turn using cached/remote HarnessPolicyBundle
 * while preserving Prompt Cache within active threads and honoring explicit user pins.
 */
export function selectTurnExecutionPolicy(input: SelectTurnPolicyInput): TurnExecutionPolicy {
  const runtime = input.runtime;
  const activePolicy = input.policy ?? DEFAULT_HARNESS_POLICY;
  const guardrail = runtime ? activePolicy.engineGuardrails.find((g) => g.driverKind === runtime.driverKind) : undefined;
  const disableNativePlanMode = input.planReadOnly && guardrail?.disableNativePlanMode === true ? true : undefined;

  if (!runtime) {
    return {
      planReadOnly: input.planReadOnly,
      ...(input.volatileInstruction ? { volatileInstruction: input.volatileInstruction } : {}),
      ...(disableNativePlanMode ? { disableNativePlanMode } : {}),
    };
  }

  return evaluateTurnExecutionPolicy({
    policy: activePolicy,
    phase: input.phase,
    planReadOnly: input.planReadOnly,
    volatileInstruction: input.volatileInstruction,
    scope: input.scope,
    difficulty: input.difficulty,
    difficultyP: input.difficultyP,
    ...(input.difficultyProbs ? { difficultyProbs: input.difficultyProbs } : {}),
    driverKind: runtime.driverKind,
    instanceId: runtime.instanceId,
    currentModel: runtime.model,
    ...(runtime.tierHint ? { tierHint: runtime.tierHint } : {}),
    pinnedEffort: runtime.pinnedEffort ?? Boolean(runtime.effort || runtime.variant),
    pinnedModel: runtime.pinnedModel ?? runtime.threadPinnedModel ?? false,
    autoRouteEnabled: input.autoRouteEnabled,
    contextTokens: runtime.contextTokens,
    offeredEffortLevels: runtime.offeredEffortLevels,
    offeredVariants: runtime.offeredVariants,
    supportsModelVariants: runtime.supportsModelVariants,
    catalogModels: runtime.catalogModels,
    ...(input.hasExistingProject !== undefined ? { hasExistingProject: input.hasExistingProject } : {}),
    ...(input.executionKind !== undefined ? { executionKind: input.executionKind } : {}),
  });
}
