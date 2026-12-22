import { z } from "zod";
import { redactSensitiveText, stripEmails, type ExecutionKind } from "./contracts.ts";
export { stripEmails } from "./contracts.ts";
import type { ModelTier, RoutingStrategy, TaskDifficulty } from "./policy-schema.ts";

export const ROUTE_BILLING_KINDS = ["subscription", "pay_per_use", "free", "unknown"] as const;
export type RouteBillingKind = (typeof ROUTE_BILLING_KINDS)[number];

export const MAX_ROUTE_QUOTA_WINDOWS = 8;
const MAX_QUOTA_WINDOW_PERIOD_MS = 366 * 24 * 60 * 60 * 1_000;

/**
 * Provider-agnostic quota window for online time-weighted pacing and critical reserve protection.
 * Hosts normalize vendor-specific limits (e.g. 5-hour / weekly / monthly windows) into this contract.
 */
export const RouteQuotaWindowSchema = z.strictObject({
  /** Optional shared pool identifier when multiple models consume one account window. */
  poolId: z.string().min(1).max(128).optional(),
  /** Remaining quota fraction in [0, 1] (0 = exhausted, 1 = full). */
  remainingFraction: z.number().min(0).max(1),
  /** Total duration of the quota window in milliseconds (must be positive). */
  periodMs: z.number().positive().max(MAX_QUOTA_WINDOW_PERIOD_MS).optional(),
  /** Next reset epoch timestamp in milliseconds. */
  resetsAtMs: z.number().int().positive().optional(),
  /** Optional reserve fraction in [0, 1] protected for complex / deep_reasoning / critical tasks. */
  reserveFraction: z.number().min(0).max(1).optional(),
});
export type RouteQuotaWindow = z.infer<typeof RouteQuotaWindowSchema>;
export const RouteQuotaWindowsSchema = z.array(RouteQuotaWindowSchema).max(MAX_ROUTE_QUOTA_WINDOWS);

/** Provider-agnostic route candidate metadata consumed by the stateless PaceHelm scorer. */
export interface RouteCandidate {
  routeKey: string;
  instanceId: string;
  canonicalModelId: string;
  modelId?: string;
  driverKind: string;
  provider?: string;
  tier?: ModelTier;
  billingKind: RouteBillingKind;
  exclusivityGroup?: string;
  channelLabel?: string;
  contextWindow?: number;
  supportsVision?: boolean;
  supportsTools?: boolean;
  supportsWorkspaceFiles?: boolean;
  effortLevels?: readonly string[];
  variants?: readonly string[];
  /** Non-negative relative unit cost index (higher = more expensive). */
  relativeCost?: number;
  /** Remaining quota fraction in [0, 1] (0 = exhausted, 1 = full); fallback when `quotaWindows` is omitted. */
  quotaHeadroom?: number;
  /** Normalized multi-window quotas with period and reset timestamps for online pacing. */
  quotaWindows?: readonly RouteQuotaWindow[];
  activeConcurrency?: number;
  maxConcurrency?: number;
  available?: boolean;
}

/** Optional prior performance profile supplied by the host or policy bundle. */
export interface RoutePriorStats {
  qualityScore?: number;
  successRate?: number;
  reworkRate?: number;
  ttftMs?: number;
  durationMs?: number;
  cacheHitRatio?: number;
  costScore?: number;
}

/** Aggregated sliding-window telemetry observations for a specific route or model. */
export interface RouteWindowObservation {
  sampleCount: number;
  successCount?: number;
  successRate?: number;
  reworkCount?: number;
  reworkRate?: number;
  infraFailureCount?: number;
  infraFailureRate?: number;
  avgQualityScore?: number;
  avgTtftMs?: number;
  p95TtftMs?: number;
  avgDurationMs?: number;
  avgCacheHitRatio?: number;
  windowAgeMs?: number;
}

/** Controls Bayesian shrinkage and temporal recency weighting during stat fusion. */
export interface FuseRouteStatsOptions {
  priorWeight?: number;
  infraPriorWeight?: number;
  decayHalfLifeMs?: number;
  maxObservedWeight?: number;
}

/** Posterior fused metrics combining prior assumptions with observed telemetry. */
export interface FusedRouteStats {
  qualityScore: number;
  successRate: number;
  reworkRate: number;
  infraFailureRate: number;
  ttftMs: number;
  durationMs: number;
  cacheHitRatio: number;
  costScore: number;
  effectiveSamples: number;
  observationWeight: number;
  confidence: number;
}

export type ExclusivityExclusionReason =
  | "same_exclusivity_group_as_source"
  | "source_instance_excluded"
  | "not_pinned_instance_in_group"
  | "secondary_instance_in_exclusivity_group";

/** Policy controls preventing sibling-instance rotation inside a shared exclusivity group. */
export interface ExclusivityFilterContext {
  source?: { instanceId: string; exclusivityGroup?: string };
  excludeSourceInstance?: boolean;
  pinnedInstanceByGroup?: Readonly<Record<string, string>>;
  enforceSingleInstancePerGroup?: boolean;
  allowSameGroupSwitch?: boolean;
}

export interface ExclusivityExclusion {
  routeKey: string;
  instanceId: string;
  exclusivityGroup: string;
  reason: ExclusivityExclusionReason;
}

export interface ExclusivityFilterResult<T> {
  eligible: T[];
  excluded: ExclusivityExclusion[];
  resolvedGroupInstances: Record<string, string>;
}

export interface RouteScoringCandidateInput {
  candidate: RouteCandidate;
  prior?: RoutePriorStats;
  observed?: RouteWindowObservation;
  fusedStats?: FusedRouteStats;
}

export interface RouteScoringInput {
  candidates: readonly RouteScoringCandidateInput[];
  strategy?: RoutingStrategy;
  difficulty?: TaskDifficulty;
  executionKind?: ExecutionKind;
  contextTokens?: number;
  maxContextUtilization?: number;
  excludeExhaustedQuota?: boolean;
  /** Epoch milliseconds for time-weighted quota window pacing; defaults to `Date.now()`. */
  nowMs?: number;
  /** Explicit critical-task flag that unlocks quota window `reserveFraction` buffers. */
  critical?: boolean;
  exclusivity?: ExclusivityFilterContext;
  fuseOptions?: FuseRouteStatsOptions;
}

export interface RouteScoreBreakdown {
  modelLayerScore: number;
  channelLayerScore: number;
  totalScore: number;
  components: {
    qualityFit: number;
    tierFit: number;
    speedFit: number;
    costFit: number;
    quotaFit: number;
    concurrencyFit: number;
    reliabilityFit: number;
    cacheFit: number;
    billingFit: number;
  };
}

export interface ScoredRouteCandidate {
  candidate: RouteCandidate;
  stats: FusedRouteStats;
  score: RouteScoreBreakdown;
  rank: number;
  reason: string;
}

export type RouteExclusionReason =
  | "unavailable"
  | "context_window_exceeded"
  | "quota_exhausted"
  | "quota_reserved"
  | ExclusivityExclusionReason;

export interface RouteExclusion {
  routeKey: string;
  instanceId: string;
  reason: RouteExclusionReason;
  exclusivityGroup?: string;
}

export interface RouteScoringResult {
  strategy: RoutingStrategy;
  difficulty: TaskDifficulty;
  selected: ScoredRouteCandidate | null;
  ranked: ScoredRouteCandidate[];
  excluded: RouteExclusion[];
  resolvedGroupInstances: Record<string, string>;
}

const DEFAULT_PRIOR_STATS: Required<RoutePriorStats> = {
  qualityScore: 0.5,
  successRate: 0.9,
  reworkRate: 0.1,
  ttftMs: 1_500,
  durationMs: 12_000,
  cacheHitRatio: 0.5,
  costScore: 0.5,
};

const TIER_RANK: Record<ModelTier, number> = {
  fast: 0,
  balanced: 1,
  flagship: 2,
};

const SEPARATOR_CHARS = new Set([
  " ",
  "\t",
  "\n",
  "\r",
  "·",
  "-",
  "/",
  "|",
  "&",
  "=",
  ":",
  ",",
  ";",
  "、",
  "，",
  "：",
  "；",
]);

const DELIMITER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
  ["<", ">"],
  ["（", "）"],
  ["【", "】"],
];

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function sanitizeUnit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? clamp01(value) : fallback;
}

function sanitizeNonNeg(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function isSeparatorOnly(segment: string): boolean {
  for (const ch of segment) {
    if (!SEPARATOR_CHARS.has(ch)) return false;
  }
  return true;
}

function stripOneEmptyPair(text: string, open: string, close: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === open) {
      const closeIdx = text.indexOf(close, i + 1);
      if (closeIdx > i && isSeparatorOnly(text.slice(i + 1, closeIdx))) {
        i = closeIdx + 1;
        continue;
      }
    }
    out.push(text[i]!);
    i += 1;
  }
  return out.join("");
}

function stripEmptyDelimiters(text: string): string {
  let current = text;
  while (true) {
    let next = current;
    for (const [open, close] of DELIMITER_PAIRS) {
      next = stripOneEmptyPair(next, open, close);
    }
    if (next === current) return current;
    current = next;
  }
}

function trimEdgeSeparators(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && SEPARATOR_CHARS.has(text[start]!)) {
    start += 1;
  }
  while (end > start && SEPARATOR_CHARS.has(text[end - 1]!)) {
    end -= 1;
  }
  return text.slice(start, end);
}

/**
 * Redacts email addresses, secret tokens, and dangling delimiters from a human-readable
 * channel label or routing note using linear-time string scanning.
 */
export function sanitizeChannelLabel(raw: string | undefined, maxLength = 40): string | undefined {
  if (!raw) return undefined;
  const withoutEmails = stripEmails(raw);
  const redacted = redactSensitiveText(stripEmptyDelimiters(withoutEmails));
  let collapsed = redacted.replace(/\s+/g, " ").trim();
  while (collapsed.includes("· ·")) {
    collapsed = collapsed.replaceAll("· ·", "·");
  }
  collapsed = trimEdgeSeparators(collapsed);
  if (!collapsed) return undefined;
  const safeMax = Number.isFinite(maxLength) && maxLength > 0 ? Math.max(1, Math.floor(maxLength)) : 40;
  if (collapsed.length <= safeMax) return collapsed;
  return safeMax > 1 ? `${collapsed.slice(0, safeMax - 1).trimEnd()}…` : collapsed.slice(0, 1);
}

function resolveObservedRate(
  explicitRate: number | undefined,
  count: number | undefined,
  sampleCount: number,
): number | undefined {
  if (typeof explicitRate === "number" && Number.isFinite(explicitRate)) {
    return clamp01(explicitRate);
  }
  if (typeof count === "number" && Number.isFinite(count) && count >= 0 && sampleCount > 0) {
    return clamp01(count / sampleCount);
  }
  return undefined;
}

function blendUnitStat(priorVal: number, obsVal: number | undefined, weight: number): number {
  if (obsVal === undefined || !Number.isFinite(obsVal)) return round4(priorVal);
  return round4((1 - weight) * priorVal + weight * clamp01(obsVal));
}

function blendLatencyStat(priorVal: number, obsVal: number | undefined, weight: number): number {
  if (obsVal === undefined || !Number.isFinite(obsVal) || obsVal < 0) return round2(priorVal);
  return round2((1 - weight) * priorVal + weight * obsVal);
}

function computeEffectiveSamples(
  observed: RouteWindowObservation | undefined,
  decayHalfLifeMs: number | undefined,
): number {
  if (!observed || !Number.isFinite(observed.sampleCount) || observed.sampleCount <= 0) {
    return 0;
  }
  const rawSamples = observed.sampleCount;
  if (
    typeof decayHalfLifeMs === "number" &&
    Number.isFinite(decayHalfLifeMs) &&
    decayHalfLifeMs > 0 &&
    typeof observed.windowAgeMs === "number" &&
    Number.isFinite(observed.windowAgeMs) &&
    observed.windowAgeMs > 0
  ) {
    return rawSamples * Math.pow(0.5, observed.windowAgeMs / decayHalfLifeMs);
  }
  return rawSamples;
}

/**
 * Combines prior model assumptions with sliding-window telemetry observations via
 * Bayesian shrinkage, keeping missing metrics at prior and isolating infra failures.
 */
export function fuseRouteStats(
  prior?: RoutePriorStats,
  observed?: RouteWindowObservation,
  options?: FuseRouteStatsOptions,
): FusedRouteStats {
  const safePrior = {
    qualityScore: sanitizeUnit(prior?.qualityScore, DEFAULT_PRIOR_STATS.qualityScore),
    successRate: sanitizeUnit(prior?.successRate, DEFAULT_PRIOR_STATS.successRate),
    reworkRate: sanitizeUnit(prior?.reworkRate, DEFAULT_PRIOR_STATS.reworkRate),
    ttftMs: sanitizeNonNeg(prior?.ttftMs, DEFAULT_PRIOR_STATS.ttftMs),
    durationMs: sanitizeNonNeg(prior?.durationMs, DEFAULT_PRIOR_STATS.durationMs),
    cacheHitRatio: sanitizeUnit(prior?.cacheHitRatio, DEFAULT_PRIOR_STATS.cacheHitRatio),
    costScore: sanitizeUnit(prior?.costScore, DEFAULT_PRIOR_STATS.costScore),
  };

  const effectiveSamples = computeEffectiveSamples(observed, options?.decayHalfLifeMs);
  if (!observed || effectiveSamples <= 0) {
    return {
      qualityScore: round4(safePrior.qualityScore),
      successRate: round4(safePrior.successRate),
      reworkRate: round4(safePrior.reworkRate),
      infraFailureRate: 0,
      ttftMs: round2(safePrior.ttftMs),
      durationMs: round2(safePrior.durationMs),
      cacheHitRatio: round4(safePrior.cacheHitRatio),
      costScore: round4(safePrior.costScore),
      effectiveSamples: 0,
      observationWeight: 0,
      confidence: 0,
    };
  }

  const priorWeight =
    typeof options?.priorWeight === "number" && Number.isFinite(options.priorWeight) && options.priorWeight > 0
      ? options.priorWeight
      : 8;
  const infraPriorWeight =
    typeof options?.infraPriorWeight === "number" &&
    Number.isFinite(options.infraPriorWeight) &&
    options.infraPriorWeight > 0
      ? options.infraPriorWeight
      : 2;
  const maxObservedWeight =
    typeof options?.maxObservedWeight === "number" &&
    Number.isFinite(options.maxObservedWeight) &&
    options.maxObservedWeight > 0
      ? Math.min(1, options.maxObservedWeight)
      : 0.95;

  const rawWeight = effectiveSamples / (effectiveSamples + priorWeight);
  const weight = Math.min(maxObservedWeight, rawWeight);
  const infraWeight = Math.min(maxObservedWeight, effectiveSamples / (effectiveSamples + infraPriorWeight));

  const obsSuccess = resolveObservedRate(observed.successRate, observed.successCount, observed.sampleCount);
  const obsRework = resolveObservedRate(observed.reworkRate, observed.reworkCount, observed.sampleCount);
  const obsInfra = resolveObservedRate(observed.infraFailureRate, observed.infraFailureCount, observed.sampleCount);
  const obsTtft =
    typeof observed.avgTtftMs === "number" && Number.isFinite(observed.avgTtftMs) && observed.avgTtftMs >= 0
      ? observed.avgTtftMs
      : observed.p95TtftMs;

  return {
    qualityScore: blendUnitStat(safePrior.qualityScore, observed.avgQualityScore, weight),
    successRate: blendUnitStat(safePrior.successRate, obsSuccess, weight),
    reworkRate: blendUnitStat(safePrior.reworkRate, obsRework, weight),
    infraFailureRate: obsInfra === undefined ? 0 : round4(infraWeight * obsInfra),
    ttftMs: blendLatencyStat(safePrior.ttftMs, obsTtft, weight),
    durationMs: blendLatencyStat(safePrior.durationMs, observed.avgDurationMs, weight),
    cacheHitRatio: blendUnitStat(safePrior.cacheHitRatio, observed.avgCacheHitRatio, weight),
    costScore: round4(safePrior.costScore),
    effectiveSamples: round4(effectiveSamples),
    observationWeight: round4(weight),
    confidence: round4(rawWeight),
  };
}

function resolveSourceGroup(
  candidates: readonly { instanceId: string; exclusivityGroup?: string }[],
  context?: ExclusivityFilterContext,
): string {
  const explicitGroup = context?.source?.exclusivityGroup?.trim();
  if (explicitGroup) return explicitGroup;
  const sourceInstanceId = context?.source?.instanceId?.trim();
  if (!sourceInstanceId) return "";
  for (const candidate of candidates) {
    const candidateGroup = candidate.exclusivityGroup?.trim();
    if (candidate.instanceId === sourceInstanceId && candidateGroup) {
      return candidateGroup;
    }
  }
  return "";
}

function resolveAnchorForGroup(
  group: string,
  candidateInstanceId: string,
  context: ExclusivityFilterContext | undefined,
  sourceGroup: string,
): string | undefined {
  const pinned = context?.pinnedInstanceByGroup?.[group]?.trim();
  if (pinned) return pinned;
  const sourceInstanceId = context?.source?.instanceId?.trim();
  if (sourceGroup === group && sourceInstanceId) return sourceInstanceId;
  if (context?.enforceSingleInstancePerGroup !== false) return candidateInstanceId;
  return undefined;
}

function buildInitialGroupAnchors(
  candidates: readonly { instanceId: string; exclusivityGroup?: string }[],
  context: ExclusivityFilterContext | undefined,
  sourceGroup: string,
): Record<string, string> {
  const relaxSourceGroup = context?.allowSameGroupSwitch === true && Boolean(sourceGroup);
  const anchors: Record<string, string> = {};
  for (const candidate of candidates) {
    const group = candidate.exclusivityGroup?.trim() ?? "";
    if (!group || anchors[group]) continue;
    if (relaxSourceGroup && group === sourceGroup) continue;
    const anchor = resolveAnchorForGroup(group, candidate.instanceId, context, sourceGroup);
    if (anchor) {
      anchors[group] = anchor;
    }
  }
  return anchors;
}

function evaluateSingleGroupRule(
  candidateInstanceId: string,
  candidateGroup: string,
  context: ExclusivityFilterContext | undefined,
  sourceGroup: string,
  anchors: Readonly<Record<string, string>>,
): ExclusivityExclusionReason | null {
  const sourceInstanceId = context?.source?.instanceId?.trim() ?? "";
  if (sourceGroup && sourceGroup === candidateGroup && sourceInstanceId && candidateInstanceId !== sourceInstanceId) {
    return "same_exclusivity_group_as_source";
  }
  const pinned = context?.pinnedInstanceByGroup?.[candidateGroup]?.trim();
  if (pinned) {
    return candidateInstanceId !== pinned ? "not_pinned_instance_in_group" : null;
  }
  if (context?.enforceSingleInstancePerGroup !== false) {
    const anchor = anchors[candidateGroup];
    if (anchor && candidateInstanceId !== anchor) {
      return "secondary_instance_in_exclusivity_group";
    }
  }
  return null;
}

function filterExclusivityWithAnchors<
  T extends { routeKey: string; instanceId: string; exclusivityGroup?: string },
>(
  candidates: readonly T[],
  context: ExclusivityFilterContext | undefined,
  sourceGroup: string,
  anchors: Readonly<Record<string, string>>,
): ExclusivityFilterResult<T> {
  const eligible: T[] = [];
  const excluded: ExclusivityExclusion[] = [];
  const sourceInstanceId = context?.source?.instanceId?.trim() ?? "";
  const relaxSourceGroup = context?.allowSameGroupSwitch === true && Boolean(sourceGroup);

  for (const candidate of candidates) {
    const candidateGroup = candidate.exclusivityGroup?.trim() ?? "";
    if (context?.excludeSourceInstance && sourceInstanceId && candidate.instanceId === sourceInstanceId) {
      excluded.push({
        routeKey: candidate.routeKey,
        instanceId: candidate.instanceId,
        exclusivityGroup: candidateGroup || sourceGroup,
        reason: "source_instance_excluded",
      });
      continue;
    }
    if (!candidateGroup || (relaxSourceGroup && candidateGroup === sourceGroup)) {
      eligible.push(candidate);
      continue;
    }
    const reason = evaluateSingleGroupRule(candidate.instanceId, candidateGroup, context, sourceGroup, anchors);
    if (reason) {
      excluded.push({
        routeKey: candidate.routeKey,
        instanceId: candidate.instanceId,
        exclusivityGroup: candidateGroup,
        reason,
      });
    } else {
      eligible.push(candidate);
    }
  }

  return { eligible, excluded, resolvedGroupInstances: { ...anchors } };
}

/**
 * Pure exclusivity-group guard preventing sibling-instance rotation within shared
 * subscription pools while permitting cross-group and ungrouped candidates.
 */
export function filterByExclusivityGroup<
  T extends { routeKey: string; instanceId: string; exclusivityGroup?: string },
>(candidates: readonly T[], context?: ExclusivityFilterContext): ExclusivityFilterResult<T> {
  const sourceGroup = resolveSourceGroup(candidates, context);
  const anchors = buildInitialGroupAnchors(candidates, context, sourceGroup);
  return filterExclusivityWithAnchors(candidates, context, sourceGroup, anchors);
}

interface CandidateQuotaAssessment {
  exhausted: boolean;
  reserved: boolean;
  fit: number;
}

const MIN_PACING_TIME_RATIO = 0.05;
const IMMINENT_RESET_TIME_RATIO = 0.1;
const RESERVE_PENALTY_FACTOR = 0.15;

function evaluateSingleQuotaWindow(
  window: RouteQuotaWindow,
  nowMs: number,
  isCritical: boolean,
): CandidateQuotaAssessment {
  const hasReset = typeof window.resetsAtMs === "number" && Number.isFinite(window.resetsAtMs) && window.resetsAtMs > 0;
  if (hasReset && window.resetsAtMs! <= nowMs) {
    return { exhausted: false, reserved: false, fit: 1 };
  }
  const remaining = clamp01(window.remainingFraction);
  if (remaining <= 0) {
    return { exhausted: true, reserved: false, fit: 0 };
  }

  let timeRemainingRatio: number | undefined;
  const hasPeriod = typeof window.periodMs === "number" && Number.isFinite(window.periodMs) && window.periodMs > 0;
  if (hasReset && hasPeriod) {
    const remainingMs = Math.min(window.periodMs!, Math.max(0, window.resetsAtMs! - nowMs));
    timeRemainingRatio = clamp01(remainingMs / window.periodMs!);
  }

  let fit = remaining;
  if (timeRemainingRatio !== undefined) {
    const pacingHeadroom = Math.min(1, remaining / Math.max(timeRemainingRatio, MIN_PACING_TIME_RATIO));
    fit = clamp01(0.35 * remaining + 0.65 * pacingHeadroom);
  }

  const reserve =
    typeof window.reserveFraction === "number" && Number.isFinite(window.reserveFraction)
      ? clamp01(window.reserveFraction)
      : 0;
  const shouldProtectReserve =
    !isCritical &&
    reserve > 0 &&
    remaining <= reserve &&
    (timeRemainingRatio === undefined || timeRemainingRatio > IMMINENT_RESET_TIME_RATIO);

  if (shouldProtectReserve) {
    return { exhausted: false, reserved: true, fit: clamp01(fit * RESERVE_PENALTY_FACTOR) };
  }
  return { exhausted: false, reserved: false, fit };
}

function evaluateWindowList(
  windows: readonly RouteQuotaWindow[],
  nowMs: number,
  isCritical: boolean,
): CandidateQuotaAssessment | null {
  let validCount = 0;
  let minFit = 1;
  let anyExhausted = false;
  let anyReserved = false;
  for (const window of windows.slice(0, MAX_ROUTE_QUOTA_WINDOWS)) {
    if (typeof window.remainingFraction !== "number" || !Number.isFinite(window.remainingFraction)) continue;
    validCount += 1;
    const result = evaluateSingleQuotaWindow(window, nowMs, isCritical);
    if (result.exhausted) anyExhausted = true;
    if (result.reserved) anyReserved = true;
    if (result.fit < minFit) minFit = result.fit;
  }
  if (validCount === 0) return null;
  return { exhausted: anyExhausted, reserved: anyReserved, fit: anyExhausted ? 0 : minFit };
}

function resolveFallbackQuota(candidate: RouteCandidate): CandidateQuotaAssessment {
  if (typeof candidate.quotaHeadroom === "number" && Number.isFinite(candidate.quotaHeadroom)) {
    return { exhausted: candidate.quotaHeadroom <= 0, reserved: false, fit: clamp01(candidate.quotaHeadroom) };
  }
  if (candidate.billingKind === "pay_per_use") return { exhausted: false, reserved: false, fit: 0.85 };
  if (candidate.billingKind === "unknown") return { exhausted: false, reserved: false, fit: 0.55 };
  return { exhausted: false, reserved: false, fit: 0.75 };
}

function evaluateCandidateQuota(
  candidate: RouteCandidate,
  nowMs: number,
  isCritical: boolean,
): CandidateQuotaAssessment {
  if (candidate.quotaWindows && candidate.quotaWindows.length > 0) {
    const assessed = evaluateWindowList(candidate.quotaWindows, nowMs, isCritical);
    if (assessed) return assessed;
  }
  return resolveFallbackQuota(candidate);
}

function makeHardExclusion(
  candidate: RouteCandidate,
  reason: "unavailable" | "context_window_exceeded" | "quota_exhausted" | "quota_reserved",
): RouteExclusion {
  return {
    routeKey: candidate.routeKey,
    instanceId: candidate.instanceId,
    reason,
    ...(candidate.exclusivityGroup ? { exclusivityGroup: candidate.exclusivityGroup } : {}),
  };
}

function checkHardEligibility(
  candidate: RouteCandidate,
  quotaAssessment: CandidateQuotaAssessment,
  contextTokens: number | undefined,
  maxContextUtilization: number,
  excludeExhaustedQuota: boolean,
): RouteExclusion | null {
  if (candidate.available === false) {
    return makeHardExclusion(candidate, "unavailable");
  }
  if (
    typeof contextTokens === "number" &&
    Number.isFinite(contextTokens) &&
    contextTokens > 0 &&
    typeof candidate.contextWindow === "number" &&
    Number.isFinite(candidate.contextWindow) &&
    candidate.contextWindow > 0 &&
    contextTokens > candidate.contextWindow * maxContextUtilization
  ) {
    return makeHardExclusion(candidate, "context_window_exceeded");
  }
  if (excludeExhaustedQuota && quotaAssessment.exhausted) {
    return makeHardExclusion(candidate, "quota_exhausted");
  }
  return null;
}

function resolveTargetTierRank(difficulty: TaskDifficulty, executionKind?: ExecutionKind): number {
  if (difficulty === "trivial") return 0;
  if (difficulty === "standard") return 1;
  if (difficulty === "complex") return executionKind === "research_or_audit" ? 2 : 1;
  return 2;
}

function computeQualityTierFit(rank: number, target: number): number {
  if (target < 2) {
    if (rank === 2) return 1;
    return rank === 1 ? 0.85 : 0.5;
  }
  return rank >= target ? 1 : Math.max(0.2, 1 - 0.35 * (target - rank));
}

function computeSpeedTierFit(rank: number, target: number, difficulty: TaskDifficulty): number {
  if (rank === target) return 1;
  if (rank < target) return difficulty === "deep_reasoning" ? 0.45 : 0.9;
  return 0.7;
}

function computeBalancedTierFit(rank: number, target: number, difficulty: TaskDifficulty): number {
  if (rank === target) return 1;
  const diff = Math.abs(rank - target);
  if (rank < target) {
    if (diff !== 1) return 0.15;
    return difficulty === "deep_reasoning" ? 0.45 : 0.6;
  }
  return diff === 1 ? 0.75 : 0.4;
}

function computeTierFit(
  tier: ModelTier | undefined,
  strategy: RoutingStrategy,
  difficulty: TaskDifficulty,
  executionKind?: ExecutionKind,
): number {
  const rank = TIER_RANK[tier ?? "balanced"];
  const target = resolveTargetTierRank(difficulty, executionKind);
  if (strategy === "quality") return computeQualityTierFit(rank, target);
  if (strategy === "speed") return computeSpeedTierFit(rank, target, difficulty);
  return computeBalancedTierFit(rank, target, difficulty);
}

function computeConcurrencyFit(candidate: RouteCandidate): number {
  const active =
    typeof candidate.activeConcurrency === "number" &&
    Number.isFinite(candidate.activeConcurrency) &&
    candidate.activeConcurrency >= 0
      ? candidate.activeConcurrency
      : undefined;
  const max =
    typeof candidate.maxConcurrency === "number" &&
    Number.isFinite(candidate.maxConcurrency) &&
    candidate.maxConcurrency > 0
      ? candidate.maxConcurrency
      : undefined;
  if (active !== undefined && max !== undefined) {
    return clamp01(1 - active / max);
  }
  if (active !== undefined) {
    return clamp01(1 / (1 + active / 4));
  }
  return 0.85;
}

function computeBillingFit(billingKind: RouteBillingKind, quotaFit: number, strategy: RoutingStrategy): number {
  switch (billingKind) {
    case "free":
      return 1;
    case "subscription":
      return quotaFit >= 0.15 ? 0.92 : 0.45;
    case "pay_per_use":
      return strategy === "balanced" ? 0.55 : 0.75;
    default:
      return 0.6;
  }
}

function computeScoreBreakdown(params: {
  candidate: RouteCandidate;
  quotaFit: number;
  stats: FusedRouteStats;
  strategy: RoutingStrategy;
  difficulty: TaskDifficulty;
  executionKind?: ExecutionKind;
}): RouteScoreBreakdown {
  const { candidate, quotaFit, stats, strategy, difficulty, executionKind } = params;

  const qualityFit = clamp01(0.6 * stats.qualityScore + 0.25 * stats.successRate + 0.15 * (1 - stats.reworkRate));
  const tierFit = computeTierFit(candidate.tier, strategy, difficulty, executionKind);
  const speedFit = clamp01(0.6 * (1 / (1 + stats.ttftMs / 2_000)) + 0.4 * (1 / (1 + stats.durationMs / 15_000)));
  const costFit =
    typeof candidate.relativeCost === "number" && Number.isFinite(candidate.relativeCost) && candidate.relativeCost >= 0
      ? clamp01(1 / (1 + candidate.relativeCost))
      : clamp01(stats.costScore);

  const concurrencyFit = computeConcurrencyFit(candidate);
  const reliabilityFit = clamp01(1 - stats.infraFailureRate);
  const cacheFit = clamp01(stats.cacheHitRatio);
  const billingFit = computeBillingFit(candidate.billingKind, quotaFit, strategy);

  let modelLayerScore: number;
  let channelLayerScore: number;
  let totalScore: number;

  if (strategy === "quality") {
    modelLayerScore = 0.65 * qualityFit + 0.25 * tierFit + 0.05 * speedFit + 0.05 * costFit;
    channelLayerScore = 0.2 * quotaFit + 0.15 * concurrencyFit + 0.4 * reliabilityFit + 0.15 * cacheFit + 0.1 * billingFit;
    totalScore = 0.78 * modelLayerScore + 0.22 * channelLayerScore;
  } else if (strategy === "speed") {
    modelLayerScore = 0.2 * qualityFit + 0.1 * tierFit + 0.6 * speedFit + 0.1 * costFit;
    channelLayerScore = 0.2 * quotaFit + 0.3 * concurrencyFit + 0.3 * reliabilityFit + 0.1 * cacheFit + 0.1 * billingFit;
    totalScore = 0.7 * modelLayerScore + 0.3 * channelLayerScore;
  } else {
    modelLayerScore = 0.4 * qualityFit + 0.25 * tierFit + 0.15 * speedFit + 0.2 * costFit;
    channelLayerScore = 0.35 * quotaFit + 0.15 * concurrencyFit + 0.25 * reliabilityFit + 0.1 * cacheFit + 0.15 * billingFit;
    totalScore = 0.68 * modelLayerScore + 0.32 * channelLayerScore;
  }

  return {
    modelLayerScore: round4(modelLayerScore),
    channelLayerScore: round4(channelLayerScore),
    totalScore: round4(totalScore),
    components: {
      qualityFit: round4(qualityFit),
      tierFit: round4(tierFit),
      speedFit: round4(speedFit),
      costFit: round4(costFit),
      quotaFit: round4(quotaFit),
      concurrencyFit: round4(concurrencyFit),
      reliabilityFit: round4(reliabilityFit),
      cacheFit: round4(cacheFit),
      billingFit: round4(billingFit),
    },
  };
}

function compareScoredRoutes(a: ScoredRouteCandidate, b: ScoredRouteCandidate): number {
  const totalDiff = b.score.totalScore - a.score.totalScore;
  if (Math.abs(totalDiff) > 1e-9) return totalDiff;
  const modelDiff = b.score.modelLayerScore - a.score.modelLayerScore;
  if (Math.abs(modelDiff) > 1e-9) return modelDiff;
  const quotaDiff = b.score.components.quotaFit - a.score.components.quotaFit;
  if (Math.abs(quotaDiff) > 1e-9) return quotaDiff;
  if (a.candidate.routeKey < b.candidate.routeKey) return -1;
  if (a.candidate.routeKey > b.candidate.routeKey) return 1;
  return 0;
}

function resolveNowMs(raw: number | undefined): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : Date.now();
}

function applyReserveProtection<T extends { entry: RouteScoringCandidateInput; quotaAssessment: CandidateQuotaAssessment }>(
  eligible: readonly T[],
  excluded: RouteExclusion[],
): readonly T[] {
  const unreservedNonExhausted = eligible.filter(
    (item) => !item.quotaAssessment.reserved && !item.quotaAssessment.exhausted,
  );
  if (unreservedNonExhausted.length === 0) {
    return eligible;
  }
  const hasReserved = eligible.some((item) => item.quotaAssessment.reserved);
  if (!hasReserved) {
    return eligible;
  }
  const kept: T[] = [];
  for (const item of eligible) {
    if (item.quotaAssessment.reserved) {
      excluded.push(makeHardExclusion(item.entry.candidate, "quota_reserved"));
    } else {
      kept.push(item);
    }
  }
  return kept;
}

/**
 * Evaluates and ranks compatible route candidates using a two-level (model + channel)
 * multi-objective scorer after hard availability, context, quota, and exclusivity filtering.
 */
export function scoreRouteCandidates(input: RouteScoringInput): RouteScoringResult {
  const strategy: RoutingStrategy = input.strategy ?? "balanced";
  const difficulty: TaskDifficulty = input.difficulty ?? "standard";
  const nowMs = resolveNowMs(input.nowMs);
  const isCritical = input.critical === true || difficulty === "deep_reasoning";
  const maxContextUtilization =
    typeof input.maxContextUtilization === "number" &&
    Number.isFinite(input.maxContextUtilization) &&
    input.maxContextUtilization > 0
      ? Math.min(1, input.maxContextUtilization)
      : 0.85;
  const excludeExhaustedQuota = input.excludeExhaustedQuota ?? true;

  // Anchor exclusivity groups across the full pool before pre-filtering so an exhausted,
  // unavailable, or over-context primary instance never triggers silent sibling rotation.
  const fullMeta = input.candidates.map((entry) => entry.candidate);
  const sourceGroup = resolveSourceGroup(fullMeta, input.exclusivity);
  const groupAnchors = buildInitialGroupAnchors(fullMeta, input.exclusivity, sourceGroup);

  const excluded: RouteExclusion[] = [];
  const surviving: Array<{
    routeKey: string;
    instanceId: string;
    exclusivityGroup?: string;
    entry: RouteScoringCandidateInput;
    quotaAssessment: CandidateQuotaAssessment;
  }> = [];

  for (const entry of input.candidates) {
    const quotaAssessment = evaluateCandidateQuota(entry.candidate, nowMs, isCritical);
    const hardExclusion = checkHardEligibility(
      entry.candidate,
      quotaAssessment,
      input.contextTokens,
      maxContextUtilization,
      excludeExhaustedQuota,
    );
    if (hardExclusion) {
      excluded.push(hardExclusion);
    } else {
      surviving.push({
        routeKey: entry.candidate.routeKey,
        instanceId: entry.candidate.instanceId,
        exclusivityGroup: entry.candidate.exclusivityGroup,
        entry,
        quotaAssessment,
      });
    }
  }

  const groupFiltered = filterExclusivityWithAnchors(surviving, input.exclusivity, sourceGroup, groupAnchors);
  for (const excl of groupFiltered.excluded) {
    excluded.push({
      routeKey: excl.routeKey,
      instanceId: excl.instanceId,
      reason: excl.reason,
      ...(excl.exclusivityGroup ? { exclusivityGroup: excl.exclusivityGroup } : {}),
    });
  }

  const finalEligible = applyReserveProtection(groupFiltered.eligible, excluded);

  const scored: ScoredRouteCandidate[] = finalEligible.map(({ entry, quotaAssessment }) => {
    const stats = entry.fusedStats ?? fuseRouteStats(entry.prior, entry.observed, input.fuseOptions);
    const score = computeScoreBreakdown({
      candidate: entry.candidate,
      quotaFit: quotaAssessment.fit,
      stats,
      strategy,
      difficulty,
      executionKind: input.executionKind,
    });
    return {
      candidate: entry.candidate,
      stats,
      score,
      rank: 0,
      reason: `${strategy}:${difficulty}:score=${score.totalScore.toFixed(3)}`.slice(0, 160),
    };
  });

  const ranked = scored.toSorted(compareScoredRoutes).map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));

  return {
    strategy,
    difficulty,
    selected: ranked[0] ?? null,
    ranked,
    excluded,
    resolvedGroupInstances: groupFiltered.resolvedGroupInstances,
  };
}
