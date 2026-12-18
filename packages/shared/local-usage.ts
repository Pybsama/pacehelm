import { z } from "zod";
import { sanitizeTraceId } from "./execution-trace.ts";

export const LOCAL_USAGE_FIVE_HOUR_MS = 5 * 60 * 60_000;
export const LOCAL_USAGE_TWENTY_FOUR_HOUR_MS = 24 * 60 * 60_000;

export const RATE_LIMIT_COOLDOWN_CONFIDENCES = ["provider_header", "estimated", "unknown"] as const;
export type RateLimitCooldownConfidence = (typeof RATE_LIMIT_COOLDOWN_CONFIDENCES)[number];

export const RATE_LIMIT_COOLDOWN_STATUSES = ["ok", "cooling_down"] as const;
export type RateLimitCooldownStatus = (typeof RATE_LIMIT_COOLDOWN_STATUSES)[number];

const DEFAULT_BASE_BACKOFF_MS = 60_000;
const DEFAULT_MAX_BACKOFF_MS = 30 * 60_000;
const FUTURE_CLOCK_TOLERANCE_MS = 60_000;

/** Local turn and token usage bucket for a fixed lookback window. */
export const LocalUsageBucketSchema = z.strictObject({
  turnCount: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  cachedInputTokens: z.number().int().nonnegative().nullable(),
  rateLimitHits: z.number().int().nonnegative(),
  lastCallAt: z.number().int().nonnegative().nullable(),
});
export type LocalUsageBucket = z.infer<typeof LocalUsageBucketSchema>;

/** Provider-agnostic rate-limit cooldown state derived from headers or observed 429 hits. */
export const RateLimitCooldownStateSchema = z.strictObject({
  active: z.boolean(),
  status: z.enum(RATE_LIMIT_COOLDOWN_STATUSES),
  limitedAt: z.number().int().nonnegative().nullable(),
  retryAfterAt: z.number().int().nonnegative().nullable(),
  remainingMs: z.number().int().nonnegative().nullable(),
  confidence: z.enum(RATE_LIMIT_COOLDOWN_CONFIDENCES),
  consecutiveHits: z.number().int().nonnegative(),
});
export type RateLimitCooldownState = z.infer<typeof RateLimitCooldownStateSchema>;

/** Sanitized local usage and cooldown snapshot for one route instance. */
export const InstanceLocalUsageSnapshotSchema = z.strictObject({
  instanceId: z.string().trim().min(1).max(128),
  collectedAt: z.number().int().nonnegative(),
  windows: z.strictObject({
    fiveHour: LocalUsageBucketSchema,
    twentyFourHour: LocalUsageBucketSchema,
  }),
  cooldown: RateLimitCooldownStateSchema,
});
export type InstanceLocalUsageSnapshot = z.infer<typeof InstanceLocalUsageSnapshotSchema>;

/** Response payload returned by `GET /api/ext/session-lifecycle/local-usage`. */
export const LocalUsageResponseSchema = z.strictObject({
  collectedAt: z.number().int().nonnegative(),
  instances: z.array(InstanceLocalUsageSnapshotSchema),
});
export type LocalUsageResponse = z.infer<typeof LocalUsageResponseSchema>;

export interface LocalUsageSample {
  at: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
  rateLimited?: boolean;
}

export interface ComputeRateLimitCooldownInput {
  rateLimitedUntil?: number | null;
  lastRateLimitedAt?: number | null;
  consecutiveHits?: number;
  confidence?: RateLimitCooldownConfidence;
  baseEstimatedBackoffMs?: number;
  maxEstimatedBackoffMs?: number;
}

function normalizeTimestamp(raw: number | null | undefined): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return Math.round(raw);
}

function normalizeNow(now: number | undefined): number {
  return normalizeTimestamp(now) ?? Date.now();
}

function normalizeWindowDuration(raw: number | undefined, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.round(raw) : fallback;
}

function accumulateNullableInt(current: number | null, value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return current;
  return (current ?? 0) + Math.round(value);
}

/** Returns an empty local-usage bucket with nullable token counters. */
export function emptyLocalUsageBucket(): LocalUsageBucket {
  return {
    turnCount: 0,
    inputTokens: null,
    outputTokens: null,
    cachedInputTokens: null,
    rateLimitHits: 0,
    lastCallAt: null,
  };
}

function aggregateWindowBucket(
  samples: readonly LocalUsageSample[],
  minAt: number,
  maxAt: number,
): LocalUsageBucket {
  const bucket = emptyLocalUsageBucket();
  for (const sample of samples) {
    if (!Number.isFinite(sample.at) || sample.at < minAt || sample.at > maxAt) continue;
    bucket.turnCount += 1;
    if (sample.rateLimited === true) {
      bucket.rateLimitHits += 1;
    }
    const sampleAt = Math.max(0, Math.round(sample.at));
    bucket.lastCallAt = bucket.lastCallAt === null ? sampleAt : Math.max(bucket.lastCallAt, sampleAt);
    bucket.inputTokens = accumulateNullableInt(bucket.inputTokens, sample.inputTokens);
    bucket.outputTokens = accumulateNullableInt(bucket.outputTokens, sample.outputTokens);
    bucket.cachedInputTokens = accumulateNullableInt(bucket.cachedInputTokens, sample.cachedInputTokens);
  }
  return bucket;
}

/** Aggregates observed local turns into 5-hour and 24-hour usage buckets. */
export function aggregateLocalUsageSummary(
  samples: readonly LocalUsageSample[],
  now?: number,
  options?: { fiveHourMs?: number; twentyFourHourMs?: number },
): { fiveHour: LocalUsageBucket; twentyFourHour: LocalUsageBucket } {
  const safeNow = normalizeNow(now);
  const fiveHourMs = normalizeWindowDuration(options?.fiveHourMs, LOCAL_USAGE_FIVE_HOUR_MS);
  const twentyFourHourMs = normalizeWindowDuration(options?.twentyFourHourMs, LOCAL_USAGE_TWENTY_FOUR_HOUR_MS);
  const maxAt = safeNow + FUTURE_CLOCK_TOLERANCE_MS;

  return {
    fiveHour: aggregateWindowBucket(samples, safeNow - fiveHourMs, maxAt),
    twentyFourHour: aggregateWindowBucket(samples, safeNow - twentyFourHourMs, maxAt),
  };
}

/**
 * Computes active cooldown and estimated recovery countdown from explicit reset headers
 * or exponential backoff over consecutive rate-limit hits.
 */
export function computeRateLimitCooldown(
  input: ComputeRateLimitCooldownInput = {},
  now?: number,
): RateLimitCooldownState {
  const safeNow = normalizeNow(now);
  const hits =
    typeof input.consecutiveHits === "number" && Number.isFinite(input.consecutiveHits) && input.consecutiveHits > 0
      ? Math.floor(input.consecutiveHits)
      : 0;
  const limitedAt = normalizeTimestamp(input.lastRateLimitedAt);
  const explicitUntil = normalizeTimestamp(input.rateLimitedUntil);

  if (explicitUntil !== null && explicitUntil > safeNow) {
    return {
      active: true,
      status: "cooling_down",
      limitedAt: limitedAt ?? safeNow,
      retryAfterAt: explicitUntil,
      remainingMs: explicitUntil - safeNow,
      confidence: input.confidence ?? "provider_header",
      consecutiveHits: Math.max(1, hits),
    };
  }

  if (explicitUntil === null && limitedAt !== null && hits > 0) {
    const baseMs = normalizeWindowDuration(input.baseEstimatedBackoffMs, DEFAULT_BASE_BACKOFF_MS);
    const maxMs = Math.max(baseMs, normalizeWindowDuration(input.maxEstimatedBackoffMs, DEFAULT_MAX_BACKOFF_MS));
    const backoffMs = Math.min(maxMs, baseMs * Math.pow(2, Math.min(hits - 1, 10)));
    const estimatedUntil = limitedAt + Math.round(backoffMs);
    if (estimatedUntil > safeNow) {
      return {
        active: true,
        status: "cooling_down",
        limitedAt,
        retryAfterAt: estimatedUntil,
        remainingMs: estimatedUntil - safeNow,
        confidence: input.confidence === "unknown" ? "unknown" : "estimated",
        consecutiveHits: hits,
      };
    }
  }

  return {
    active: false,
    status: "ok",
    limitedAt,
    retryAfterAt: null,
    remainingMs: null,
    confidence: "unknown",
    consecutiveHits: 0,
  };
}

/** Builds a sanitized `InstanceLocalUsageSnapshot` or returns `null` if `instanceId` is unsafe. */
export function buildInstanceLocalUsageSnapshot(input: {
  instanceId: string;
  samples: readonly LocalUsageSample[];
  cooldown?: ComputeRateLimitCooldownInput;
  now?: number;
  forbiddenIdPrefixes?: readonly string[];
}): InstanceLocalUsageSnapshot | null {
  const safeId = sanitizeTraceId(input.instanceId, {
    maxLength: 128,
    forbiddenPrefixes: input.forbiddenIdPrefixes,
  });
  if (!safeId) return null;
  const collectedAt = normalizeNow(input.now);
  return {
    instanceId: safeId,
    collectedAt,
    windows: aggregateLocalUsageSummary(input.samples, collectedAt),
    cooldown: computeRateLimitCooldown(input.cooldown, collectedAt),
  };
}

function hasControlChar(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Accepts only credential-free HTTPS URLs suitable for external provider usage links. */
export function isSafeExternalUsageUrl(raw: string | undefined): raw is string {
  if (typeof raw !== "string" || hasControlChar(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}
