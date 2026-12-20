import {
  FeatureEvalFeedbackInputSchema,
  ROUTING_STRATEGIES,
  redactSensitivePayload,
  redactSensitiveText,
  type FeatureEvalAssignment,
  type FeatureEvalContextMode,
  type FeatureEvalTargetKind,
  type ThreadLifecycleSnapshot,
} from "../shared/contracts.ts";
import {
  ROUTE_SELECTION_SOURCES,
  buildExecutionTraceSummary,
  sanitizeTraceId,
  stripForbiddenPrefixTokens,
  type ExecutionTraceSummary,
} from "../shared/execution-trace.ts";
import type { BriefExchange } from "./readonly-policy.ts";

const ASSIGNMENTS_CACHE_TTL_MS = 5 * 60_000;
const MAX_CONTEXT_BYTES = 64 * 1024;
const MINIMAL_META_SCALAR_FIELDS = [
  "appVersion",
  "releaseVersion",
  "driverKind",
  "model",
  "place",
  "targetKind",
] as const;
const MINIMAL_META_TRACE_FIELDS = ["messageId", "decisionId"] as const;

const FORBIDDEN_EVAL_CONTEXT_KEYS = new Set(["handoffBrief", "fileExcerpts", "diffStatSummary"]);

function stripForbiddenEvalContextKeys(
  value: unknown,
  seen = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (!value || typeof value !== "object" || depth > 20 || seen.has(value)) {
    return value;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenEvalContextKeys(item, seen, depth + 1));
  }
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_EVAL_CONTEXT_KEYS.has(key)) continue;
    next[key] = stripForbiddenEvalContextKeys(entry, seen, depth + 1);
  }
  return next;
}

function normalizeEvalMetaText(value: string | undefined): string {
  return sanitizeTextForEval(value ?? "").trim() || "unknown";
}

function buildLifecycleCascadeMeta(
  isolatedTask: ThreadLifecycleSnapshot["isolatedTask"],
  forbiddenIdPrefixes?: readonly string[],
): Record<string, unknown> {
  if (!isolatedTask || typeof isolatedTask.cascadeHops !== "number" || isolatedTask.cascadeHops <= 0) {
    return {};
  }
  const safeCascadeReason = isolatedTask.cascadeReason
    ? sanitizeTextForEval(stripForbiddenPrefixTokens(isolatedTask.cascadeReason, forbiddenIdPrefixes))
        .trim()
        .slice(0, 160)
    : undefined;
  return {
    cascadeHops: isolatedTask.cascadeHops,
    ...(isolatedTask.cascadedFromTier ? { cascadedFromTier: isolatedTask.cascadedFromTier } : {}),
    ...(safeCascadeReason ? { cascadeReason: safeCascadeReason } : {}),
  };
}

function attachFullRedactedEvalContext(
  base: Record<string, unknown>,
  snapshot: ThreadLifecycleSnapshot,
  recentExchanges: readonly BriefExchange[],
): void {
  base.exchanges = recentExchanges.slice(-6).map((ex) => ({
    role: ex.role,
    text: sanitizeTextForEval(ex.text.slice(0, 600)),
  }));
  const isolatedTask = snapshot.isolatedTask;
  if (!isolatedTask) return;
  base.executionBrief = sanitizeTextForEval(isolatedTask.brief.slice(0, 1_500));
  base.isolatedBlocker = isolatedTask.blockerSummary
    ? sanitizeTextForEval(isolatedTask.blockerSummary)
    : null;
  base.isolatedSummary = isolatedTask.summary
    ? sanitizeTextForEval(isolatedTask.summary)
    : null;
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") {
    end -= 1;
  }
  return url.slice(0, end);
}

function normalizeNullableTokenCount(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function sanitizeTextForEval(text: string): string {
  return redactSensitiveText(text);
}

function sanitizeExecutionSummaryForEval(
  raw: ExecutionTraceSummary | undefined,
  fallbackDecisionId: string | undefined,
  forbiddenIdPrefixes?: readonly string[],
): ExecutionTraceSummary | undefined {
  if (!raw) return undefined;
  const safeRawDecisionId = sanitizeTraceId(raw.decisionId, {
    maxLength: 128,
    forbiddenPrefixes: forbiddenIdPrefixes,
  });
  return buildExecutionTraceSummary({
    ...raw,
    decisionId: safeRawDecisionId ?? fallbackDecisionId,
    forbiddenIdPrefixes,
  });
}

function assignSanitizedIdField(
  record: Record<string, unknown>,
  key: string,
  raw: unknown,
  maxLength: number,
  forbiddenIdPrefixes?: readonly string[],
): void {
  const sanitized = sanitizeTraceId(typeof raw === "string" ? raw : undefined, {
    maxLength,
    forbiddenPrefixes: forbiddenIdPrefixes,
  });
  if (sanitized) {
    record[key] = sanitized;
  } else {
    delete record[key];
  }
}

function assignSanitizedTextField(
  record: Record<string, unknown>,
  key: string,
  raw: unknown,
  maxLength: number,
  allowEmpty = false,
): void {
  if (typeof raw !== "string") return;
  const cleaned = sanitizeTextForEval(raw).trim().slice(0, maxLength);
  if (cleaned || allowEmpty) {
    record[key] = cleaned;
  } else {
    delete record[key];
  }
}

function sanitizeAutoRouteRecord(
  autoRoute: NonNullable<ThreadLifecycleSnapshot["lastDecision"]>["autoRoute"],
  forbiddenIdPrefixes?: readonly string[],
): Record<string, unknown> | undefined {
  if (!autoRoute) return undefined;
  const nextAutoRoute: Record<string, unknown> = { ...autoRoute };
  assignSanitizedIdField(nextAutoRoute, "decisionId", autoRoute.decisionId, 128, forbiddenIdPrefixes);
  assignSanitizedIdField(nextAutoRoute, "routeKey", autoRoute.routeKey, 256, forbiddenIdPrefixes);
  assignSanitizedIdField(nextAutoRoute, "targetInstanceId", autoRoute.targetInstanceId, 128, forbiddenIdPrefixes);
  assignSanitizedTextField(nextAutoRoute, "targetModel", autoRoute.targetModel, 160);
  assignSanitizedTextField(nextAutoRoute, "targetVariant", autoRoute.targetVariant, 64);
  assignSanitizedTextField(nextAutoRoute, "reason", autoRoute.reason, 160, true);
  return nextAutoRoute;
}

function buildFallbackDecisionRecord(
  safeDecisionId: string | undefined,
  safeExecution: ExecutionTraceSummary | undefined,
): Record<string, unknown> | null {
  const record: Record<string, unknown> = {
    ...(safeDecisionId ? { decisionId: safeDecisionId } : {}),
    ...(safeExecution?.routeKey ? { routeKey: safeExecution.routeKey } : {}),
    ...(safeExecution?.selectionSource ? { selectionSource: safeExecution.selectionSource } : {}),
    ...(safeExecution?.strategy ? { strategy: safeExecution.strategy } : {}),
  };
  return Object.keys(record).length > 0 ? record : null;
}

function buildEvalDecisionRecord(
  lastDecision: ThreadLifecycleSnapshot["lastDecision"],
  safeDecisionId: string | undefined,
  safeExecution: ExecutionTraceSummary | undefined,
  forbiddenIdPrefixes?: readonly string[],
): Record<string, unknown> | null {
  if (!lastDecision) {
    return buildFallbackDecisionRecord(safeDecisionId, safeExecution);
  }
  const cloned: Record<string, unknown> = { ...lastDecision };
  assignSanitizedTextField(cloned, "model", lastDecision.model, 160);
  if (typeof lastDecision.provider === "string") {
    cloned.provider = sanitizeTextForEval(lastDecision.provider).trim().slice(0, 64) || "unknown";
  }
  const nextAutoRoute = sanitizeAutoRouteRecord(lastDecision.autoRoute, forbiddenIdPrefixes);
  if (nextAutoRoute) {
    cloned.autoRoute = nextAutoRoute;
  }
  if (safeDecisionId) {
    cloned.decisionId = safeDecisionId;
  } else {
    delete cloned.decisionId;
  }
  if (safeExecution?.routeKey && cloned.routeKey === undefined) {
    cloned.routeKey = safeExecution.routeKey;
  }
  return cloned;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pickOptionalString(rec: Record<string, unknown>, key: string): string | undefined {
  const value = rec[key];
  return typeof value === "string" ? value : undefined;
}

function pickOptionalNumber(rec: Record<string, unknown>, key: string): number | undefined {
  const value = rec[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function pickEnumValue<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  if (typeof value !== "string") return undefined;
  return (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

function pickCompactExecution(raw: unknown): ExecutionTraceSummary | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const model = pickOptionalString(raw, "model");
  if (!model?.trim()) return undefined;
  return buildExecutionTraceSummary({
    model,
    channelLabel: pickOptionalString(raw, "channelLabel"),
    routeKey: pickOptionalString(raw, "routeKey"),
    decisionId: pickOptionalString(raw, "decisionId"),
    selectionSource: pickEnumValue(raw.selectionSource, ROUTE_SELECTION_SOURCES),
    strategy: pickEnumValue(raw.strategy, ROUTING_STRATEGIES),
    ttftMs: pickOptionalNumber(raw, "ttftMs"),
    durationMs: pickOptionalNumber(raw, "durationMs"),
    inputTokens: pickOptionalNumber(raw, "inputTokens"),
    outputTokens: pickOptionalNumber(raw, "outputTokens"),
    cachedInputTokens: pickOptionalNumber(raw, "cachedInputTokens"),
    reason: pickOptionalString(raw, "reason"),
    readOnlyRetryable: typeof raw.readOnlyRetryable === "boolean" ? raw.readOnlyRetryable : undefined,
  });
}

function buildMinimalEvalMeta(rawMeta: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(rawMeta)) return null;
  const minimal: Record<string, unknown> = {};
  for (const field of MINIMAL_META_SCALAR_FIELDS) {
    assignSanitizedTextField(minimal, field, rawMeta[field], 160);
  }
  for (const field of MINIMAL_META_TRACE_FIELDS) {
    assignSanitizedIdField(minimal, field, rawMeta[field], 128);
  }
  const compactExecution = pickCompactExecution(rawMeta.execution);
  if (compactExecution) {
    minimal.execution = compactExecution;
  }
  return Object.keys(minimal).length > 0 ? minimal : null;
}

function fitEvalBodyWithinBudget(
  body: Record<string, unknown>,
  redactedContext: Record<string, unknown>,
): string {
  const fullJson = JSON.stringify(body);
  if (Buffer.byteLength(fullJson, "utf8") <= MAX_CONTEXT_BYTES) {
    return fullJson;
  }
  const fallbackContexts: Array<Record<string, unknown>> = [
    { truncated: true, meta: redactedContext.meta ?? null, decision: redactedContext.decision ?? null },
    { truncated: true, meta: redactedContext.meta ?? null },
    { truncated: true, meta: buildMinimalEvalMeta(redactedContext.meta) },
  ];
  for (const nextContext of fallbackContexts) {
    const candidateJson = JSON.stringify({ ...body, capturedContext: nextContext });
    if (Buffer.byteLength(candidateJson, "utf8") <= MAX_CONTEXT_BYTES) {
      return candidateJson;
    }
  }
  return JSON.stringify({ ...body, capturedContext: { truncated: true } });
}

export interface EvalClientDeps {
  controlPlaneUrl: () => string | null;
  userToken: () => string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class FeatureEvalClient {
  private cache: { key: string; assignments: FeatureEvalAssignment[]; fetchedAt: number } | null = null;
  private readonly inFlightAssignments = new Map<string, Promise<FeatureEvalAssignment[]>>();
  private cacheGeneration = 0;
  private readonly deps: EvalClientDeps;

  constructor(deps: EvalClientDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private fetchFn(): typeof fetch {
    return this.deps.fetchImpl ?? globalThis.fetch;
  }

  clearCache(): void {
    this.cache = null;
    this.cacheGeneration += 1;
    this.inFlightAssignments.clear();
  }

  private async fetchAssignments(
    base: string,
    token: string,
    key: string,
    generation: number,
  ): Promise<FeatureEvalAssignment[]> {
    try {
      const res = await this.fetchFn()(`${base}/v1/features/eval-assignments`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) {
        return this.cache?.key === key ? this.cache.assignments : [];
      }
      const data = (await res.json()) as { assignments?: unknown };
      const list = Array.isArray(data.assignments) ? (data.assignments as FeatureEvalAssignment[]) : [];
      if (this.cacheGeneration === generation) {
        this.cache = { key, assignments: list, fetchedAt: this.now() };
      }
      return list;
    } catch {
      return this.cache?.key === key ? this.cache.assignments : [];
    }
  }

  async getAssignments(forceRefresh = false): Promise<FeatureEvalAssignment[]> {
    const rawBase = this.deps.controlPlaneUrl();
    const base = rawBase ? stripTrailingSlashes(rawBase) : "";
    const token = this.deps.userToken()?.trim();
    if (!base || !token) return [];
    const key = `${base}::${token.slice(-12)}`;
    const now = this.now();
    if (!forceRefresh && this.cache?.key === key && now - this.cache.fetchedAt < ASSIGNMENTS_CACHE_TTL_MS) {
      return this.cache.assignments;
    }
    if (forceRefresh) {
      this.cacheGeneration += 1;
    } else {
      const existing = this.inFlightAssignments.get(key);
      if (existing) return existing;
    }
    const generation = this.cacheGeneration;
    const flight = this.fetchAssignments(base, token, key, generation).finally(() => {
      if (this.inFlightAssignments.get(key) === flight) {
        this.inFlightAssignments.delete(key);
      }
    });
    this.inFlightAssignments.set(key, flight);
    return flight;
  }

  async submitFeedback(rawPayload: unknown): Promise<{ ok: true; id: string; createdAt: number } | { ok: false; status: number; error: string }> {
    const rawBase = this.deps.controlPlaneUrl();
    const base = rawBase ? stripTrailingSlashes(rawBase) : "";
    const token = this.deps.userToken()?.trim();
    if (!base || !token) {
      return { ok: false, status: 401, error: "Sign in to your feedback backend to submit feature evaluation feedback." };
    }
    const parsed = FeatureEvalFeedbackInputSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return { ok: false, status: 400, error: "Invalid feedback payload." };
    }

    const { contextMode, capturedContext, ...rest } = parsed.data;
    const redactedContext = stripForbiddenEvalContextKeys(
      redactSensitivePayload(capturedContext),
    ) as Record<string, unknown>;
    if (contextMode === "metadata_only") {
      delete redactedContext.exchanges;
      delete redactedContext.recentExchanges;
      delete redactedContext.messages;
      delete redactedContext.currentMessage;
      delete redactedContext.executionBrief;
    }
    const payloadJson = fitEvalBodyWithinBudget(
      {
        ...rest,
        userComment: sanitizeTextForEval(rest.userComment),
        quickTags: rest.quickTags.map((t) => sanitizeTextForEval(t)),
        contextMode,
        capturedContext: redactedContext,
      },
      redactedContext,
    );

    try {
      const res = await this.fetchFn()(`${base}/v1/features/eval-feedback`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: payloadJson,
        signal: AbortSignal.timeout(6_000),
      });
      const jsonBody = (await res.json().catch(() => null)) as { id?: string; createdAt?: number; error?: string } | null;
      if (!res.ok) {
        return { ok: false, status: res.status, error: jsonBody?.error ?? `HTTP ${res.status}` };
      }
      return { ok: true, id: jsonBody?.id ?? "saved", createdAt: jsonBody?.createdAt ?? this.now() };
    } catch {
      return { ok: false, status: 502, error: "Unable to reach the feature evaluation feedback API." };
    }
  }
}

export function collectSessionLifecycleContext(input: {
  appVersion: string | undefined;
  releaseVersion: string;
  driverKind: string;
  model: string;
  place: string;
  targetKind: FeatureEvalTargetKind;
  contextMode: FeatureEvalContextMode;
  snapshot: ThreadLifecycleSnapshot;
  contextTokens?: number;
  windowTokens?: number;
  cacheStats?: { input?: number; cachedInput?: number; output?: number };
  recentExchanges: readonly BriefExchange[];
  messageId?: string;
  decisionId?: string;
  execution?: ExecutionTraceSummary;
  forbiddenIdPrefixes?: readonly string[];
}): Record<string, unknown> {
  const safeMessageId = sanitizeTraceId(input.messageId, {
    maxLength: 128,
    forbiddenPrefixes: input.forbiddenIdPrefixes,
  });
  const sanitizedInputDecisionId = sanitizeTraceId(input.decisionId, {
    maxLength: 128,
    forbiddenPrefixes: input.forbiddenIdPrefixes,
  });
  const safeExecution = sanitizeExecutionSummaryForEval(
    input.execution,
    sanitizedInputDecisionId,
    input.forbiddenIdPrefixes,
  );
  const safeDecisionId = sanitizedInputDecisionId ?? safeExecution?.decisionId;
  const decisionRecord = buildEvalDecisionRecord(
    input.snapshot.lastDecision,
    safeDecisionId,
    safeExecution,
    input.forbiddenIdPrefixes,
  );

  const isolatedTask = input.snapshot.isolatedTask;
  const cascadeMeta = buildLifecycleCascadeMeta(isolatedTask, input.forbiddenIdPrefixes);

  const base: Record<string, unknown> = {
    meta: {
      appVersion: normalizeEvalMetaText(input.appVersion),
      releaseVersion: normalizeEvalMetaText(input.releaseVersion),
      driverKind: normalizeEvalMetaText(input.driverKind),
      model: normalizeEvalMetaText(input.model),
      place: normalizeEvalMetaText(input.place),
      targetKind: input.targetKind,
      ...(safeMessageId ? { messageId: safeMessageId } : {}),
      ...(safeDecisionId ? { decisionId: safeDecisionId } : {}),
      ...(safeExecution ? { execution: safeExecution } : {}),
    },
    lifecycle: {
      phase: input.snapshot.phase,
      clarifyingRounds: input.snapshot.clarifyingRounds,
      turnsSinceFreshOrCompact: input.snapshot.turnsSinceFreshOrCompact,
      isolatedStatus: isolatedTask?.status ?? null,
      autoFreshUndone: input.snapshot.autoFresh?.undone ?? null,
      ...cascadeMeta,
    },
    decision: decisionRecord,
    contextStats: {
      contextTokens: normalizeNullableTokenCount(input.contextTokens),
      windowTokens: normalizeNullableTokenCount(input.windowTokens),
      cacheReadInputTokens: normalizeNullableTokenCount(input.cacheStats?.cachedInput),
      inputTokens: normalizeNullableTokenCount(input.cacheStats?.input),
      outputTokens: normalizeNullableTokenCount(input.cacheStats?.output),
    },
  };

  if (input.contextMode === "full_redacted") {
    attachFullRedactedEvalContext(base, input.snapshot, input.recentExchanges);
  }

  return redactSensitivePayload(base);
}
