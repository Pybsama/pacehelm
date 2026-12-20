import { z } from "zod";
import type { ExecutionKind } from "../../packages/shared/contracts.ts";
import { DEFAULT_HARNESS_POLICY } from "../../packages/shared/default-policy.ts";
import {
  evaluateTurnExecutionPolicy,
  extractTaskDifficultyProbs,
  findPolicyProfile,
  type TaskDifficultyProbs,
} from "../../packages/shared/policy-eval.ts";
import type { HarnessPolicyBundle, TaskDifficulty, TurnExecutionPolicy } from "../../packages/shared/policy-schema.ts";
import { HarnessDecideRequestSchema } from "../../packages/shared/wire.ts";
import { loadActivePolicy } from "./policy.ts";
import { consumeDailyRateLimitViaDo, normalizeEpochMs, resolveStateDoNamespace } from "./telemetry.ts";

export const WORKERS_AI_DEFAULT_BASE_URL = "https://api.cloudflare.com/client/v4";
export const WORKERS_AI_DEFAULT_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";
export const MAX_DECIDER_STATE_BYTES = 24_000;
export const MAX_DECIDER_BODY_BYTES = 65_536;
export const DECIDER_UPSTREAM_TIMEOUT_MS = 10_000;

export const ALLOWED_DECIDER_SEAMS = new Set<string>([
  "sessionLifecycle",
  "roomRouting",
  "turnEffort",
  "inboxTriage",
  "keyCheck",
]);

export type PlanTier = "free" | "pro" | "pro_plus";

const PLAN_LIMITS: Record<PlanTier, { perMinute: number; perDay: number }> = {
  free: { perMinute: 20, perDay: 300 },
  pro: { perMinute: 60, perDay: 2_000 },
  pro_plus: { perMinute: 120, perDay: 5_000 },
};

export interface DeciderCallerContext {
  userId: string;
  plan: PlanTier;
}

export const wireQuestionSchema = z.union([
  z.strictObject({
    type: z.literal("choice"),
    instructions: z.string().min(1).max(1_000),
    criteria: z.record(z.string().min(1).max(64), z.string().min(1).max(300)),
  }),
  z.strictObject({
    type: z.literal("score"),
    instructions: z.string().min(1).max(1_000),
    criteria: z.array(z.string().min(1).max(300)).min(2).max(10),
  }),
  z.strictObject({
    type: z.literal("noul"),
    instructions: z.string().min(1).max(1_000),
    criteria: z
      .strictObject({
        true: z.string().min(1).max(300).optional(),
        false: z.string().min(1).max(300).optional(),
      })
      .optional(),
  }),
]);

const systemOneRequestSchema = z
  .object({
    state: z.unknown(),
    model: z.string().optional(),
    questions: z.record(z.string().min(1).max(64), wireQuestionSchema),
  })
  .strict();

interface WindowCounter {
  bucket: number;
  count: number;
}

const minuteCounters = new Map<string, WindowCounter>();
const dayCounters = new Map<string, WindowCounter>();

export function resetDeciderRateLimitsForTests(): void {
  minuteCounters.clear();
  dayCounters.clear();
}

export function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

export function readEnvStr(env: Env, key: string): string {
  const vars = env as unknown as Partial<Record<string, unknown>>;
  const val = vars[key];
  return typeof val === "string" ? val.trim() : "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Unwraps Cloudflare Workers AI REST `{ result, success }` or native binding envelope into flat answers. */
export function unwrapWorkersAiResult(raw: unknown): Record<string, unknown> | null {
  if (!isPlainObject(raw) || raw.success === false) return null;
  const candidate = "result" in raw ? raw.result : raw;
  if (!isPlainObject(candidate) || !isPlainObject(candidate.answers)) return null;
  return candidate;
}

export type DeciderBackend =
  | {
      kind: "binding";
      provider: string;
      model: string;
      bindingModelId: string;
      ai: { run(model: string, inputs: unknown): Promise<unknown> };
    }
  | {
      kind: "http";
      provider: string;
      model: string;
      url: string;
      token: string;
    };

export interface DeciderResolutionOptions {
  defaultWorkersAiModel?: string;
  extraBackends?: (env: Env) => DeciderBackend[];
  defaultPolicy?: HarnessPolicyBundle;
  fallbackProvider?: string;
  fallbackModel?: string;
  legacySeamHeader?: string;
}

function normalizeWorkersAiModelId(raw: string): string {
  return raw.startsWith("@") ? raw : `@cf/cloudflare/${raw}`;
}

export function resolveDeciderBackends(env: Env, options?: DeciderResolutionOptions): DeciderBackend[] {
  const backends: DeciderBackend[] = [];
  const configuredModel =
    readEnvStr(env, "WORKERS_AI_DECIDER_MODEL") || options?.defaultWorkersAiModel || WORKERS_AI_DEFAULT_MODEL;
  const bindingModelId = normalizeWorkersAiModelId(configuredModel);

  const aiBinding = (env as unknown as { AI?: { run(model: string, inputs: unknown): Promise<unknown> } }).AI;
  if (aiBinding && typeof aiBinding.run === "function") {
    backends.push({
      kind: "binding",
      provider: "workersai",
      model: configuredModel,
      bindingModelId,
      ai: aiBinding,
    });
  }

  const workersAiToken = readEnvStr(env, "WORKERS_AI_API_TOKEN");
  const accountId = readEnvStr(env, "CF_ACCOUNT_ID");
  if (workersAiToken && /^[0-9a-f]{32}$/i.test(accountId)) {
    const base = (readEnvStr(env, "WORKERS_AI_BASE_URL") || WORKERS_AI_DEFAULT_BASE_URL).replace(/\/+$/, "");
    backends.push({
      kind: "http",
      provider: "workersai",
      model: configuredModel,
      url: `${base}/accounts/${accountId.toLowerCase()}/ai/run/${bindingModelId}`,
      token: workersAiToken,
    });
  }

  const httpToken = readEnvStr(env, "DECIDER_API_KEY");
  const httpBase = readEnvStr(env, "DECIDER_BASE_URL").replace(/\/+$/, "");
  if (httpToken && httpBase) {
    const httpModel = readEnvStr(env, "DECIDER_MODEL") || "edge-decider";
    const url = /\/(?:decide|systemone)$/i.test(httpBase) ? httpBase : `${httpBase}/v1/decide`;
    backends.push({
      kind: "http",
      provider: "http_decider",
      model: httpModel,
      url,
      token: httpToken,
    });
  }

  if (options?.extraBackends) {
    backends.push(...options.extraBackends(env));
  }

  return backends;
}

function pruneCounters(map: Map<string, WindowCounter>, currentBucket: number): void {
  if (map.size <= 1_000) return;
  for (const [k, v] of map.entries()) {
    if (v.bucket !== currentBucket) map.delete(k);
  }
}

function checkRateLimit(
  userId: string,
  plan: PlanTier,
  nowMs: number,
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const limits = PLAN_LIMITS[plan] ?? PLAN_LIMITS.free;
  const minuteBucket = Math.floor(nowMs / 60_000);
  const dayBucket = Math.floor(nowMs / 86_400_000);

  pruneCounters(minuteCounters, minuteBucket);
  pruneCounters(dayCounters, dayBucket);

  const mEntry = minuteCounters.get(userId);
  const mCount = mEntry && mEntry.bucket === minuteBucket ? mEntry.count : 0;
  if (mCount >= limits.perMinute) {
    const retryAfterSec = Math.max(1, Math.ceil(((minuteBucket + 1) * 60_000 - nowMs) / 1_000));
    return { allowed: false, retryAfterSec };
  }

  const dEntry = dayCounters.get(userId);
  const dCount = dEntry && dEntry.bucket === dayBucket ? dEntry.count : 0;
  if (dCount >= limits.perDay) {
    const retryAfterSec = Math.max(1, Math.ceil(((dayBucket + 1) * 86_400_000 - nowMs) / 1_000));
    return { allowed: false, retryAfterSec };
  }

  minuteCounters.set(userId, { bucket: minuteBucket, count: mCount + 1 });
  dayCounters.set(userId, { bucket: dayBucket, count: dCount + 1 });
  return { allowed: true };
}

function validateQuestionsMap(questions: Record<string, z.infer<typeof wireQuestionSchema>>): boolean {
  const entries = Object.entries(questions);
  if (entries.length < 1 || entries.length > 8) return false;
  return entries.every(([, q]) => {
    if (q.type === "choice") {
      const count = Object.keys(q.criteria).length;
      return count >= 2 && count <= 255;
    }
    return true;
  });
}

export async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const len = Number(declared);
    if (!Number.isFinite(len) || len < 0 || len > maxBytes) return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(combined);
}

async function runDeciderBackend(
  backend: DeciderBackend,
  payload: { state: unknown; questions: Record<string, z.infer<typeof wireQuestionSchema>> },
  upstreamFetch: typeof fetch,
): Promise<{ ok: true; data: Record<string, unknown>; provider: string; model: string } | { ok: false; status: number; error: string }> {
  if (backend.kind === "binding") {
    try {
      const raw = await backend.ai.run(backend.bindingModelId, {
        state: payload.state,
        questions: payload.questions,
      });
      const normalized = unwrapWorkersAiResult(raw);
      if (!normalized) {
        console.warn("[pacehelm-cloud] AI binding returned unexpected shape, falling back if configured");
        return { ok: false, status: 502, error: "malformed" };
      }
      return { ok: true, data: normalized, provider: backend.provider, model: backend.model };
    } catch (err) {
      console.warn(
        "[pacehelm-cloud] AI binding failed",
        err instanceof Error ? `${err.name}: ${err.message}` : typeof err,
      );
      return { ok: false, status: 502, error: "unreachable" };
    }
  }

  let upstreamResponse: Response;
  try {
    upstreamResponse = await upstreamFetch(backend.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${backend.token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        state: payload.state,
        model: backend.model,
        questions: payload.questions,
      }),
      signal: AbortSignal.timeout(DECIDER_UPSTREAM_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch (err) {
    console.warn("[pacehelm-cloud] upstream fetch failed", backend.provider, err instanceof Error ? `${err.name}: ${err.message}` : typeof err);
    return { ok: false, status: 502, error: "unreachable" };
  }

  if (!upstreamResponse.ok) {
    await upstreamResponse.body?.cancel().catch(() => {});
    if (upstreamResponse.status === 429) return { ok: false, status: 429, error: "rate_limited" };
    if (upstreamResponse.status === 503 || upstreamResponse.status === 529) {
      return { ok: false, status: 503, error: "overloaded" };
    }
    return { ok: false, status: 502, error: "http_error" };
  }

  let upstreamData: unknown;
  try {
    upstreamData = await upstreamResponse.json();
  } catch {
    return { ok: false, status: 502, error: "malformed" };
  }

  const normalized =
    backend.provider === "workersai"
      ? unwrapWorkersAiResult(upstreamData)
      : isPlainObject(upstreamData) && isPlainObject(upstreamData.answers)
        ? upstreamData
        : null;
  if (!normalized) return { ok: false, status: 502, error: "malformed" };
  return { ok: true, data: normalized, provider: backend.provider, model: backend.model };
}

async function runDeciderCascade(
  env: Env,
  caller: DeciderCallerContext,
  payload: { state: unknown; questions: Record<string, z.infer<typeof wireQuestionSchema>> },
  upstreamFetch: typeof fetch,
  nowMs: number,
  options?: DeciderResolutionOptions,
) {
  const backends = resolveDeciderBackends(env, options);
  if (backends.length === 0) {
    return { ok: false as const, response: jsonResponse({ error: "decider_not_configured" }, 503) };
  }

  const safeNowMs = normalizeEpochMs(nowMs, Date.now());
  const rate = checkRateLimit(caller.userId, caller.plan, safeNowMs);
  if (!rate.allowed) {
    return {
      ok: false as const,
      response: jsonResponse(
        { error: "decider_rate_limited", retryAfterSec: rate.retryAfterSec },
        429,
        { "retry-after": String(rate.retryAfterSec) },
      ),
    };
  }

  const day = new Date(safeNowMs).toISOString().slice(0, 10);
  const limits = PLAN_LIMITS[caller.plan] ?? PLAN_LIMITS.free;
  const dayRetryAfterSec = Math.max(1, Math.ceil(((Math.floor(safeNowMs / 86_400_000) + 1) * 86_400_000 - safeNowMs) / 1_000));
  const stateDo = resolveStateDoNamespace(env);
  let handledByDo = false;
  if (stateDo) {
    const doLimit = await consumeDailyRateLimitViaDo(stateDo, day, caller.userId, limits.perDay, safeNowMs);
    if (doLimit) {
      handledByDo = true;
      if (!doLimit.allowed) {
        return {
          ok: false as const,
          response: jsonResponse({ error: "decider_rate_limited", retryAfterSec: dayRetryAfterSec }, 429, {
            "retry-after": String(dayRetryAfterSec),
          }),
        };
      }
    }
  }

  if (!handledByDo) {
    const kv = (env as unknown as { HARNESS_POLICY_KV?: KVNamespace }).HARNESS_POLICY_KV;
    if (kv && typeof kv.get === "function" && typeof kv.put === "function") {
      const dayKey = `decider:day:${day}:${caller.userId}`;
      try {
        const stored = await kv.get(dayKey);
        const count = stored ? Number.parseInt(stored, 10) : 0;
        if (Number.isFinite(count) && count >= limits.perDay) {
          return {
            ok: false as const,
            response: jsonResponse({ error: "decider_rate_limited", retryAfterSec: dayRetryAfterSec }, 429, {
              "retry-after": String(dayRetryAfterSec),
            }),
          };
        }
        await kv.put(dayKey, String((Number.isFinite(count) ? count : 0) + 1), {
          expirationTtl: 86_400,
        });
      } catch {
        // Non-fatal
      }
    }
  }

  let lastFailure: { status: number; error: string } = { status: 502, error: "unreachable" };
  for (const backend of backends) {
    const result = await runDeciderBackend(backend, payload, upstreamFetch);
    if (result.ok) {
      return result;
    }
    lastFailure = { status: result.status, error: result.error };
  }

  return { ok: false as const, response: jsonResponse({ error: lastFailure.error }, lastFailure.status) };
}

export async function handleCapabilities(
  env: Env,
  includeHarnessFields: boolean,
  options?: DeciderResolutionOptions,
  nowMs = Date.now(),
): Promise<Response> {
  const primary = resolveDeciderBackends(env, options)[0];
  const kv = (env as unknown as { HARNESS_POLICY_KV?: KVNamespace }).HARNESS_POLICY_KV;
  const policy = await loadActivePolicy(kv, nowMs, options?.defaultPolicy ?? DEFAULT_HARNESS_POLICY);
  const defaultProvider = options?.fallbackProvider ?? "edge";
  const defaultModel = options?.fallbackModel ?? WORKERS_AI_DEFAULT_MODEL;

  if (!includeHarnessFields) {
    return jsonResponse(
      {
        available: Boolean(primary),
        provider: primary?.provider ?? defaultProvider,
        model: primary?.model ?? defaultModel,
        seams: [...ALLOWED_DECIDER_SEAMS],
        limits: {
          maxStateBytes: MAX_DECIDER_STATE_BYTES,
          maxBodyBytes: MAX_DECIDER_BODY_BYTES,
        },
      },
      200,
    );
  }

  return jsonResponse(
    {
      available: Boolean(primary),
      provider: primary?.provider ?? defaultProvider,
      model: primary?.model ?? defaultModel,
      policyVersion: policy.version,
      seams: [...ALLOWED_DECIDER_SEAMS],
      limits: {
        maxStateBytes: MAX_DECIDER_STATE_BYTES,
        maxBodyBytes: MAX_DECIDER_BODY_BYTES,
      },
      features: {
        taskDifficultySignal: true,
        hotPolicyKv: Boolean(kv),
        durableStateDo: Boolean(resolveStateDoNamespace(env)),
        telemetry: true,
        verificationTier: true,
        statefulCascade: true,
      },
    },
    200,
  );
}

/** Optional legacy `/v1/systemone` endpoint for backward compatibility with older host clients. */
export async function handleLegacySystemOne(
  request: Request,
  env: Env,
  caller: DeciderCallerContext,
  upstreamFetch: typeof fetch = fetch,
  nowMs = Date.now(),
  options?: DeciderResolutionOptions,
): Promise<Response> {
  const primarySeam = request.headers.get("x-pacehelm-seam")?.trim() || "";
  const compatSeam = request.headers.get("x-pacegate-seam")?.trim() || "";
  const legacyHeaderName = options?.legacySeamHeader?.trim() || "";
  const legacySeam = legacyHeaderName ? (request.headers.get(legacyHeaderName)?.trim() || "") : "";
  const seam = primarySeam || compatSeam || legacySeam;
  if (!ALLOWED_DECIDER_SEAMS.has(seam)) {
    return jsonResponse({ error: "invalid_seam" }, 400);
  }

  const bodyText = await readBoundedText(request, MAX_DECIDER_BODY_BYTES).catch(() => null);
  if (bodyText === null) return jsonResponse({ error: "request_too_large" }, 413);

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(bodyText);
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }

  const parsed = systemOneRequestSchema.safeParse(rawJson);
  if (!parsed.success || parsed.data.state === undefined || !validateQuestionsMap(parsed.data.questions)) {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  const stateBytes = new TextEncoder().encode(JSON.stringify(parsed.data.state)).byteLength;
  if (stateBytes > MAX_DECIDER_STATE_BYTES) {
    return jsonResponse({ error: "state_too_large" }, 413);
  }

  const res = await runDeciderCascade(
    env,
    caller,
    { state: parsed.data.state, questions: parsed.data.questions },
    upstreamFetch,
    nowMs,
    options,
  );
  if (!res.ok) return res.response;
  return jsonResponse({ ...res.data, model: res.model, provider: res.provider }, 200);
}

function isDifficulty(v: unknown): v is TaskDifficulty {
  return v === "trivial" || v === "standard" || v === "complex" || v === "deep_reasoning";
}

function isExecutionKind(v: unknown): v is ExecutionKind {
  return v === "workspace_build" || v === "research_or_audit" || v === "interactive_or_coordination";
}

function resolveDifficultyFromAnswers(answers: Record<string, unknown>): {
  difficulty: TaskDifficulty;
  difficultyP: number;
  difficultyProbs?: TaskDifficultyProbs;
} {
  const diffRaw = answers.taskDifficulty as { choice?: unknown; probabilities?: Record<string, unknown> } | undefined;
  const isoRaw = answers.needsIsolatedExec as { noul?: unknown } | undefined;
  const clarityRaw = answers.intentClarity as { choice?: unknown } | undefined;
  if (isDifficulty(diffRaw?.choice)) {
    const diffProbRaw = diffRaw.probabilities?.[diffRaw.choice];
    const difficultyP = typeof diffProbRaw === "number" && Number.isFinite(diffProbRaw) ? diffProbRaw : 0.72;
    const difficultyProbs = extractTaskDifficultyProbs(diffRaw.probabilities);
    return {
      difficulty: diffRaw.choice,
      difficultyP,
      ...(difficultyProbs ? { difficultyProbs } : {}),
    };
  }
  let difficulty: TaskDifficulty = "standard";
  if (clarityRaw?.choice === "clear_small") {
    difficulty = "trivial";
  } else if (typeof isoRaw?.noul === "number" && isoRaw.noul >= 0.7) {
    difficulty = "complex";
  }
  return { difficulty, difficultyP: 0.72 };
}

/**
 * Edge decision entry point: runs single-shot batched inference and evaluates the active
 * KV/default policy bundle to recommend a TurnExecutionPolicy.
 */
export async function handleHarnessDecide(
  request: Request,
  env: Env,
  caller: DeciderCallerContext,
  upstreamFetch: typeof fetch = fetch,
  nowMs = Date.now(),
  options?: DeciderResolutionOptions,
): Promise<Response> {
  const bodyText = await readBoundedText(request, MAX_DECIDER_BODY_BYTES).catch(() => null);
  if (bodyText === null) return jsonResponse({ error: "request_too_large" }, 413);

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(bodyText);
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }

  const parsed = HarnessDecideRequestSchema.safeParse(rawJson);
  if (!parsed.success) return jsonResponse({ error: "invalid_request" }, 400);

  const questionsParsed = z.record(z.string().min(1).max(64), wireQuestionSchema).safeParse(parsed.data.questions);
  if (!questionsParsed.success || !validateQuestionsMap(questionsParsed.data)) {
    return jsonResponse({ error: "invalid_questions" }, 400);
  }
  const stateBytes = new TextEncoder().encode(JSON.stringify(parsed.data.state)).byteLength;
  if (stateBytes > MAX_DECIDER_STATE_BYTES) {
    return jsonResponse({ error: "state_too_large" }, 413);
  }

  const kv = (env as unknown as { HARNESS_POLICY_KV?: KVNamespace }).HARNESS_POLICY_KV;
  const fallbackPolicy = options?.defaultPolicy ?? DEFAULT_HARNESS_POLICY;
  const [policy, cascade] = await Promise.all([
    loadActivePolicy(kv, nowMs, fallbackPolicy),
    runDeciderCascade(
      env,
      caller,
      { state: parsed.data.state, questions: questionsParsed.data },
      upstreamFetch,
      nowMs,
      options,
    ),
  ]);
  if (!cascade.ok) return cascade.response;

  const answers = (cascade.data.answers ?? {}) as Record<string, unknown>;
  const isoRaw = answers.needsIsolatedExec as { noul?: unknown } | undefined;
  const clarityRaw = answers.intentClarity as { choice?: unknown } | undefined;
  const kindRaw = answers.executionKind as { choice?: unknown } | undefined;
  const executionKind: ExecutionKind = isExecutionKind(kindRaw?.choice) ? kindRaw.choice : "workspace_build";
  const { difficulty, difficultyP, difficultyProbs } = resolveDifficultyFromAnswers(answers);

  let recommendedPolicy: TurnExecutionPolicy | undefined;
  if (parsed.data.runtime) {
    const rt = parsed.data.runtime;
    const stateObj = isPlainObject(parsed.data.state) ? parsed.data.state : undefined;
    const hasExistingProject =
      typeof stateObj?.hasExistingProject === "boolean" ? stateObj.hasExistingProject : undefined;
    const isActionableIso =
      executionKind !== "interactive_or_coordination" &&
      typeof isoRaw?.noul === "number" &&
      isoRaw.noul >= 0.78 &&
      clarityRaw?.choice === "clear_actionable";
    const scope: "intra_thread" | "isolated_worker" = isActionableIso ? "isolated_worker" : "intra_thread";
    const profile = findPolicyProfile(policy, rt.model);
    const offeredEffortLevels = rt.offeredEffortLevels?.length ? rt.offeredEffortLevels : profile?.effortLevels;
    const offeredVariants = rt.offeredVariants?.length ? rt.offeredVariants : profile?.variants;
    const supportsModelVariants =
      rt.supportsModelVariants !== undefined ? rt.supportsModelVariants : Boolean(offeredVariants?.length);
    recommendedPolicy = evaluateTurnExecutionPolicy({
      policy: policy ?? fallbackPolicy,
      phase: parsed.data.phase,
      planReadOnly: parsed.data.phase === "clarifying" && clarityRaw?.choice !== "clear_small",
      scope,
      difficulty,
      difficultyP,
      ...(difficultyProbs ? { difficultyProbs } : {}),
      driverKind: rt.driverKind,
      currentModel: rt.model,
      ...(rt.tierHint ? { tierHint: rt.tierHint } : {}),
      pinnedEffort: rt.pinnedEffort,
      pinnedModel: rt.pinnedModel,
      autoRouteEnabled: rt.autoRoute,
      contextTokens: rt.contextTokens,
      offeredEffortLevels,
      offeredVariants,
      supportsModelVariants,
      ...(hasExistingProject !== undefined ? { hasExistingProject } : {}),
      ...(executionKind !== "workspace_build" ? { executionKind } : {}),
    });
  }

  return jsonResponse(
    {
      provider: cascade.provider,
      model: cascade.model,
      policyVersion: policy.version,
      answers,
      ...(recommendedPolicy ? { recommendedPolicy, autoRoute: recommendedPolicy.autoRoute } : {}),
    },
    200,
  );
}
