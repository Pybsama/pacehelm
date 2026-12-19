import { describe, expect, it } from "vitest";
import {
  HarnessPolicyBundleSchema,
  redactSensitivePayload,
  redactSensitiveText,
  type HarnessPolicyBundle,
} from "../../packages/shared/contracts.ts";
import { DEFAULT_HARNESS_POLICY } from "../../packages/shared/default-policy.ts";
import {
  evaluateTurnExecutionPolicy,
  findCatalogModel,
  findPolicyProfile,
  inferTierFromName,
  isSameModelId,
  modelVendor,
  normalizeProviderName,
  selectCascadeEscalationPolicy,
  type PolicyEvaluationInput,
} from "../../packages/shared/policy-eval.ts";

function evalPolicy(overrides: Partial<PolicyEvaluationInput>) {
  return evaluateTurnExecutionPolicy({
    policy: DEFAULT_HARNESS_POLICY,
    phase: "direct",
    planReadOnly: false,
    scope: "fresh_turn",
    difficulty: "standard",
    difficultyP: 0.9,
    driverKind: "codex",
    currentModel: "gpt-4.1",
    ...overrides,
  });
}

describe("shared contracts and dual-axis policy evaluation", () => {
  it("redacts tokens, secrets, and private keys while preserving numeric token stats", () => {
    expect(redactSensitiveText("Authorization: Bearer super_secret_token_123456")).toContain("Bearer [REDACTED]");
    expect(redactSensitiveText("STRIPE_KEY=sk_test_1234567890abcdef")).toContain("[REDACTED");
    const redacted = redactSensitivePayload({
      apiKey: "secret",
      authToken: "pg_live_secret_value",
      token: 12345,
      contextTokens: 42_000,
      windowTokens: 200_000,
      inputTokens: 12_000,
      outputTokens: 640,
      cacheReadInputTokens: 9_600,
      completionTokens: null,
      promptTokens: "sk-leaked-string-in-count-field",
      safe: "ok",
    });
    expect(redacted).toEqual({
      apiKey: "[REDACTED]",
      authToken: "[REDACTED]",
      token: "[REDACTED]",
      contextTokens: 42_000,
      windowTokens: 200_000,
      inputTokens: 12_000,
      outputTokens: 640,
      cacheReadInputTokens: 9_600,
      completionTokens: null,
      promptTokens: "[REDACTED]",
      safe: "ok",
    });
  });

  it("boosts effort and isolated tier for non-trivial research_or_audit turns", () => {
    const researchIntra = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "direct",
      planReadOnly: false,
      scope: "intra_thread",
      difficulty: "standard",
      difficultyP: 0.85,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      pinnedEffort: false,
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      executionKind: "research_or_audit",
    });
    expect(researchIntra.effortOverride).toBe("medium");

    const researchIsolated = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "executing_isolated",
      planReadOnly: false,
      scope: "isolated_worker",
      difficulty: "complex",
      difficultyP: 0.88,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      catalogModels: [
        { id: "gpt-5", provider: "openai", effortLevels: ["low", "medium", "high", "xhigh"] },
        { id: "gpt-4.1", provider: "openai", effortLevels: ["low", "medium", "high"] },
        { id: "gpt-5-mini", provider: "openai", effortLevels: ["low", "medium", "high"] },
      ],
      executionKind: "research_or_audit",
    });
    expect(researchIsolated.modelOverride?.model).toBe("gpt-5");
    expect(researchIsolated.modelOverride?.tier).toBe("flagship");
    expect(researchIsolated.effortOverride).toBe("high");
  });

  it("keeps active thread model fixed to protect Prompt Cache while tuning intra-thread Codex effort", () => {
    const lowTurn = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "standard",
      difficultyP: 0.85,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      pinnedEffort: false,
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
    });
    expect(lowTurn.modelOverride).toBeUndefined();
    expect(lowTurn.effortOverride).toBe("low");
    expect(lowTurn.autoRoute?.scope).toBe("intra_thread_effort");

    const hardDirect = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "direct",
      planReadOnly: false,
      scope: "intra_thread",
      difficulty: "deep_reasoning",
      difficultyP: 0.88,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      pinnedEffort: false,
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
    });
    expect(hardDirect.modelOverride).toBeUndefined();
    expect(hardDirect.effortOverride).toBe("high");
  });

  it("allocates model variants via variantOverride when supportsModelVariants is enabled", () => {
    const res = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "direct",
      planReadOnly: false,
      scope: "intra_thread",
      difficulty: "complex",
      difficultyP: 0.9,
      driverKind: "geminiAgent",
      currentModel: "gemini-2.5-pro",
      pinnedEffort: false,
      supportsModelVariants: true,
      offeredVariants: ["low", "medium", "high", "xhigh"],
    });
    expect(res.effortOverride).toBeUndefined();
    expect(res.variantOverride).toBe("medium");
    expect(res.autoRoute?.applied).toBe(true);
  });

  it("upgrades isolated worker to flagship tier on deep_reasoning while respecting excludeFromAutoDowngrade", () => {
    const codexIso = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "executing_isolated",
      planReadOnly: false,
      scope: "isolated_worker",
      difficulty: "deep_reasoning",
      difficultyP: 0.9,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      catalogModels: [
        { id: "gpt-5", provider: "openai", effortLevels: ["low", "medium", "high", "xhigh"] },
        { id: "gpt-4.1", provider: "openai", effortLevels: ["low", "medium", "high"] },
        { id: "gpt-5-mini", provider: "openai", effortLevels: ["low", "medium", "high"] },
      ],
    });
    expect(codexIso.modelOverride?.model).toBe("gpt-5");
    expect(codexIso.modelOverride?.tier).toBe("flagship");
    expect(codexIso.effortOverride).toBe("high");

    const customPolicy: HarnessPolicyBundle = {
      ...DEFAULT_HARNESS_POLICY,
      models: [
        ...DEFAULT_HARNESS_POLICY.models,
        {
          id: "grok-legacy",
          provider: "grok",
          tier: "fast",
          effortLevels: ["low", "medium", "high"],
          excludeFromAutoDowngrade: true,
        },
      ],
    };
    const grokFreshTrivial = evaluateTurnExecutionPolicy({
      policy: customPolicy,
      phase: "direct",
      planReadOnly: false,
      scope: "fresh_turn",
      difficulty: "trivial",
      difficultyP: 0.95,
      driverKind: "grokAgent",
      currentModel: "grok-4",
      offeredEffortLevels: ["low", "medium", "high"],
      catalogModels: [
        { id: "grok-4", provider: "grok", contextWindow: 256_000, effortLevels: ["low", "medium", "high"] },
        { id: "grok-legacy", provider: "grok", effortLevels: ["low", "medium", "high"] },
      ],
    });
    expect(grokFreshTrivial.modelOverride).toBeUndefined();
    expect(grokFreshTrivial.effortOverride).toBe("low");
  });

  it("disables native plan mode on grokAgent during planReadOnly while honoring user pins", () => {
    const grokClarify = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "complex",
      difficultyP: 0.8,
      driverKind: "grokAgent",
      currentModel: "grok-4",
      pinnedEffort: true,
      pinnedModel: true,
      offeredEffortLevels: ["low", "medium", "high"],
    });
    expect(grokClarify.disableNativePlanMode).toBe(true);
    expect(grokClarify.effortOverride).toBeUndefined();
    expect(grokClarify.modelOverride).toBeUndefined();
    expect(grokClarify.autoRoute?.pinnedByUser).toBe(true);
  });

  it("scales planReadOnly effort higher when an existing project is present", () => {
    const existingComplex = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "complex",
      difficultyP: 0.85,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      hasExistingProject: true,
    });
    expect(existingComplex.effortOverride).toBe("medium");

    const existingDeep = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "deep_reasoning",
      difficultyP: 0.9,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      hasExistingProject: true,
    });
    expect(existingDeep.effortOverride).toBe("high");

    const existingStandard = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "standard",
      difficultyP: 0.85,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      hasExistingProject: true,
    });
    expect(existingStandard.effortOverride).toBe("low");

    const emptyComplex = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "complex",
      difficultyP: 0.85,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      hasExistingProject: false,
    });
    expect(emptyComplex.effortOverride).toBe("low");

    const unknownDeep = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "clarifying",
      planReadOnly: true,
      scope: "intra_thread",
      difficulty: "deep_reasoning",
      difficultyP: 0.9,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      offeredEffortLevels: ["low", "medium", "high", "xhigh"],
    });
    expect(unknownDeep.effortOverride).toBe("medium");
  });

  it("preserves user-selected new models when already at wanted tier or unclassified (P0)", () => {
    const openaiCatalog = [
      { id: "gpt-4.1", provider: "openai" },
      { id: "gpt-5", provider: "openai" },
      { id: "gpt-5-mini", provider: "openai" },
      { id: "gpt-5.4", provider: "openai" },
      { id: "gpt-5.4-pro", provider: "openai" },
      { id: "gpt-5.4-mini", provider: "openai" },
    ];
    // 1. Same-tier model is never overwritten by earlier catalog entry or static preferredForIsolated model.
    expect(
      evalPolicy({
        scope: "isolated_worker",
        difficulty: "complex",
        currentModel: "gpt-5.4-pro",
        catalogModels: openaiCatalog,
        executionKind: "research_or_audit",
      }).modelOverride,
    ).toBeUndefined();
    expect(
      evalPolicy({
        scope: "fresh_turn",
        difficulty: "standard",
        currentModel: "gpt-4.1-custom",
        tierHint: "balanced",
        catalogModels: openaiCatalog,
      }).modelOverride,
    ).toBeUndefined();

    // 2. Unclassified unknown new models (gpt-5.4, grok-5, chatgpt-4o-latest) stay preserved across scopes.
    for (const [model, scope, difficulty] of [
      ["gpt-5.4", "fresh_turn", "trivial"],
      ["gpt-5.4", "isolated_worker", "deep_reasoning"],
      ["chatgpt-4o-latest", "isolated_worker", "deep_reasoning"],
      ["grok-5", "isolated_worker", "deep_reasoning"],
    ] as const) {
      expect(
        evalPolicy({
          scope,
          difficulty,
          currentModel: model,
          catalogModels: [{ id: model, provider: "p1" }, { id: "gpt-5", provider: "p1" }, { id: "gpt-5-mini", provider: "p1" }],
        }).modelOverride,
      ).toBeUndefined();
    }

    // 3. Unknown new model WITH explicit fast/balanced signal still upgrades on deep_reasoning.
    expect(
      evalPolicy({
        scope: "isolated_worker",
        difficulty: "deep_reasoning",
        currentModel: "gpt-5.4-mini",
        catalogModels: openaiCatalog,
      }).modelOverride?.model,
    ).toBe("gpt-5");
    expect(
      evalPolicy({
        scope: "isolated_worker",
        difficulty: "deep_reasoning",
        currentModel: "gpt-5.4",
        catalogModels: openaiCatalog.map((m) => (m.id === "gpt-5.4" ? { ...m, tier: "balanced" as const } : m)),
      }).modelOverride?.model,
    ).toBe("gpt-5");

    // 4. Refuse lateral/worse swap when wanted tier is absent from catalog.
    expect(
      evalPolicy({
        scope: "isolated_worker",
        difficulty: "deep_reasoning",
        currentModel: "gpt-4.1",
        catalogModels: [
          { id: "gpt-4.1-alt", provider: "openai", tier: "balanced" },
          { id: "gpt-4.1", provider: "openai" },
          { id: "gpt-5-mini", provider: "openai" },
        ],
      }).modelOverride,
    ).toBeUndefined();
  });

  it("infers tiers, canonical vendors, and blocks cross-vendor leaks accurately (P2)", () => {
    const tierCases: Array<[string, "fast" | "balanced" | "flagship"]> = [
      ["gpt-4.5", "balanced"],
      ["claude-sonnet-4.5", "balanced"],
      ["gpt-5.4", "balanced"],
      ["chatgpt-4o-latest", "balanced"],
      ["minimax-m1", "balanced"],
      ["processor-v1", "balanced"],
      ["solution-v2", "balanced"],
      ["o3-mini", "fast"],
      ["o4-mini", "fast"],
      ["gpt-5-mini", "fast"],
      ["gemini-3-pro-lite", "fast"],
      ["claude-haiku-4-5", "fast"],
      ["codex-mini-latest", "fast"],
      ["o1", "flagship"],
      ["o3", "flagship"],
      ["o3-pro", "flagship"],
      ["gpt-5.4-pro", "flagship"],
      ["gemini-3-pro", "flagship"],
      ["models/gemini-3-pro", "flagship"],
      ["openai/o3-pro", "flagship"],
      ["claude-opus-4-1", "flagship"],
      ["gpt-5.4-codex-max", "flagship"],
    ];
    for (const [id, expected] of tierCases) {
      expect(inferTierFromName(id), id).toBe(expected);
    }

    const vendorCases: Array<[string, string | null]> = [
      ["o1", "openai"],
      ["o3-mini", "openai"],
      ["o4-mini", "openai"],
      ["chatgpt-4o-latest", "openai"],
      ["codex-mini-latest", "openai"],
      ["openai/gpt-5.4", "openai"],
      ["openai/future-codename", "openai"],
      ["anthropic/claude-opus-4-1", "anthropic"],
      ["us.anthropic.claude-sonnet-4-5", "anthropic"],
      ["models/gemini-3-pro", "google"],
      ["x-ai/grok-4.8", "xai"],
      ["custom-mystery-1", null],
    ];
    for (const [id, expected] of vendorCases) {
      expect(modelVendor(id), id).toBe(expected);
    }

    // Refuse cross-vendor selection when catalog omits provider and current vendor is unknown.
    expect(
      evalPolicy({
        scope: "isolated_worker",
        difficulty: "deep_reasoning",
        currentModel: "custom-mystery-1",
        tierHint: "fast",
        catalogModels: [{ id: "custom-mystery-1" }, { id: "gpt-5" }],
      }).modelOverride,
    ).toBeUndefined();

    // Case-insensitive and namespaced policy profile lookup.
    expect(findPolicyProfile(DEFAULT_HARNESS_POLICY, "openai/GPT-5+priority")?.id).toBe("gpt-5");
  });

  it("supports minimal effort, guardrail defaultVariantEffortMap, and forward-compatible KV schemas (P2)", () => {
    expect(
      evalPolicy({
        scope: "intra_thread",
        difficulty: "standard",
        offeredEffortLevels: ["minimal", "medium", "high"],
      }).effortOverride,
    ).toBe("minimal");

    const variantPolicy: HarnessPolicyBundle = {
      ...DEFAULT_HARNESS_POLICY,
      engineGuardrails: [
        {
          driverKind: "variantForward",
          defaultVariantEffortMap: { low: "thinking-low", high: "thinking-high", max: "missing-variant" },
        },
        {
          driverKind: "variantReverse",
          defaultVariantEffortMap: { "fast-mode": "low", "deep-mode": "high" },
        },
      ],
    };

    expect(
      evalPolicy({
        policy: variantPolicy,
        scope: "intra_thread",
        difficulty: "deep_reasoning",
        driverKind: "variantForward",
        supportsModelVariants: true,
        offeredVariants: ["thinking-low", "thinking-high"],
      }).variantOverride,
    ).toBe("thinking-high");

    expect(
      evalPolicy({
        policy: variantPolicy,
        scope: "intra_thread",
        difficulty: "standard",
        driverKind: "variantReverse",
        supportsModelVariants: true,
        offeredVariants: ["fast-mode", "deep-mode"],
      }).variantOverride,
    ).toBe("fast-mode");

    const parsed = HarnessPolicyBundleSchema.safeParse({
      ...DEFAULT_HARNESS_POLICY,
      futureBundleField: { ignored: true },
      models: [
        {
          id: "future-model",
          provider: "openai",
          tier: "flagship",
          effortLevels: ["minimal", "turbo-future"],
          futureModelFlag: 42,
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("normalizes model IDs and provider aliases across cross-boundary routing and cascade (D6)", () => {
    expect(normalizeProviderName("grok")).toBe("xai");
    expect(normalizeProviderName("X-AI")).toBe("xai");
    expect(normalizeProviderName("gemini")).toBe("google");
    expect(normalizeProviderName("codex")).toBe("codex");
    expect(isSameModelId("openai/GPT-4.1+priority", "gpt-4.1")).toBe(true);
    expect(isSameModelId("x-ai/grok-4", "grok-4")).toBe(true);
    expect(isSameModelId("anthropic/claude-sonnet-4-5", "openai/claude-sonnet-4-5")).toBe(false);

    const grokDefault = DEFAULT_HARNESS_POLICY.models.find((m) => m.id === "grok-4");
    const grokFastDefault = DEFAULT_HARNESS_POLICY.models.find((m) => m.id === "grok-4-fast");
    expect(grokDefault?.provider).toBe("xai");
    expect(grokFastDefault?.provider).toBe("xai");

    const catalog = [
      { id: "grok-4-fast", provider: "grok", tier: "fast" as const, effortLevels: ["low", "high"] },
      { id: "grok-4", provider: "xai", tier: "flagship" as const, effortLevels: ["low", "medium", "high"] },
      { id: "claude-opus-4-5", provider: "anthropic", tier: "flagship" as const, effortLevels: ["high"] },
    ];
    expect(findCatalogModel(catalog, "XAI/grok-4+priority")?.id).toBe("grok-4");

    const escalated = selectCascadeEscalationPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      driverKind: "grokAgent",
      currentModel: "x-ai/Grok-4-Fast",
      catalogModels: catalog,
    });
    expect(escalated?.toModel).toBe("grok-4");
    expect(escalated?.toTier).toBe("flagship");

    const sameTierNormalized = evaluateTurnExecutionPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      phase: "executing_isolated",
      planReadOnly: false,
      scope: "isolated_worker",
      difficulty: "deep_reasoning",
      difficultyP: 0.92,
      driverKind: "grokAgent",
      currentModel: "xai/GROK-4+priority",
      catalogModels: catalog,
    });
    expect(sameTierNormalized.modelOverride).toBeUndefined();

    const blockedCrossProvider = selectCascadeEscalationPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      catalogModels: [
        { id: "gpt-4.1", provider: "codex", tier: "balanced" },
        { id: "claude-opus-4-5", provider: "anthropic", tier: "flagship" },
      ],
    });
    expect(blockedCrossProvider).toBeNull();
  });
});
