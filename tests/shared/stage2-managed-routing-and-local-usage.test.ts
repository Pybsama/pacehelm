import { describe, expect, it } from "vitest";
import {
  aggregateLocalUsageSummary,
  buildInstanceLocalUsageSnapshot,
  buildManagedRoutingStateView,
  computeRateLimitCooldown,
  isSafeExternalUsageUrl,
  LOCAL_USAGE_FIVE_HOUR_MS,
  LOCAL_USAGE_TWENTY_FOUR_HOUR_MS,
  LocalUsageResponseSchema,
  ManagedRoutingStateViewSchema,
  normalizeRoutingStrategy,
  resolveManagedRoutingPolicy,
} from "../../packages/shared/index.ts";

describe("Stage 2 managed routing policy inheritance & strategy helpers", () => {
  it("enforces global -> bot override -> group default precedence while preserving unconfigured Stage 1 default", () => {
    // 1. Global disabled overrides both group and per-bot enablement
    expect(
      resolveManagedRoutingPolicy({
        globalEnabled: false,
        groupConfig: { managed: true, strategy: "quality" },
        botOverride: true,
        botStrategy: "speed",
      }),
    ).toEqual({
      managed: false,
      strategy: "balanced",
      source: "off",
      overridden: false,
    });

    // 2. Unconfigured group + no bot override preserves Stage 1 default ON when defaultManagedWhenUnconfigured !== false
    expect(
      resolveManagedRoutingPolicy({
        globalEnabled: true,
        groupConfig: undefined,
        botOverride: null,
      }),
    ).toEqual({
      managed: true,
      strategy: "balanced",
      source: "bot",
      overridden: false,
    });

    expect(
      resolveManagedRoutingPolicy({
        globalEnabled: true,
        groupConfig: undefined,
        botOverride: undefined,
        defaultManagedWhenUnconfigured: false,
      }),
    ).toEqual({
      managed: false,
      strategy: "balanced",
      source: "off",
      overridden: false,
    });

    // 3. Group enabled + no bot override inherits group managed state & strategy
    const inheritedOn = resolveManagedRoutingPolicy({
      globalEnabled: true,
      groupConfig: { managed: true, strategy: "quality" },
      botOverride: null,
    });
    expect(inheritedOn).toEqual({
      managed: true,
      strategy: "quality",
      source: "group",
      overridden: false,
    });
    expect(
      ManagedRoutingStateViewSchema.parse(
        buildManagedRoutingStateView(inheritedOn, {
          groupConfig: { managed: true, strategy: "quality" },
          groupSourceLabel: "department",
        }),
      ),
    ).toEqual({
      managed: true,
      strategy: "quality",
      source: "department",
      overridden: false,
      groupManaged: true,
      groupStrategy: "quality",
    });

    // 4. Per-bot explicit OFF always beats group ON and marks overridden=true
    const botOptOut = resolveManagedRoutingPolicy({
      globalEnabled: true,
      groupConfig: { managed: true, strategy: "speed" },
      botOverride: false,
    });
    expect(botOptOut).toEqual({
      managed: false,
      strategy: "balanced",
      source: "off",
      overridden: true,
    });

    // 5. Group OFF + no override stays off; explicit bot ON overrides group OFF
    expect(
      resolveManagedRoutingPolicy({
        globalEnabled: true,
        groupConfig: { managed: false, strategy: "quality" },
        botOverride: null,
      }),
    ).toEqual({
      managed: false,
      strategy: "balanced",
      source: "off",
      overridden: false,
    });

    expect(
      resolveManagedRoutingPolicy({
        globalEnabled: true,
        groupConfig: { managed: false, strategy: "quality" },
        botOverride: true,
        botStrategy: "speed",
      }),
    ).toEqual({
      managed: true,
      strategy: "speed",
      source: "bot",
      overridden: true,
    });

    // 6. Bot explicit ON when group is already ON is not marked overridden unless botStrategy differs from groupStrategy
    expect(
      resolveManagedRoutingPolicy({
        globalEnabled: true,
        groupConfig: { managed: true, strategy: "quality" },
        botOverride: true,
      }),
    ).toEqual({
      managed: true,
      strategy: "quality",
      source: "bot",
      overridden: false,
    });

    // 7. Default unconfigured & inherited group branches honor per-bot botStrategy without spurious overridden
    expect(
      resolveManagedRoutingPolicy({
        globalEnabled: true,
        groupConfig: null,
        botOverride: null,
        botStrategy: "speed",
      }),
    ).toEqual({
      managed: true,
      strategy: "speed",
      source: "bot",
      overridden: false,
    });

    expect(
      resolveManagedRoutingPolicy({
        globalEnabled: true,
        groupConfig: { managed: true, strategy: "balanced" },
        botOverride: null,
        botStrategy: "balanced",
      }),
    ).toEqual({
      managed: true,
      strategy: "balanced",
      source: "group",
      overridden: false,
    });

    expect(
      resolveManagedRoutingPolicy({
        globalEnabled: true,
        groupConfig: { managed: true, strategy: "balanced" },
        botOverride: null,
        botStrategy: "quality",
      }),
    ).toEqual({
      managed: true,
      strategy: "quality",
      source: "bot",
      overridden: true,
    });

    expect(normalizeRoutingStrategy("invalid", "speed")).toBe("speed");
    expect(normalizeRoutingStrategy("quality")).toBe("quality");
  });
});

describe("Stage 2 local usage summary & rate-limit cooldown contracts", () => {
  it("aggregates 5h and 24h turn counts, token sums, rate-limit hits, and nullable unreported tokens", () => {
    const now = 1_800_000_000_000;
    const summary = aggregateLocalUsageSummary(
      [
        { at: now - LOCAL_USAGE_TWENTY_FOUR_HOUR_MS - 1, inputTokens: 999, rateLimited: true }, // expired
        { at: now - LOCAL_USAGE_FIVE_HOUR_MS - 60_000, inputTokens: 300, outputTokens: 100, rateLimited: true }, // 24h only
        { at: now - 10_000, inputTokens: 200, cachedInputTokens: 50 }, // 5h + 24h
        { at: now - 5_000, outputTokens: 80, rateLimited: false }, // 5h + 24h
      ],
      now,
    );

    expect(summary.fiveHour).toEqual({
      turnCount: 2,
      inputTokens: 200,
      outputTokens: 80,
      cachedInputTokens: 50,
      rateLimitHits: 0,
      lastCallAt: now - 5_000,
    });
    expect(summary.twentyFourHour).toEqual({
      turnCount: 3,
      inputTokens: 500,
      outputTokens: 180,
      cachedInputTokens: 50,
      rateLimitHits: 1,
      lastCallAt: now - 5_000,
    });

    const empty = aggregateLocalUsageSummary([], now);
    expect(empty.fiveHour).toEqual({
      turnCount: 0,
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      rateLimitHits: 0,
      lastCallAt: null,
    });
  });

  it("computes explicit header cooldowns, exponential estimated backoff, and clean recovery", () => {
    const now = 1_800_000_000_000;

    // Provider header active
    expect(
      computeRateLimitCooldown(
        {
          rateLimitedUntil: now + 125_000,
          lastRateLimitedAt: now - 5_000,
          consecutiveHits: 2,
          confidence: "provider_header",
        },
        now,
      ),
    ).toEqual({
      active: true,
      status: "cooling_down",
      limitedAt: now - 5_000,
      retryAfterAt: now + 125_000,
      remainingMs: 125_000,
      confidence: "provider_header",
      consecutiveHits: 2,
    });

    // Estimated exponential backoff (hits=2 -> 120s from lastRateLimitedAt)
    expect(
      computeRateLimitCooldown(
        {
          lastRateLimitedAt: now - 30_000,
          consecutiveHits: 2,
          baseEstimatedBackoffMs: 60_000,
        },
        now,
      ),
    ).toEqual({
      active: true,
      status: "cooling_down",
      limitedAt: now - 30_000,
      retryAfterAt: now + 90_000,
      remainingMs: 90_000,
      confidence: "estimated",
      consecutiveHits: 2,
    });

    // Expired backoff clears cooldown
    expect(
      computeRateLimitCooldown(
        {
          lastRateLimitedAt: now - 130_000,
          consecutiveHits: 2,
          baseEstimatedBackoffMs: 60_000,
        },
        now,
      ),
    ).toEqual({
      active: false,
      status: "ok",
      limitedAt: now - 130_000,
      retryAfterAt: null,
      remainingMs: null,
      confidence: "unknown",
      consecutiveHits: 0,
    });

    // Expired explicit rateLimitedUntil does not fall back to estimated backoff
    expect(
      computeRateLimitCooldown(
        {
          rateLimitedUntil: now - 1_000,
          lastRateLimitedAt: now - 5_000,
          consecutiveHits: 3,
          baseEstimatedBackoffMs: 60_000,
          confidence: "provider_header",
        },
        now,
      ),
    ).toEqual({
      active: false,
      status: "ok",
      limitedAt: now - 5_000,
      retryAfterAt: null,
      remainingMs: null,
      confidence: "unknown",
      consecutiveHits: 0,
    });
  });

  it("sanitizes instanceId in snapshots and accepts only safe HTTPS external usage URLs", () => {
    const now = 1_800_000_000_000;
    expect(
      buildInstanceLocalUsageSnapshot({
        instanceId: "user@example.com",
        samples: [],
        now,
      }),
    ).toBeNull();
    expect(
      buildInstanceLocalUsageSnapshot({
        instanceId: "prv_secret_inst",
        samples: [],
        forbiddenIdPrefixes: ["prv_"],
        now,
      }),
    ).toBeNull();

    const snap = buildInstanceLocalUsageSnapshot({
      instanceId: "inst-primary",
      samples: [{ at: now - 1_000, inputTokens: 120, outputTokens: 30 }],
      cooldown: { rateLimitedUntil: now + 45_000 },
      now,
    });
    expect(snap).not.toBeNull();
    expect(LocalUsageResponseSchema.safeParse({ collectedAt: now, instances: [snap!] }).success).toBe(true);

    expect(isSafeExternalUsageUrl("https://provider.example.com/billing")).toBe(true);
    expect(isSafeExternalUsageUrl("http://provider.example.com/billing")).toBe(false);
    expect(isSafeExternalUsageUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUsageUrl("https://user:pass@provider.example.com/")).toBe(false);
    expect(isSafeExternalUsageUrl("https://provider.example.com/\n")).toBe(false);
    expect(isSafeExternalUsageUrl("")).toBe(false);
    expect(isSafeExternalUsageUrl(undefined)).toBe(false);
  });
});
