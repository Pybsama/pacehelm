import { DEFAULT_CASCADE_POLICY, type HarnessPolicyBundle } from "./policy-schema.ts";

/**
 * Default dual-axis PaceGate routing and verification policy across public AI provider tiers.
 * Can be overridden at runtime via JSON or edge KV without rebuilding host clients.
 */
export const DEFAULT_HARNESS_POLICY: HarnessPolicyBundle = {
  version: "pacegate-default-v1",
  updatedAt: 1796709600000,
  thresholds: {
    clarifyMinConfidence: 0.65,
    planConfirmMinConfidence: 0.65,
    topicShiftMinConfidence: 0.85,
    warmCompactMinPct: 35,
    warmCompactMinTurns: 6,
    isolatedMinClarifyingRounds: 2,
    isolatedMinTurns: 2,
    isolatedMinContextPct: 15,
    phaseCompleteMinConfidence: 0.75,
    difficultyMinConfidence: 0.5,
  },
  difficultyRules: [
    {
      difficulty: "trivial",
      minConfidence: 0.5,
      intraThreadEffort: "low",
      isolatedEffort: "low",
      isolatedTier: "fast",
      freshStartTier: "fast",
    },
    {
      difficulty: "standard",
      minConfidence: 0.5,
      intraThreadEffort: "low",
      isolatedEffort: "low",
      isolatedTier: "balanced",
      freshStartTier: "balanced",
    },
    {
      difficulty: "complex",
      minConfidence: 0.5,
      intraThreadEffort: "medium",
      isolatedEffort: "medium",
      isolatedTier: "balanced",
      freshStartTier: "balanced",
    },
    {
      difficulty: "deep_reasoning",
      minConfidence: 0.6,
      intraThreadEffort: "high",
      isolatedEffort: "high",
      isolatedTier: "flagship",
      freshStartTier: "balanced",
    },
  ],
  models: [
    // OpenAI / Codex
    {
      id: "gpt-5",
      provider: "openai",
      tier: "flagship",
      contextWindow: 400_000,
      effortLevels: ["low", "medium", "high", "xhigh"],
    },
    {
      id: "gpt-5-mini",
      provider: "openai",
      tier: "fast",
      contextWindow: 400_000,
      effortLevels: ["low", "medium", "high"],
    },
    {
      id: "gpt-4.1",
      provider: "openai",
      tier: "balanced",
      contextWindow: 1_000_000,
      effortLevels: ["low", "medium", "high"],
      preferredForIsolated: true,
    },
    // Anthropic / Claude
    {
      id: "claude-opus-4-1",
      provider: "anthropic",
      tier: "flagship",
      contextWindow: 200_000,
      effortLevels: ["low", "medium", "high"],
    },
    {
      id: "claude-sonnet-4-5",
      provider: "anthropic",
      tier: "balanced",
      contextWindow: 200_000,
      effortLevels: ["low", "medium", "high"],
      preferredForIsolated: true,
    },
    {
      id: "claude-haiku-4-5",
      provider: "anthropic",
      tier: "fast",
      contextWindow: 200_000,
      effortLevels: ["low", "medium", "high"],
    },
    // Google / Gemini
    {
      id: "gemini-2.5-pro",
      provider: "google",
      tier: "flagship",
      contextWindow: 1_048_576,
      variants: ["low", "medium", "high", "xhigh"],
      preferredForIsolated: true,
    },
    {
      id: "gemini-2.5-flash",
      provider: "google",
      tier: "fast",
      contextWindow: 1_048_576,
      variants: ["low", "medium", "high"],
    },
    // xAI / Grok
    {
      id: "grok-4",
      provider: "grok",
      tier: "flagship",
      contextWindow: 256_000,
      effortLevels: ["low", "medium", "high"],
      preferredForIsolated: true,
    },
    {
      id: "grok-4-fast",
      provider: "grok",
      tier: "fast",
      contextWindow: 256_000,
      effortLevels: ["low", "medium", "high"],
    },
  ],
  engineGuardrails: [
    {
      driverKind: "grokAgent",
      disableNativePlanMode: true,
    },
  ],
  verification: {
    enabled: true,
    checkpointMaxAutoFixRounds: 1,
    fullSignoffMaxAutoFixRounds: 2,
    fullSignoffMinConfidence: 0.55,
    softRetainMs: 1_800_000,
    verifierTimeoutMs: 45_000,
    cascade: {
      ...DEFAULT_CASCADE_POLICY,
      eligibleSourceTiers: [...DEFAULT_CASCADE_POLICY.eligibleSourceTiers],
    },
  },
};

export const DEFAULT_PACEGATE_POLICY = DEFAULT_HARNESS_POLICY;
