import { z } from "zod";
import {
  AutoRouteDecisionSchema,
  HarnessPolicyBundleSchema,
  HarnessTelemetryEventSchema,
  MODEL_TIERS,
  type TaskDifficulty,
  TurnExecutionPolicySchema,
} from "./policy-schema.ts";
import { RouteQuotaWindowsSchema } from "./route-scoring.ts";

export const HarnessDecideRequestSchema = z.strictObject({
  seam: z.enum(["sessionLifecycle", "turnEffort", "roomRouting", "inboxTriage", "keyCheck"]).default("sessionLifecycle"),
  phase: z.enum(["direct", "clarifying", "executing_isolated", "verifying", "awaiting_fix", "awaiting_acceptance"]),
  state: z.record(z.string(), z.unknown()),
  questions: z.record(z.string().min(1).max(64), z.unknown()),
  runtime: z
    .strictObject({
      driverKind: z.string().min(1).max(64),
      model: z.string().min(1).max(160),
      effort: z.string().max(64).optional(),
      variant: z.string().max(64).optional(),
      pinnedEffort: z.boolean().optional(),
      pinnedModel: z.boolean().optional(),
      contextTokens: z.number().nonnegative().optional(),
      windowTokens: z.number().positive().optional(),
      priorTurnUsedTools: z.boolean().optional(),
      autoRoute: z.boolean().optional(),
      offeredEffortLevels: z.array(z.string().min(1).max(64)).max(16).optional(),
      offeredVariants: z.array(z.string().min(1).max(64)).max(32).optional(),
      supportsModelVariants: z.boolean().optional(),
      tierHint: z.enum(MODEL_TIERS).optional(),
      quotaWindows: RouteQuotaWindowsSchema.optional(),
    })
    .optional(),
});
export type HarnessDecideRequest = z.infer<typeof HarnessDecideRequestSchema>;

export const HarnessDecideResponseSchema = z.strictObject({
  provider: z.string().min(1).max(64),
  model: z.string(),
  policyVersion: z.string(),
  answers: z.record(z.string(), z.unknown()),
  recommendedPolicy: TurnExecutionPolicySchema.optional(),
  autoRoute: AutoRouteDecisionSchema.optional(),
});
export type HarnessDecideResponse = z.infer<typeof HarnessDecideResponseSchema>;

export const HarnessCapabilitiesResponseSchema = z.strictObject({
  available: z.boolean(),
  provider: z.string().min(1).max(64),
  model: z.string(),
  policyVersion: z.string(),
  seams: z.array(z.string()),
  limits: z.strictObject({
    maxStateBytes: z.number().int().positive(),
    maxBodyBytes: z.number().int().positive(),
  }),
  features: z.strictObject({
    taskDifficultySignal: z.boolean(),
    hotPolicyKv: z.boolean(),
    durableStateDo: z.boolean().optional(),
    telemetry: z.boolean(),
    verificationTier: z.boolean().optional(),
    statefulCascade: z.boolean().optional(),
  }),
});
export type HarnessCapabilitiesResponse = z.infer<typeof HarnessCapabilitiesResponseSchema>;

export { HarnessPolicyBundleSchema, HarnessTelemetryEventSchema };
export type { TaskDifficulty };
