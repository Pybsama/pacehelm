import { redactSensitiveText, type ExecutionKind } from "./contracts.ts";
import type { ModelTier, RoutingStrategy, TaskDifficulty } from "./policy-schema.ts";

export const ROUTE_BILLING_KINDS = ["subscription", "pay_per_use", "free", "unknown"] as const;
export type RouteBillingKind = (typeof ROUTE_BILLING_KINDS)[number];

/** Provider-agnostic route candidate metadata consumed by the stateless PaceGate scorer. */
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
  /** Remaining quota fraction in [0, 1] (0 = exhausted, 1 = full). */
  quotaHeadroom?: number;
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

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlnum(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isAsciiLetter(ch) || (code >= 48 && code <= 57);
}

function isEmailLocalChar(ch: string): boolean {
  return isAsciiAlnum(ch) || ch === "." || ch === "_" || ch === "%" || ch === "+" || ch === "-";
}

function isEmailDomainChar(ch: string): boolean {
  return isAsciiAlnum(ch) || ch === "." || ch === "-";
}

function isValidEmailDomain(domain: string): boolean {
  if (!domain.includes(".")) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!label || label.startsWith("-") || label.endsWith("-")) return false;
  }
  const tld = labels[labels.length - 1]!;
  if (tld.length < 2) return false;
  for (let i = 0; i < tld.length; i += 1) {
    if (!isAsciiLetter(tld[i]!)) return false;
  }
  return true;
}

function findEmailRangeAt(text: string, atIndex: number): readonly [number, number] | null {
  let start = atIndex;
  while (start > 0 && isEmailLocalChar(text[start - 1]!)) {
    start -= 1;
  }
  while (start < atIndex && text[start] === ".") {
    start += 1;
  }
  if (start === atIndex) return null;

  let end = atIndex + 1;
  while (end < text.length && isEmailDomainChar(text[end]!)) {
    end += 1;
  }
  while (end > atIndex + 1 && (text[end - 1] === "." || text[end - 1] === "-")) {
    end -= 1;
  }
  if (!isValidEmailDomain(text.slice(atIndex + 1, end))) {
    return null;
  }

  while (start > 0 && text[start - 1] === "@") {
    start -= 1;
  }
  return [start, end];
}

function stripEmailsLinear(text: string): string {
  if (!text.includes("@")) return text;
  const chunks: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "@") {
      const range = findEmailRangeAt(text, i);
      if (range) {
        const rangeStart = Math.max(cursor, range[0]);
        if (rangeStart > cursor) {
          chunks.push(text.slice(cursor, rangeStart));
        }
        cursor = Math.max(cursor, range[1]);
        i = cursor;
        continue;
      }
    }
    i += 1;
  }
  if (cursor < text.length) {
    chunks.push(text.slice(cursor));
  }
  return chunks.join("");
}

function isSeparatorOnly(segment: string): boolean {
  for (let i = 0; i < segment.length; i += 1) {
    if (!SEPARATOR_CHARS.has(segment[i]!)) return false;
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
  const withoutEmails = stripEmailsLinear(raw);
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
  const maxObservedWeight =
    typeof options?.maxObservedWeight === "number" &&
    Number.isFinite(options.maxObservedWeight) &&
    options.maxObservedWeight > 0
      ? Math.min(1, options.maxObservedWeight)
      : 0.95;

  const rawWeight = effectiveSamples / (effectiveSamples + priorWeight);
  const weight = Math.min(maxObservedWeight, rawWeight);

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
    infraFailureRate: obsInfra === undefined ? 0 : round4(weight * obsInfra),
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

function makeHardExclusion(
  candidate: RouteCandidate,
  reason: "unavailable" | "context_window_exceeded" | "quota_exhausted",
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
  if (
    excludeExhaustedQuota &&
    typeof candidate.quotaHeadroom === "number" &&
    Number.isFinite(candidate.quotaHeadroom) &&
    candidate.quotaHeadroom <= 0
  ) {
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

function computeQuotaFit(candidate: RouteCandidate): number {
  if (typeof candidate.quotaHeadroom === "number" && Number.isFinite(candidate.quotaHeadroom)) {
    return clamp01(candidate.quotaHeadroom);
  }
  if (candidate.billingKind === "pay_per_use") return 0.85;
  if (candidate.billingKind === "unknown") return 0.55;
  return 0.75;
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
  stats: FusedRouteStats;
  strategy: RoutingStrategy;
  difficulty: TaskDifficulty;
  executionKind?: ExecutionKind;
}): RouteScoreBreakdown {
  const { candidate, stats, strategy, difficulty, executionKind } = params;

  const qualityFit = clamp01(0.6 * stats.qualityScore + 0.25 * stats.successRate + 0.15 * (1 - stats.reworkRate));
  const tierFit = computeTierFit(candidate.tier, strategy, difficulty, executionKind);
  const speedFit = clamp01(0.6 * (1 / (1 + stats.ttftMs / 2_000)) + 0.4 * (1 / (1 + stats.durationMs / 15_000)));
  const costFit =
    typeof candidate.relativeCost === "number" && Number.isFinite(candidate.relativeCost) && candidate.relativeCost >= 0
      ? clamp01(1 / (1 + candidate.relativeCost))
      : clamp01(stats.costScore);

  const quotaFit = computeQuotaFit(candidate);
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

/**
 * Evaluates and ranks compatible route candidates using a two-level (model + channel)
 * multi-objective scorer after hard availability, context, quota, and exclusivity filtering.
 */
export function scoreRouteCandidates(input: RouteScoringInput): RouteScoringResult {
  const strategy: RoutingStrategy = input.strategy ?? "balanced";
  const difficulty: TaskDifficulty = input.difficulty ?? "standard";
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
  }> = [];

  for (const entry of input.candidates) {
    const hardExclusion = checkHardEligibility(
      entry.candidate,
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

  const scored: ScoredRouteCandidate[] = groupFiltered.eligible.map(({ entry }) => {
    const stats = entry.fusedStats ?? fuseRouteStats(entry.prior, entry.observed, input.fuseOptions);
    const score = computeScoreBreakdown({
      candidate: entry.candidate,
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
