import { describe, expect, it } from "vitest";
import {
  AutoRouteDecisionSchema,
  ExecutionTraceSummarySchema,
  HarnessTelemetryEventSchema,
  MAX_ROUTE_QUOTA_WINDOWS,
  RouteQuotaWindowSchema,
  RouteQuotaWindowsSchema,
  TurnExecutionPolicySchema,
  buildExecutionTraceSummary,
  evaluateReadOnlyRetryEligibility,
  filterByExclusivityGroup,
  formatExecutionTraceLabel,
  fuseRouteStats,
  redactSensitivePayload,
  redactSensitiveText,
  sanitizeChannelLabel,
  sanitizeTraceId,
  scoreRouteCandidates,
  shouldShowExecutionTraceTag,
  stripEmails,
  type RouteCandidate,
} from "../../packages/shared/index.ts";

describe("Stage 0 routing schemas and strict compatibility", () => {
  it("accepts legacy and Stage 0 optional fields while enforcing z.strictObject boundaries", () => {
    const legacyAuto = AutoRouteDecisionSchema.safeParse({
      applied: true,
      scope: "fresh_turn",
      difficulty: "standard",
      difficultyP: 0.85,
      targetModel: "model-balanced",
      targetTier: "balanced",
      reason: "fresh_turn:balanced(standard)",
    });
    expect(legacyAuto.success).toBe(true);

    const stage0Auto = AutoRouteDecisionSchema.safeParse({
      applied: true,
      scope: "fresh_turn",
      difficulty: "complex",
      difficultyP: 0.9,
      targetModel: "model-balanced",
      targetTier: "balanced",
      targetEffort: "medium",
      reason: "balanced:complex:score=0.842",
      decisionId: "dec_01",
      targetInstanceId: "inst-a",
      routeKey: "inst-a::model-balanced",
      strategy: "balanced",
    });
    expect(stage0Auto.success).toBe(true);

    const invalidStrategy = AutoRouteDecisionSchema.safeParse({
      applied: false,
      scope: "none",
      difficulty: "trivial",
      difficultyP: 0.9,
      reason: "bad",
      strategy: "ultra",
    });
    expect(invalidStrategy.success).toBe(false);

    const legacyPolicy = TurnExecutionPolicySchema.safeParse({
      planReadOnly: false,
      modelOverride: {
        model: "model-balanced",
        tier: "balanced",
        reason: "fresh_turn:balanced(standard)",
      },
    });
    expect(legacyPolicy.success).toBe(true);

    const stage0Policy = TurnExecutionPolicySchema.safeParse({
      planReadOnly: false,
      modelOverride: {
        model: "model-balanced",
        tier: "balanced",
        reason: "balanced:standard",
        instanceId: "inst-a",
        routeKey: "inst-a::model-balanced",
        decisionId: "dec_01",
      },
    });
    expect(stage0Policy.success).toBe(true);

    expect(
      TurnExecutionPolicySchema.safeParse({
        planReadOnly: false,
        modelOverride: {
          model: "model-balanced",
          tier: "balanced",
          reason: "bad",
          instanceId: "",
        },
      }).success,
    ).toBe(false);

    expect(
      TurnExecutionPolicySchema.safeParse({
        planReadOnly: false,
        modelOverride: {
          model: "model-balanced",
          tier: "balanced",
          reason: "bad",
          routeKey: "r".repeat(257),
        },
      }).success,
    ).toBe(false);

    expect(
      TurnExecutionPolicySchema.safeParse({
        planReadOnly: false,
        unexpectedExtraField: true,
      }).success,
    ).toBe(false);

    expect(
      TurnExecutionPolicySchema.safeParse({
        planReadOnly: false,
        modelOverride: {
          model: "model-balanced",
          tier: "balanced",
          reason: "ok",
          unexpectedOverrideField: "nope",
        },
      }).success,
    ).toBe(false);

    expect(
      AutoRouteDecisionSchema.safeParse({
        applied: false,
        scope: "none",
        difficulty: "trivial",
        difficultyP: 0.9,
        reason: "ok",
        unexpectedDecisionField: 123,
      }).success,
    ).toBe(false);

    const legacyTelemetry = HarnessTelemetryEventSchema.safeParse({
      schemaVersion: 1,
      at: 1796709600000,
      policyVersion: "pacehelm-default-v1",
      driverKind: "driver-a",
      model: "model-balanced",
      phase: "direct",
      action: "passthrough",
      outcome: "completed",
    });
    expect(legacyTelemetry.success).toBe(true);

    const stage0Telemetry = HarnessTelemetryEventSchema.safeParse({
      schemaVersion: 1,
      at: 1796709600000,
      policyVersion: "pacehelm-default-v1",
      driverKind: "driver-a",
      model: "model-balanced",
      phase: "direct",
      action: "passthrough",
      outcome: "completed",
      ttftMs: 420,
      instanceId: "inst-a",
      routeKey: "inst-a::model-balanced",
      decisionId: "dec_01",
    });
    expect(stage0Telemetry.success).toBe(true);

    expect(
      HarnessTelemetryEventSchema.safeParse({
        schemaVersion: 1,
        at: 1796709600000,
        policyVersion: "pacehelm-default-v1",
        driverKind: "driver-a",
        model: "model-balanced",
        phase: "direct",
        action: "passthrough",
        outcome: "completed",
        ttftMs: -5,
      }).success,
    ).toBe(false);
  });
});

describe("fuseRouteStats", () => {
  it("returns priors on cold start and blends partial observations with Bayesian shrinkage", () => {
    const cold = fuseRouteStats({ qualityScore: 0.123456, ttftMs: 900, durationMs: 8_000 });
    expect(cold).toMatchObject({
      qualityScore: 0.1235,
      successRate: 0.9,
      reworkRate: 0.1,
      infraFailureRate: 0,
      ttftMs: 900,
      durationMs: 8_000,
      effectiveSamples: 0,
      observationWeight: 0,
      confidence: 0,
    });

    const atHalf = fuseRouteStats(
      { qualityScore: 0.5, successRate: 0.8, ttftMs: 2_000 },
      { sampleCount: 8, avgQualityScore: 0.9, successCount: 8 },
      { priorWeight: 8 },
    );
    expect(atHalf.observationWeight).toBe(0.5);
    expect(atHalf.confidence).toBe(0.5);
    expect(atHalf.qualityScore).toBe(0.7);
    expect(atHalf.successRate).toBe(0.9);
    // Unobserved fields stay at prior
    expect(atHalf.ttftMs).toBe(2_000);

    const highN = fuseRouteStats(
      { qualityScore: 0.4, ttftMs: 2_000 },
      { sampleCount: 1_000, avgQualityScore: 1, avgTtftMs: 400, infraFailureCount: 100 },
      { priorWeight: 8, maxObservedWeight: 0.95 },
    );
    expect(highN.observationWeight).toBe(0.95);
    expect(highN.qualityScore).toBe(0.97);
    expect(highN.ttftMs).toBe(480);
    expect(highN.infraFailureRate).toBe(0.095);

    // Cold-start infra outages use infraPriorWeight=2 by default so 2/2 failures immediately reach 0.5.
    const coldOutage = fuseRouteStats(
      { qualityScore: 0.8 },
      { sampleCount: 2, infraFailureCount: 2 },
    );
    expect(coldOutage.infraFailureRate).toBe(0.5);

    const customInfraPrior = fuseRouteStats(
      { qualityScore: 0.8 },
      { sampleCount: 2, infraFailureCount: 2 },
      { infraPriorWeight: 6 },
    );
    expect(customInfraPrior.infraFailureRate).toBe(0.25);
  });

  it("applies exponential recency decay and stays finite under NaN/negative inputs", () => {
    const decayed = fuseRouteStats(
      { qualityScore: 0.5 },
      { sampleCount: 16, avgQualityScore: 1, windowAgeMs: 60_000 },
      { priorWeight: 8, decayHalfLifeMs: 30_000 },
    );
    // 16 * 0.5^2 = 4 effective samples -> weight = 4 / (4 + 8) = 1/3
    expect(decayed.effectiveSamples).toBe(4);
    expect(decayed.observationWeight).toBeCloseTo(0.3333, 3);
    expect(decayed.qualityScore).toBeCloseTo(0.6667, 3);

    const resilient = fuseRouteStats(
      { qualityScore: Number.NaN, ttftMs: -10 },
      { sampleCount: Number.NaN, avgTtftMs: -5, avgQualityScore: Number.NaN },
    );
    expect(Number.isFinite(resilient.qualityScore)).toBe(true);
    expect(Number.isFinite(resilient.ttftMs)).toBe(true);
    expect(resilient.effectiveSamples).toBe(0);
  });
});

describe("filterByExclusivityGroup", () => {
  const candidates = [
    { routeKey: "sub-a::m1", instanceId: "sub-a", exclusivityGroup: "vendor-x:sub" },
    { routeKey: "sub-a::m2", instanceId: "sub-a", exclusivityGroup: "vendor-x:sub" },
    { routeKey: "sub-b::m1", instanceId: "sub-b", exclusivityGroup: "vendor-x:sub" },
    { routeKey: "other-sub::m1", instanceId: "other-sub", exclusivityGroup: "vendor-y:sub" },
    { routeKey: "api-x::m1", instanceId: "api-x" },
  ];

  it("blocks sibling instances in the same exclusivity group on failover while allowing cross-group and ungrouped", () => {
    const failover = filterByExclusivityGroup(candidates, {
      source: { instanceId: "sub-a", exclusivityGroup: "vendor-x:sub" },
      excludeSourceInstance: true,
    });
    expect(failover.eligible.map((c) => c.routeKey)).toEqual(["other-sub::m1", "api-x::m1"]);
    expect(failover.excluded).toEqual([
      {
        routeKey: "sub-a::m1",
        instanceId: "sub-a",
        exclusivityGroup: "vendor-x:sub",
        reason: "source_instance_excluded",
      },
      {
        routeKey: "sub-a::m2",
        instanceId: "sub-a",
        exclusivityGroup: "vendor-x:sub",
        reason: "source_instance_excluded",
      },
      {
        routeKey: "sub-b::m1",
        instanceId: "sub-b",
        exclusivityGroup: "vendor-x:sub",
        reason: "same_exclusivity_group_as_source",
      },
    ]);
  });

  it("anchors one instance per exclusivity group during proactive routing and honors pinnedInstanceByGroup", () => {
    const proactiveDefault = filterByExclusivityGroup(candidates);
    expect(proactiveDefault.resolvedGroupInstances).toEqual({
      "vendor-x:sub": "sub-a",
      "vendor-y:sub": "other-sub",
    });
    expect(proactiveDefault.eligible.map((c) => c.routeKey)).toEqual([
      "sub-a::m1",
      "sub-a::m2",
      "other-sub::m1",
      "api-x::m1",
    ]);

    const pinned = filterByExclusivityGroup(candidates, {
      pinnedInstanceByGroup: { "vendor-x:sub": "sub-b" },
    });
    expect(pinned.eligible.map((c) => c.routeKey)).toEqual(["sub-b::m1", "other-sub::m1", "api-x::m1"]);
    expect(pinned.excluded.map((e) => e.reason)).toEqual([
      "not_pinned_instance_in_group",
      "not_pinned_instance_in_group",
    ]);

    const overridden = filterByExclusivityGroup(candidates, {
      source: { instanceId: "sub-a", exclusivityGroup: "vendor-x:sub" },
      excludeSourceInstance: true,
      allowSameGroupSwitch: true,
    });
    expect(overridden.eligible.map((c) => c.routeKey)).toEqual(["sub-b::m1", "other-sub::m1", "api-x::m1"]);

    // P1-1(b): allowSameGroupSwitch only relaxes sourceGroup, never unrelated groups
    const multiGroupCandidates = [
      ...candidates,
      { routeKey: "other-sub-2::m1", instanceId: "other-sub-2", exclusivityGroup: "vendor-y:sub" },
      { routeKey: "third-a::m1", instanceId: "third-a", exclusivityGroup: "vendor-z:sub" },
      { routeKey: "third-b::m1", instanceId: "third-b", exclusivityGroup: "vendor-z:sub" },
    ];
    const scopedRelax = filterByExclusivityGroup(multiGroupCandidates, {
      source: { instanceId: "sub-a", exclusivityGroup: "vendor-x:sub" },
      excludeSourceInstance: true,
      allowSameGroupSwitch: true,
      pinnedInstanceByGroup: { "vendor-y:sub": "other-sub-2" },
    });
    expect(scopedRelax.eligible.map((c) => c.routeKey)).toEqual([
      "sub-b::m1",
      "api-x::m1",
      "other-sub-2::m1",
      "third-a::m1",
    ]);
    expect(scopedRelax.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ routeKey: "other-sub::m1", reason: "not_pinned_instance_in_group" }),
        expect.objectContaining({ routeKey: "third-b::m1", reason: "secondary_instance_in_exclusivity_group" }),
      ]),
    );

    const noSourceOverride = filterByExclusivityGroup(candidates, {
      allowSameGroupSwitch: true,
    });
    expect(noSourceOverride.eligible.map((c) => c.routeKey)).toEqual([
      "sub-a::m1",
      "sub-a::m2",
      "other-sub::m1",
      "api-x::m1",
    ]);

    // P1-1(c): auto-infers sourceGroup from candidates when source.exclusivityGroup is omitted
    const inferredSource = filterByExclusivityGroup(candidates, {
      source: { instanceId: "sub-a" },
      excludeSourceInstance: true,
    });
    expect(inferredSource.eligible.map((c) => c.routeKey)).toEqual(["other-sub::m1", "api-x::m1"]);
    expect(inferredSource.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ routeKey: "sub-b::m1", reason: "same_exclusivity_group_as_source" }),
      ]),
    );
  });
});

describe("scoreRouteCandidates", () => {
  function mkCandidate(overrides: Partial<RouteCandidate> & { routeKey: string; instanceId: string }): RouteCandidate {
    return {
      canonicalModelId: "model-balanced",
      driverKind: "driver-a",
      tier: "balanced",
      billingKind: "subscription",
      quotaHeadroom: 0.9,
      activeConcurrency: 0,
      maxConcurrency: 4,
      contextWindow: 200_000,
      ...overrides,
    };
  }

  it("adapts tier selection across balanced, quality, and speed strategies", () => {
    const fast = {
      candidate: mkCandidate({
        routeKey: "inst-a::fast",
        instanceId: "inst-a",
        canonicalModelId: "model-fast",
        tier: "fast",
        relativeCost: 0.1,
      }),
      prior: { qualityScore: 0.55, ttftMs: 280, durationMs: 2_200, costScore: 0.9 },
    };
    const balanced = {
      candidate: mkCandidate({
        routeKey: "inst-b::balanced",
        instanceId: "inst-b",
        canonicalModelId: "model-balanced",
        tier: "balanced",
        relativeCost: 0.5,
      }),
      prior: { qualityScore: 0.78, ttftMs: 900, durationMs: 7_500, costScore: 0.65 },
    };
    const flagship = {
      candidate: mkCandidate({
        routeKey: "inst-c::flagship",
        instanceId: "inst-c",
        canonicalModelId: "model-flagship",
        tier: "flagship",
        relativeCost: 2.0,
      }),
      prior: { qualityScore: 0.95, ttftMs: 2_800, durationMs: 28_000, costScore: 0.2 },
    };

    const pool = [fast, balanced, flagship];
    expect(scoreRouteCandidates({ candidates: pool, strategy: "balanced", difficulty: "trivial" }).selected?.candidate.tier).toBe("fast");
    expect(scoreRouteCandidates({ candidates: pool, strategy: "balanced", difficulty: "standard" }).selected?.candidate.tier).toBe("balanced");
    expect(scoreRouteCandidates({ candidates: pool, strategy: "balanced", difficulty: "deep_reasoning" }).selected?.candidate.tier).toBe("flagship");
    expect(scoreRouteCandidates({ candidates: pool, strategy: "quality", difficulty: "standard" }).selected?.candidate.tier).toBe("flagship");
    expect(scoreRouteCandidates({ candidates: pool, strategy: "speed", difficulty: "complex" }).selected?.candidate.tier).toBe("fast");
  });

  it("differentiates same-model channels by billing, quota headroom, concurrency, and infra reliability while enforcing exclusivity", () => {
    const healthySub = {
      candidate: mkCandidate({
        routeKey: "sub-a::model-balanced",
        instanceId: "sub-a",
        exclusivityGroup: "vendor-x:sub",
        billingKind: "subscription",
        quotaHeadroom: 0.92,
      }),
      prior: { qualityScore: 0.8, ttftMs: 900, durationMs: 8_000 },
    };
    const payPerUse = {
      candidate: mkCandidate({
        routeKey: "api-1::model-balanced",
        instanceId: "api-1",
        billingKind: "pay_per_use",
        quotaHeadroom: 1,
      }),
      prior: { qualityScore: 0.8, ttftMs: 900, durationMs: 8_000 },
    };

    // Healthy subscription wins over pay-per-use under balanced strategy
    const healthyRes = scoreRouteCandidates({ candidates: [payPerUse, healthySub], strategy: "balanced" });
    expect(healthyRes.selected?.candidate.routeKey).toBe("sub-a::model-balanced");

    // Low-quota subscription yields to pay-per-use
    const lowSub = {
      ...healthySub,
      candidate: { ...healthySub.candidate, quotaHeadroom: 0.05 },
    };
    const lowRes = scoreRouteCandidates({ candidates: [lowSub, payPerUse], strategy: "balanced" });
    expect(lowRes.selected?.candidate.routeKey).toBe("api-1::model-balanced");

    // Exhausted subscription + sibling subscription in same exclusivity group: sibling is still blocked when source/pin is set
    const exhaustedSub = {
      ...healthySub,
      candidate: { ...healthySub.candidate, quotaHeadroom: 0 },
    };
    const siblingSub = {
      candidate: mkCandidate({
        routeKey: "sub-b::model-balanced",
        instanceId: "sub-b",
        exclusivityGroup: "vendor-x:sub",
        billingKind: "subscription",
        quotaHeadroom: 0.98,
      }),
      prior: { qualityScore: 0.8, ttftMs: 900, durationMs: 8_000 },
    };
    const guarded = scoreRouteCandidates({
      candidates: [exhaustedSub, siblingSub, payPerUse],
      strategy: "balanced",
      exclusivity: {
        source: { instanceId: "sub-a", exclusivityGroup: "vendor-x:sub" },
        excludeSourceInstance: true,
      },
    });
    expect(guarded.selected?.candidate.routeKey).toBe("api-1::model-balanced");
    expect(guarded.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ routeKey: "sub-a::model-balanced", reason: "quota_exhausted" }),
        expect.objectContaining({ routeKey: "sub-b::model-balanced", reason: "same_exclusivity_group_as_source" }),
      ]),
    );

    // Concurrency + infra failure penalties differentiate identical channels
    const degraded = {
      candidate: mkCandidate({
        routeKey: "sub-c::model-balanced",
        instanceId: "sub-c",
        activeConcurrency: 4,
        maxConcurrency: 4,
        quotaHeadroom: 0.9,
      }),
      prior: { qualityScore: 0.8 },
      observed: { sampleCount: 10, infraFailureCount: 5 },
    };
    const clean = {
      candidate: mkCandidate({
        routeKey: "sub-d::model-balanced",
        instanceId: "sub-d",
        activeConcurrency: 0,
        maxConcurrency: 4,
        quotaHeadroom: 0.9,
      }),
      prior: { qualityScore: 0.8 },
      observed: { sampleCount: 10, infraFailureCount: 0 },
    };
    expect(scoreRouteCandidates({ candidates: [degraded, clean] }).selected?.candidate.routeKey).toBe(
      "sub-d::model-balanced",
    );
  });

  it("pre-anchors exclusivity groups across full candidates before hard filtering and supports code-point tie-breaking", () => {
    // P1-1(a) quota-exhausted pre-anchoring without explicit exclusivity context
    const subAExhausted = {
      candidate: mkCandidate({
        routeKey: "sub-a::model-balanced",
        instanceId: "sub-a",
        exclusivityGroup: "vendor-x:sub",
        billingKind: "subscription",
        quotaHeadroom: 0,
      }),
    };
    const subBHealthy = {
      candidate: mkCandidate({
        routeKey: "sub-b::model-balanced",
        instanceId: "sub-b",
        exclusivityGroup: "vendor-x:sub",
        billingKind: "subscription",
        quotaHeadroom: 0.95,
      }),
    };
    const apiFallback = {
      candidate: mkCandidate({
        routeKey: "api-1::model-balanced",
        instanceId: "api-1",
        billingKind: "pay_per_use",
        quotaHeadroom: 1,
      }),
    };

    const quotaPreAnchor = scoreRouteCandidates({
      candidates: [subAExhausted, subBHealthy, apiFallback],
      strategy: "balanced",
    });
    expect(quotaPreAnchor.selected?.candidate.routeKey).toBe("api-1::model-balanced");
    expect(quotaPreAnchor.resolvedGroupInstances).toEqual({ "vendor-x:sub": "sub-a" });
    expect(quotaPreAnchor.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ routeKey: "sub-a::model-balanced", reason: "quota_exhausted" }),
        expect.objectContaining({ routeKey: "sub-b::model-balanced", reason: "secondary_instance_in_exclusivity_group" }),
      ]),
    );

    // P1-1(a) context-window pre-anchoring: anchors sub-a and picks sub-a::large rather than rotating to sub-b::large
    const subASmall = {
      candidate: mkCandidate({
        routeKey: "sub-a::small",
        instanceId: "sub-a",
        exclusivityGroup: "vendor-x:sub",
        contextWindow: 100_000,
      }),
    };
    const subBLarge = {
      candidate: mkCandidate({
        routeKey: "sub-b::large",
        instanceId: "sub-b",
        exclusivityGroup: "vendor-x:sub",
        contextWindow: 200_000,
      }),
    };
    const subALarge = {
      candidate: mkCandidate({
        routeKey: "sub-a::large",
        instanceId: "sub-a",
        exclusivityGroup: "vendor-x:sub",
        contextWindow: 200_000,
      }),
    };
    const ctxPreAnchor = scoreRouteCandidates({
      candidates: [subASmall, subBLarge, subALarge],
      contextTokens: 90_000,
    });
    expect(ctxPreAnchor.selected?.candidate.routeKey).toBe("sub-a::large");
    expect(ctxPreAnchor.resolvedGroupInstances).toEqual({ "vendor-x:sub": "sub-a" });
    expect(ctxPreAnchor.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ routeKey: "sub-a::small", reason: "context_window_exceeded" }),
        expect.objectContaining({ routeKey: "sub-b::large", reason: "secondary_instance_in_exclusivity_group" }),
      ]),
    );

    // P1-1(a) unavailable pre-anchoring + P1-1(c) inferred sourceGroup when sub-a is exhausted
    const unavailSubA = {
      candidate: mkCandidate({
        routeKey: "sub-a::off",
        instanceId: "sub-a",
        exclusivityGroup: "vendor-x:sub",
        available: false,
      }),
    };
    const unavailPreAnchor = scoreRouteCandidates({
      candidates: [unavailSubA, subBHealthy, apiFallback],
    });
    expect(unavailPreAnchor.selected?.candidate.routeKey).toBe("api-1::model-balanced");
    expect(unavailPreAnchor.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ routeKey: "sub-a::off", reason: "unavailable" }),
        expect.objectContaining({ routeKey: "sub-b::model-balanced", reason: "secondary_instance_in_exclusivity_group" }),
      ]),
    );

    const inferredSourceScore = scoreRouteCandidates({
      candidates: [subAExhausted, subBHealthy, apiFallback],
      exclusivity: { source: { instanceId: "sub-a" }, excludeSourceInstance: true },
    });
    expect(inferredSourceScore.selected?.candidate.routeKey).toBe("api-1::model-balanced");
    expect(inferredSourceScore.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ routeKey: "sub-b::model-balanced", reason: "same_exclusivity_group_as_source" }),
      ]),
    );

    // P2 deterministic UTF-16 code-point tie-breaking ("Z-route" < "a-route")
    const tieA = { candidate: mkCandidate({ routeKey: "a-route", instanceId: "ia" }) };
    const tieZ = { candidate: mkCandidate({ routeKey: "Z-route", instanceId: "iz" }) };
    const tieRes = scoreRouteCandidates({
      candidates: [tieA, tieZ],
      exclusivity: { enforceSingleInstancePerGroup: false },
    });
    expect(tieRes.ranked.map((r) => r.candidate.routeKey)).toEqual(["Z-route", "a-route"]);
  });

  it("applies hard context window limits, deterministic tie-breaking, and empty-pool fallback", () => {
    const smallCtx = {
      candidate: mkCandidate({ routeKey: "b-small", instanceId: "i1", contextWindow: 32_000 }),
    };
    const largeA = {
      candidate: mkCandidate({ routeKey: "a-large", instanceId: "i2", contextWindow: 200_000 }),
    };
    const largeB = {
      candidate: mkCandidate({ routeKey: "c-large", instanceId: "i3", contextWindow: 200_000 }),
    };
    const res = scoreRouteCandidates({
      candidates: [smallCtx, largeB, largeA],
      contextTokens: 50_000,
    });
    expect(res.excluded).toEqual([{ routeKey: "b-small", instanceId: "i1", reason: "context_window_exceeded" }]);
    expect(res.ranked.map((r) => r.candidate.routeKey)).toEqual(["a-large", "c-large"]);

    const empty = scoreRouteCandidates({
      candidates: [
        { candidate: mkCandidate({ routeKey: "off", instanceId: "i4", available: false }) },
      ],
    });
    expect(empty.selected).toBeNull();
    expect(empty.ranked).toEqual([]);
    expect(empty.excluded).toEqual([{ routeKey: "off", instanceId: "i4", reason: "unavailable" }]);
  });

  it("scores multi-window quotaWindows with time-weighted pacing, imminent-reset awareness, and critical reserve protection", () => {
    const nowMs = 1_800_000_000_000;
    const FIVE_HOURS_MS = 5 * 60 * 60 * 1_000;
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;

    // 1. Zod schema validates bounds, max array length, positive period, and strict keys.
    expect(
      RouteQuotaWindowSchema.safeParse({
        poolId: "acct-a",
        remainingFraction: 0.25,
        periodMs: FIVE_HOURS_MS,
        resetsAtMs: nowMs + 600_000,
        reserveFraction: 0.1,
      }).success,
    ).toBe(true);
    expect(RouteQuotaWindowSchema.safeParse({ remainingFraction: 1.1 }).success).toBe(false);
    expect(RouteQuotaWindowSchema.safeParse({ remainingFraction: -0.01 }).success).toBe(false);
    expect(RouteQuotaWindowSchema.safeParse({ remainingFraction: 0.5, periodMs: 0 }).success).toBe(false);
    expect(RouteQuotaWindowSchema.safeParse({ remainingFraction: 0.5, reserveFraction: 1.5 }).success).toBe(false);
    expect(
      RouteQuotaWindowsSchema.safeParse(
        Array.from({ length: MAX_ROUTE_QUOTA_WINDOWS + 1 }, () => ({ remainingFraction: 0.5 })),
      ).success,
    ).toBe(false);

    // 2. Fast-reset short window (15% left, resets in 12m; weekly 80% left) beats long weekly deficit (20% left, 5d remaining).
    const fastResetRoute = {
      candidate: mkCandidate({
        routeKey: "fast-reset::m1",
        instanceId: "inst-fast",
        quotaHeadroom: undefined,
        quotaWindows: [
          { poolId: "p-fast", remainingFraction: 0.15, periodMs: FIVE_HOURS_MS, resetsAtMs: nowMs + 12 * 60_000 },
          { poolId: "p-fast", remainingFraction: 0.8, periodMs: SEVEN_DAYS_MS, resetsAtMs: nowMs + 5 * 24 * 60 * 60_000 },
        ],
      }),
    };
    const weeklyDeficitRoute = {
      candidate: mkCandidate({
        routeKey: "weekly-deficit::m1",
        instanceId: "inst-deficit",
        quotaHeadroom: undefined,
        quotaWindows: [
          { poolId: "p-def", remainingFraction: 0.9, periodMs: FIVE_HOURS_MS, resetsAtMs: nowMs + 4 * 60 * 60_000 },
          { poolId: "p-def", remainingFraction: 0.2, periodMs: SEVEN_DAYS_MS, resetsAtMs: nowMs + 5 * 24 * 60 * 60_000 },
        ],
      }),
    };
    const pacingRes = scoreRouteCandidates({
      candidates: [weeklyDeficitRoute, fastResetRoute],
      strategy: "balanced",
      difficulty: "standard",
      nowMs,
    });
    expect(pacingRes.selected?.candidate.routeKey).toBe("fast-reset::m1");
    expect(pacingRes.ranked[0]!.score.components.quotaFit).toBeGreaterThan(pacingRes.ranked[1]!.score.components.quotaFit);

    // 3. Exhausted window still in the future is excluded; window whose resetsAtMs <= nowMs is treated as refreshed.
    const exhaustedFuture = {
      candidate: mkCandidate({
        routeKey: "exhausted::m1",
        instanceId: "inst-ex",
        quotaHeadroom: undefined,
        quotaWindows: [{ remainingFraction: 0, periodMs: FIVE_HOURS_MS, resetsAtMs: nowMs + 3_600_000 }],
      }),
    };
    const alreadyReset = {
      candidate: mkCandidate({
        routeKey: "refreshed::m1",
        instanceId: "inst-ref",
        quotaHeadroom: undefined,
        quotaWindows: [{ remainingFraction: 0, periodMs: FIVE_HOURS_MS, resetsAtMs: nowMs - 1_000 }],
      }),
    };
    const resetRes = scoreRouteCandidates({ candidates: [exhaustedFuture, alreadyReset], nowMs });
    expect(resetRes.selected?.candidate.routeKey).toBe("refreshed::m1");
    expect(resetRes.selected?.score.components.quotaFit).toBe(1);
    expect(resetRes.excluded).toEqual([{ routeKey: "exhausted::m1", instanceId: "inst-ex", reason: "quota_exhausted" }]);

    // 4. reserveFraction protects flagship quota on standard tasks when an unreserved alternative exists,
    //    unlocks for deep_reasoning or critical=true, and falls back gracefully when all candidates are in reserve.
    const reservedFlagship = {
      candidate: mkCandidate({
        routeKey: "reserved-flagship::m1",
        instanceId: "inst-flag",
        tier: "flagship",
        quotaHeadroom: undefined,
        quotaWindows: [
          {
            remainingFraction: 0.15,
            periodMs: SEVEN_DAYS_MS,
            resetsAtMs: nowMs + 4 * 24 * 60 * 60_000,
            reserveFraction: 0.2,
          },
        ],
      }),
      prior: { qualityScore: 0.96, costScore: 0.8 },
    };
    const unreservedStandard = {
      candidate: mkCandidate({
        routeKey: "unreserved-bal::m1",
        instanceId: "inst-bal",
        tier: "balanced",
        quotaHeadroom: undefined,
        quotaWindows: [
          {
            remainingFraction: 0.7,
            periodMs: SEVEN_DAYS_MS,
            resetsAtMs: nowMs + 4 * 24 * 60 * 60_000,
            reserveFraction: 0.1,
          },
        ],
      }),
      prior: { qualityScore: 0.78, costScore: 0.8 },
    };
    const nonCritical = scoreRouteCandidates({
      candidates: [reservedFlagship, unreservedStandard],
      strategy: "quality",
      difficulty: "standard",
      nowMs,
    });
    expect(nonCritical.selected?.candidate.routeKey).toBe("unreserved-bal::m1");
    expect(nonCritical.excluded).toEqual([
      { routeKey: "reserved-flagship::m1", instanceId: "inst-flag", reason: "quota_reserved" },
    ]);

    const criticalTurn = scoreRouteCandidates({
      candidates: [reservedFlagship, unreservedStandard],
      strategy: "quality",
      difficulty: "deep_reasoning",
      nowMs,
    });
    expect(criticalTurn.selected?.candidate.routeKey).toBe("reserved-flagship::m1");
    expect(criticalTurn.excluded).toEqual([]);

    const allReservedFallback = scoreRouteCandidates({
      candidates: [reservedFlagship],
      strategy: "balanced",
      difficulty: "standard",
      nowMs,
    });
    expect(allReservedFallback.selected?.candidate.routeKey).toBe("reserved-flagship::m1");
    expect(allReservedFallback.excluded).toEqual([]);

    // 5. All-NaN quotaWindows falls back to quotaHeadroom/billing default instead of returning quotaFit = 1.
    const nanWindowsRoute = {
      candidate: mkCandidate({
        routeKey: "nan-windows::m1",
        instanceId: "inst-nan",
        quotaHeadroom: 0.4,
        quotaWindows: [{ remainingFraction: Number.NaN, periodMs: FIVE_HOURS_MS }],
      }),
    };
    const nanRes = scoreRouteCandidates({ candidates: [nanWindowsRoute], nowMs });
    expect(nanRes.selected?.score.components.quotaFit).toBeCloseTo(0.4, 3);

    // 6. With excludeExhaustedQuota=false, an exhausted unreserved route must NOT cause a reserved non-exhausted route to be excluded.
    const exhaustedOnlyOther = {
      candidate: mkCandidate({
        routeKey: "exhausted-other::m1",
        instanceId: "inst-ex2",
        quotaHeadroom: undefined,
        quotaWindows: [{ remainingFraction: 0, periodMs: FIVE_HOURS_MS, resetsAtMs: nowMs + 3_600_000 }],
      }),
    };
    const reserveVsExhausted = scoreRouteCandidates({
      candidates: [exhaustedOnlyOther, reservedFlagship],
      strategy: "balanced",
      difficulty: "standard",
      excludeExhaustedQuota: false,
      nowMs,
    });
    expect(reserveVsExhausted.excluded).toEqual([]);
    expect(reserveVsExhausted.ranked.some((r) => r.candidate.routeKey === "reserved-flagship::m1")).toBe(true);
  });
});

describe("execution trace sanitization and read-only retry eligibility", () => {
  it("strips emails and secrets from channel labels and formats labels only when duplicated", () => {
    expect(sanitizeChannelLabel("ProviderA (alice@example.com)")).toBe("ProviderA");
    expect(sanitizeChannelLabel("alice@example.com")).toBeUndefined();
    expect(sanitizeChannelLabel("ProviderA · bob@corp.example · Team")).toBe("ProviderA · Team");
    expect(sanitizeChannelLabel("Pool · sk-1234567890abcdef1234")).toBe("Pool · [REDACTED_KEY]");

    // P1-3 regression matrix (multi-@, separators, CJK punctuation, safeMax)
    expect(sanitizeChannelLabel("alice@example.com/bob@example.com")).toBeUndefined();
    expect(sanitizeChannelLabel("ProviderA (alice@example.com|bob@example.com)")).toBe("ProviderA");
    expect(sanitizeChannelLabel("alice@example.com·bob@example.com")).toBeUndefined();
    expect(sanitizeChannelLabel("@alice@example.com")).toBeUndefined();
    expect(sanitizeChannelLabel("通道（alice@example.com、bob@example.com）")).toBe("通道");
    expect(sanitizeChannelLabel("ProviderA（alice@example.com）")).toBe("ProviderA");
    expect(sanitizeChannelLabel("ProviderA/alice@example.com")).toBe("ProviderA");
    expect(sanitizeChannelLabel("ProviderA", 0.5)).toBe("P");
    expect(sanitizeChannelLabel("ProviderA", 0)).toBe("ProviderA");
    expect(sanitizeChannelLabel("ProviderA", -5)).toBe("ProviderA");
    expect(sanitizeChannelLabel("ProviderA", Number.NaN)).toBe("ProviderA");

    const reasonLeakCheck = buildExecutionTraceSummary({
      model: "model-a",
      reason: "failover:alice@example.com/bob@example.com",
    });
    expect(ExecutionTraceSummarySchema.safeParse(reasonLeakCheck).success).toBe(true);
    expect(reasonLeakCheck.reason).toBe("failover");
    expect(reasonLeakCheck.reason).not.toContain("@");

    const summary = buildExecutionTraceSummary({
      model: "model-balanced",
      channelLabel: "ProviderA (alice@example.com)",
      routeKey: "inst-a::model-balanced",
      decisionId: "dec_42",
      selectionSource: "harness",
      strategy: "balanced",
      ttftMs: 310,
      durationMs: 2_450,
      inputTokens: 1_200,
      outputTokens: 320,
      cachedInputTokens: 800,
      reason: "selected via ProviderA · alice@example.com",
      retryCheck: { turnCompleted: true, toolCalls: [] },
    });

    expect(ExecutionTraceSummarySchema.safeParse(summary).success).toBe(true);
    expect(summary.channelLabel).toBe("ProviderA");
    expect(summary.reason).not.toContain("alice@example.com");
    expect(summary.readOnlyRetryable).toBe(true);

    expect(formatExecutionTraceLabel(summary, { hasDuplicateModelChannels: false })).toBe("model-balanced");
    expect(formatExecutionTraceLabel(summary, { hasDuplicateModelChannels: true })).toBe("model-balanced · ProviderA");

    expect(shouldShowExecutionTraceTag({ managedRoutingEnabled: false, selectionSource: "user" })).toBe(false);
    expect(shouldShowExecutionTraceTag({ managedRoutingEnabled: true, selectionSource: "user" })).toBe(true);
    expect(shouldShowExecutionTraceTag({ managedRoutingEnabled: false, failoverOccurred: true })).toBe(true);
  });

  it("enforces fail-closed read-only retry eligibility across tool and side-effect flags", () => {
    expect(evaluateReadOnlyRetryEligibility({ turnCompleted: true, toolCalls: [] })).toEqual({
      eligible: true,
      reasons: [],
      blockingTools: [],
    });

    expect(
      evaluateReadOnlyRetryEligibility({
        turnCompleted: true,
        toolCalls: [
          { name: "read_file", effect: "read_only" },
          { name: "grep_search" },
        ],
        readOnlyToolAllowlist: ["grep_search"],
      }).eligible,
    ).toBe(true);

    const blocked = evaluateReadOnlyRetryEligibility({
      turnCompleted: false,
      hasWorkspaceWrite: true,
      hasWriteCommand: true,
      hasExternalSideEffect: true,
      toolCalls: [
        { name: "edit_file", effect: "write", mutated: true },
        { name: "send_webhook", effect: "external" },
        { name: "mystery_tool" },
      ],
    });
    expect(blocked.eligible).toBe(false);
    expect(blocked.reasons).toEqual([
      "turn_not_completed",
      "workspace_write_detected",
      "write_command_detected",
      "external_side_effect_detected",
      "mutating_tool_call",
      "unknown_tool_side_effect",
    ]);
    expect(blocked.blockingTools).toEqual(["edit_file", "send_webhook", "mystery_tool"]);

    // P1-2 fail-closed: omitted turnCompleted, blank tool names, and buildExecutionTraceSummary override guard
    expect(evaluateReadOnlyRetryEligibility({})).toEqual({
      eligible: false,
      reasons: ["turn_not_completed"],
      blockingTools: [],
    });

    expect(
      evaluateReadOnlyRetryEligibility({
        turnCompleted: true,
        toolCalls: [{ name: "   " }, { name: "  ", effect: "read_only" }],
        readOnlyToolAllowlist: ["unnamed_tool", ""],
      }),
    ).toEqual({
      eligible: false,
      reasons: ["unknown_tool_side_effect"],
      blockingTools: ["unnamed_tool"],
    });

    expect(
      evaluateReadOnlyRetryEligibility({
        turnCompleted: true,
        toolCalls: [
          { name: "   ", effect: "write" },
          { name: "", effect: "external" },
        ],
      }),
    ).toEqual({
      eligible: false,
      reasons: ["mutating_tool_call", "external_side_effect_detected"],
      blockingTools: ["unnamed_tool"],
    });

    expect(
      buildExecutionTraceSummary({
        model: "model-a",
        readOnlyRetryable: true,
        retryCheck: { turnCompleted: true, hasWorkspaceWrite: true },
      }).readOnlyRetryable,
    ).toBe(false);

    expect(
      buildExecutionTraceSummary({
        model: "model-a",
        readOnlyRetryable: false,
        retryCheck: { turnCompleted: true, toolCalls: [] },
      }).readOnlyRetryable,
    ).toBe(false);

    // Stage 1: sanitizeTraceId & stripEmails guard trace metadata against emails, control chars, and secret prefixes
    expect(stripEmails("pool via alice@example.com / ok")).toBe("pool via  / ok");
    expect(redactSensitiveText("note for alice@example.com on @media (max-width: 600px)")).toBe(
      "note for  on @media (max-width: 600px)",
    );
    expect(redactSensitivePayload({ nested: { note: "owner: bob@corp.example" } })).toEqual({
      nested: { note: "owner: " },
    });
    expect(sanitizeTraceId("dec_stage1_01")).toBe("dec_stage1_01");
    expect(sanitizeTraceId("  dec_trimmed  ")).toBe("dec_trimmed");
    expect(sanitizeTraceId("sk-secret123")).toBeUndefined();
    expect(sanitizeTraceId("sk_live_secret123")).toBeUndefined();
    expect(sanitizeTraceId("sk_short")).toBeUndefined();
    expect(sanitizeTraceId("ghp_1234567890abcdef1234")).toBeUndefined();
    expect(sanitizeTraceId("alice@example.com")).toBeUndefined();
    expect(sanitizeTraceId("dec\t1")).toBeUndefined();
    expect(sanitizeTraceId("\tdec_lead")).toBeUndefined();
    expect(sanitizeTraceId("dec\u00001")).toBeUndefined();
    expect(sanitizeTraceId("dec\u001f1")).toBeUndefined();
    expect(sanitizeTraceId("dec\u007f1")).toBeUndefined();
    expect(sanitizeTraceId("cust_secret_01", { forbiddenPrefixes: ["cust_"] })).toBeUndefined();
    expect(sanitizeTraceId("dec_[REDACTED]_1")).toBeUndefined();

    const idSafeSummary = buildExecutionTraceSummary({
      model: "model-a (alice@example.com)",
      routeKey: "cust_route_1",
      decisionId: "sk-1234567890abcdef1234",
      forbiddenIdPrefixes: ["cust_"],
    });
    expect(idSafeSummary.model).toBe("model-a ()");
    expect(idSafeSummary.routeKey).toBeUndefined();
    expect(idSafeSummary.decisionId).toBeUndefined();
  });
});
