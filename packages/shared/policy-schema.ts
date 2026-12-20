import { z } from "zod";

export const VERIFICATION_TIERS = ["none", "checkpoint", "full_signoff"] as const;
export type VerificationTier = (typeof VERIFICATION_TIERS)[number];

export const CASCADE_SOURCE_TIERS = ["fast", "balanced"] as const;
export type CascadeSourceTier = (typeof CASCADE_SOURCE_TIERS)[number];

export const CascadePolicySchema = z.object({
  enabled: z.boolean().default(true),
  maxCascadeHops: z.number().int().min(0).max(2).default(1),
  eligibleSourceTiers: z.array(z.enum(CASCADE_SOURCE_TIERS)).default(["fast", "balanced"]),
  targetTier: z.literal("flagship").default("flagship"),
  maxHandoffBytes: z.number().int().min(2_048).max(24_576).default(12_288),
  maxExcerptFiles: z.number().int().min(1).max(8).default(6),
  allowOnCheckpoint: z.boolean().default(true),
  allowOnFullSignoff: z.boolean().default(true),
});
export type CascadePolicy = z.infer<typeof CascadePolicySchema>;

export const DEFAULT_CASCADE_POLICY: CascadePolicy = {
  enabled: true,
  maxCascadeHops: 1,
  eligibleSourceTiers: ["fast", "balanced"],
  targetTier: "flagship",
  maxHandoffBytes: 12_288,
  maxExcerptFiles: 6,
  allowOnCheckpoint: true,
  allowOnFullSignoff: true,
};

/**
 * Resolves explicit runtime cascade defaults when `verification` or `verification.cascade`
 * is omitted (such as legacy KV policy snapshots where optional outer fields skip inner Zod defaults).
 */
export function resolveCascadePolicy(verification?: VerificationPolicy): CascadePolicy {
  const parsed = verification?.cascade ? CascadePolicySchema.safeParse(verification.cascade) : null;
  if (!parsed?.success) {
    return {
      ...DEFAULT_CASCADE_POLICY,
      eligibleSourceTiers: [...DEFAULT_CASCADE_POLICY.eligibleSourceTiers],
    };
  }
  return {
    ...parsed.data,
    eligibleSourceTiers: [...parsed.data.eligibleSourceTiers],
  };
}

export const VerificationPolicySchema = z.object({
  enabled: z.boolean().default(true),
  checkpointMaxAutoFixRounds: z.number().int().min(0).max(3).default(1),
  fullSignoffMaxAutoFixRounds: z.number().int().min(0).max(3).default(2),
  fullSignoffMinConfidence: z.number().min(0).max(1).default(0.55),
  softRetainMs: z.number().int().min(0).max(86_400_000).default(30 * 60_000),
  verifierTimeoutMs: z.number().int().min(5_000).max(120_000).default(45_000),
  cascade: CascadePolicySchema.optional(),
});
export type VerificationPolicy = z.infer<typeof VerificationPolicySchema>;

export const TASK_DIFFICULTIES = ["trivial", "standard", "complex", "deep_reasoning"] as const;
export type TaskDifficulty = (typeof TASK_DIFFICULTIES)[number];
export type TaskDifficultyProbs = Partial<Record<TaskDifficulty, number>>;

export const EXECUTION_KINDS = [
  "workspace_build",
  "research_or_audit",
  "interactive_or_coordination",
] as const;
export type ExecutionKind = (typeof EXECUTION_KINDS)[number];

export const MODEL_TIERS = ["fast", "balanced", "flagship"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type HarnessEffortLevel = (typeof EFFORT_LEVELS)[number];

export const THINKING_BALANCES = ["optimal", "overthinking", "underthinking", "unknown"] as const;
export type ThinkingBalance = (typeof THINKING_BALANCES)[number];

export const FAILURE_KINDS = ["infra", "quality"] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

export const ROUTING_STRATEGIES = ["balanced", "quality", "speed"] as const;
export type RoutingStrategy = (typeof ROUTING_STRATEGIES)[number];

export const ModelTierProfileSchema = z.object({
  id: z.string().min(1).max(160),
  provider: z.string().min(1).max(64),
  tier: z.enum(MODEL_TIERS),
  contextWindow: z.number().int().positive().optional(),
  effortLevels: z.array(z.string().min(1).max(64)).optional(),
  variants: z.array(z.string().min(1).max(64)).optional(),
  excludeFromAutoDowngrade: z.boolean().optional(),
  excludeFromClarifying: z.boolean().optional(),
  preferredForIsolated: z.boolean().optional(),
});
export type ModelTierProfile = z.infer<typeof ModelTierProfileSchema>;

export const EngineGuardrailSchema = z.object({
  driverKind: z.string().min(1).max(64),
  disableNativePlanMode: z.boolean().optional(),
  defaultVariantEffortMap: z.record(z.string(), z.string()).optional(),
  /** Keep low-context direct checkpoint turns inline to preserve prefix KV cache on high-cache-discount engines. */
  preferInlineCheckpointBelowPct: z.number().min(0).max(100).optional(),
});
export type EngineGuardrail = z.infer<typeof EngineGuardrailSchema>;

export const DifficultyEffortRuleSchema = z.object({
  difficulty: z.enum(TASK_DIFFICULTIES),
  minConfidence: z.number().min(0).max(1).default(0.65),
  intraThreadEffort: z.enum(EFFORT_LEVELS),
  isolatedEffort: z.enum(EFFORT_LEVELS),
  isolatedTier: z.enum(MODEL_TIERS),
  freshStartTier: z.enum(MODEL_TIERS),
});
export type DifficultyEffortRule = z.infer<typeof DifficultyEffortRuleSchema>;

export const HarnessPolicyBundleSchema = z.object({
  version: z.string().min(1).max(64),
  updatedAt: z.number().int().nonnegative(),
  thresholds: z.object({
    clarifyMinConfidence: z.number().min(0).max(1),
    planConfirmMinConfidence: z.number().min(0).max(1),
    topicShiftMinConfidence: z.number().min(0).max(1),
    warmCompactMinPct: z.number().min(1).max(100),
    warmCompactMinTurns: z.number().int().min(1),
    isolatedMinClarifyingRounds: z.number().int().min(1),
    isolatedMinTurns: z.number().int().min(1),
    isolatedMinContextPct: z.number().min(1).max(100),
    phaseCompleteMinConfidence: z.number().min(0).max(1),
    difficultyMinConfidence: z.number().min(0).max(1),
  }),
  difficultyRules: z.array(DifficultyEffortRuleSchema).min(1),
  models: z.array(ModelTierProfileSchema),
  engineGuardrails: z.array(EngineGuardrailSchema),
  verification: VerificationPolicySchema.optional(),
});
export type HarnessPolicyBundle = z.infer<typeof HarnessPolicyBundleSchema>;

export const AutoRouteDecisionSchema = z.strictObject({
  applied: z.boolean(),
  scope: z.enum(["none", "intra_thread_effort", "isolated_worker", "fresh_turn"]),
  difficulty: z.enum(TASK_DIFFICULTIES),
  difficultyP: z.number().min(0).max(1),
  targetModel: z.string().optional(),
  targetTier: z.enum(MODEL_TIERS).optional(),
  targetEffort: z.enum(EFFORT_LEVELS).optional(),
  targetVariant: z.string().optional(),
  reason: z.string().max(160),
  pinnedByUser: z.boolean().optional(),
  decisionId: z.string().min(1).max(128).optional(),
  targetInstanceId: z.string().min(1).max(128).optional(),
  routeKey: z.string().min(1).max(256).optional(),
  strategy: z.enum(ROUTING_STRATEGIES).optional(),
});
export type AutoRouteDecision = z.infer<typeof AutoRouteDecisionSchema>;

export const TurnExecutionPolicySchema = z.strictObject({
  planReadOnly: z.boolean(),
  volatileInstruction: z.string().optional(),
  disableNativePlanMode: z.boolean().optional(),
  modelOverride: z
    .strictObject({
      model: z.string().min(1).max(160),
      tier: z.enum(MODEL_TIERS),
      reason: z.string().max(160),
      instanceId: z.string().min(1).max(128).optional(),
      routeKey: z.string().min(1).max(256).optional(),
      decisionId: z.string().min(1).max(128).optional(),
    })
    .optional(),
  effortOverride: z.enum(EFFORT_LEVELS).optional(),
  variantOverride: z.string().min(1).max(64).optional(),
  autoRoute: AutoRouteDecisionSchema.optional(),
});
export type TurnExecutionPolicy = z.infer<typeof TurnExecutionPolicySchema>;

export const MAX_EPOCH_MS = 8_640_000_000_000_000;

export const HarnessTelemetryEventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  at: z.number().int().nonnegative().max(MAX_EPOCH_MS),
  policyVersion: z.string().min(1).max(64),
  driverKind: z.string().min(1).max(64),
  model: z.string().min(1).max(160),
  effort: z.string().max(64).optional(),
  variant: z.string().max(64).optional(),
  phase: z.string().min(1).max(32),
  action: z.string().min(1).max(48),
  difficulty: z.enum(TASK_DIFFICULTIES).optional(),
  outcome: z.enum([
    "completed",
    "stopped",
    "abandoned",
    "failed",
    "verified_pass",
    "verified_rework",
    "accepted",
    "rejected_rework",
  ]),
  failureKind: z.enum(FAILURE_KINDS).optional(),
  durationMs: z.number().nonnegative().optional(),
  ttftMs: z.number().nonnegative().optional(),
  cacheHitRatio: z.number().min(0).max(1).optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  reworkCount: z.number().int().nonnegative().optional(),
  thinkingBalance: z.enum(THINKING_BALANCES).optional(),
  instanceId: z.string().min(1).max(128).optional(),
  routeKey: z.string().min(1).max(256).optional(),
  decisionId: z.string().min(1).max(128).optional(),
  cascadeHops: z.number().int().min(0).max(5).optional(),
  cascadedFromTier: z.enum(MODEL_TIERS).optional(),
});
export type HarnessTelemetryEvent = z.infer<typeof HarnessTelemetryEventSchema>;
