import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_HARNESS_POLICY } from "../../packages/shared/default-policy.ts";
import {
  createPaceHelmCloudWorker,
  PaceGateStateDO as IndexPaceGateStateDO,
  PaceHelmStateDO,
} from "../src/index.ts";
import {
  PaceGateStateDO as TelemetryPaceGateStateDO,
  PaceHelmStateDO as TelemetryPaceHelmStateDO,
  RATE_LIMIT_RETENTION_MS,
  TELEMETRY_RETENTION_MS,
} from "../src/telemetry.ts";
import {
  LEGACY_PACEGATE_HMAC_SIG_HEADER,
  LEGACY_PACEGATE_HMAC_TS_HEADER,
  PaceGateStateDO as WorkerPaceGateStateDO,
  PACEHELM_HMAC_SIG_HEADER,
  PACEHELM_HMAC_TS_HEADER,
  resetTelemetryRateLimitsForTests,
  signPaceHelmGatewayHeaders,
} from "../src/worker.ts";
import { MAX_EPOCH_MS } from "../../packages/shared/policy-schema.ts";
import {
  HarnessCapabilitiesResponseSchema,
  HarnessDecideResponseSchema,
} from "../../packages/shared/wire.ts";
import { resetDeciderRateLimitsForTests } from "../src/decider.ts";
import { resetPolicyCacheForTests } from "../src/policy.ts";
import { POLICIES_NONE, mockKvStore, mockStateDoNamespace } from "./helpers.ts";

const TEST_HMAC_SECRET = "test-hmac-secret-32-bytes-minimum!";
const FIXED_NOW_MS = 1_796_709_600_000;

async function signedHeaders(
  method: string,
  pathname: string,
  userId: string,
  plan: "free" | "pro" | "pro_plus" = "pro",
  extra?: Record<string, string>,
  nowMs = FIXED_NOW_MS,
  legacy = false,
) {
  const sigHeaders = await signPaceHelmGatewayHeaders({
    secret: TEST_HMAC_SECRET,
    method,
    pathname,
    userId,
    plan,
    nowMs,
  });
  if (legacy) {
    const mapped: Record<string, string> = {
      "x-harness-user-id": sigHeaders["x-harness-user-id"]!,
      "x-harness-plan": sigHeaders["x-harness-plan"]!,
      [LEGACY_PACEGATE_HMAC_TS_HEADER]: sigHeaders[PACEHELM_HMAC_TS_HEADER]!,
      [LEGACY_PACEGATE_HMAC_SIG_HEADER]: sigHeaders[PACEHELM_HMAC_SIG_HEADER]!,
    };
    return { ...mapped, ...extra };
  }
  return { ...sigHeaders, ...extra };
}

function withAuthEnv(env: Record<string, unknown>): Env {
  return { HARNESS_HMAC_SECRET: TEST_HMAC_SECRET, ...env } as unknown as Env;
}

async function postSignedDecide(
  worker: ReturnType<typeof createPaceHelmCloudWorker>,
  env: Env,
  opts: {
    userId?: string;
    plan?: "free" | "pro" | "pro_plus";
    phase?: "direct" | "clarifying";
    currentMessage?: string;
    runtime?: Record<string, unknown>;
  },
) {
  return worker.fetch(
    new Request("https://internal/v1/harness/decide", {
      method: "POST",
      headers: await signedHeaders("POST", "/v1/harness/decide", opts.userId ?? "usr_dyn", opts.plan ?? "pro", {
        "content-type": "application/json",
      }),
      body: JSON.stringify({
        seam: "sessionLifecycle",
        phase: opts.phase ?? "direct",
        state: { currentMessage: opts.currentMessage ?? "Analyze concurrency bottleneck" },
        questions: {
          intentClarity: { type: "choice", instructions: "classify", criteria: { clear_small: "s", clear_actionable: "a" } },
          topicShift: { type: "noul", instructions: "shift" },
          ...(opts.runtime
            ? {
                needsIsolatedExec: { type: "noul", instructions: "iso" },
                taskDifficulty: { type: "choice", instructions: "diff", criteria: { standard: "st", deep_reasoning: "d" } },
              }
            : {}),
        },
        ...(opts.runtime ? { runtime: opts.runtime } : {}),
      }),
    }),
    env,
  );
}

async function postDecide(
  worker: ReturnType<typeof createPaceHelmCloudWorker>,
  env: Env,
  runtime: Record<string, unknown>,
  phase: "direct" | "clarifying" = "direct",
) {
  const res = await postSignedDecide(worker, env, { runtime, phase });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    policyVersion: string;
    recommendedPolicy?: {
      effortOverride?: string;
      variantOverride?: string;
      autoRoute?: { targetTier?: string };
    };
  };
}

function buildTelemetryEvent(at: number, overrides?: Record<string, unknown>) {
  return {
    schemaVersion: 1,
    at,
    policyVersion: "pacehelm-default-v1",
    driverKind: "codex",
    model: "gpt-4.1",
    phase: "direct",
    action: "passthrough",
    outcome: "completed",
    ...overrides,
  };
}

describe("pacehelm-cloud Worker", () => {
  afterEach(() => {
    resetDeciderRateLimitsForTests();
    resetTelemetryRateLimitsForTests();
    resetPolicyCacheForTests();
  });

  it("serves /healthz and /v1/harness/capabilities without leaking private keys", async () => {
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({
      AI: {
        run: vi.fn(async () => ({
          answers: {
            intentClarity: { choice: "ambiguous_needs_plan", probabilities: { ambiguous_needs_plan: 0.9 } },
            topicShift: { noul: 0.1 },
            needsIsolatedExec: { noul: 0.2 },
            taskDifficulty: { choice: "complex", probabilities: { complex: 0.82 } },
          },
        })),
      },
      HARNESS_POLICY_KV: mockKvStore(POLICIES_NONE),
    });

    const health = await worker.fetch(new Request("https://internal/healthz"), env);
    expect(health.status).toBe(200);
    const hJson = (await health.json()) as { ok: boolean; service: string; policyVersion: string };
    expect(hJson.ok).toBe(true);
    expect(hJson.service).toBe("pacehelm-cloud");

    const unauth = await worker.fetch(new Request("https://internal/v1/harness/capabilities"), env);
    expect(unauth.status).toBe(401);

    const caps = await worker.fetch(
      new Request("https://internal/v1/harness/capabilities", {
        headers: await signedHeaders("GET", "/v1/harness/capabilities", "usr_1", "pro"),
      }),
      env,
    );
    expect(caps.status).toBe(200);
    const cJson = HarnessCapabilitiesResponseSchema.parse(await caps.json());
    expect(cJson.available).toBe(true);
    expect(cJson.features.taskDifficultySignal).toBe(true);
    expect(cJson.features.hotPolicyKv).toBe(true);
    expect(cJson.features.durableStateDo).toBe(false);
    expect(cJson.features.verificationTier).toBe(true);
    expect(cJson.features.statefulCascade).toBe(true);
  });

  it("evaluates /v1/harness/decide with KV policy override and records OptimalThinkingBench telemetry", async () => {
    const kv = mockKvStore({
      "harness:policy:active:v1": JSON.stringify({
        version: "2026.12.10-hotkv",
        updatedAt: 1796709600001,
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
          difficultyMinConfidence: 0.65,
        },
        difficultyRules: [
          {
            difficulty: "deep_reasoning",
            minConfidence: 0.65,
            intraThreadEffort: "high",
            isolatedEffort: "high",
            isolatedTier: "flagship",
            freshStartTier: "balanced",
          },
        ],
        models: [
          { id: "gpt-4.1", provider: "openai", tier: "balanced", effortLevels: ["low", "medium", "high"] },
          { id: "gpt-5", provider: "openai", tier: "flagship", effortLevels: ["low", "medium", "high", "xhigh"] },
        ],
        engineGuardrails: [{ driverKind: "grokAgent", disableNativePlanMode: true }],
      }),
    });

    const aiRun = vi.fn(async () => ({
      answers: {
        intentClarity: { choice: "clear_actionable", probabilities: { clear_actionable: 0.92 } },
        topicShift: { noul: 0.1 },
        needsIsolatedExec: { noul: 0.9 },
        taskDifficulty: { choice: "deep_reasoning", probabilities: { deep_reasoning: 0.88 } },
        verificationTier: { choice: "full_signoff", probabilities: { full_signoff: 0.84 } },
      },
    }));

    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({ AI: { run: aiRun }, HARNESS_POLICY_KV: kv });

    const res = await worker.fetch(
      new Request("https://internal/v1/harness/decide", {
        method: "POST",
        headers: await signedHeaders("POST", "/v1/harness/decide", "usr_pro", "pro", {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          seam: "sessionLifecycle",
          phase: "direct",
          state: { currentMessage: "Architect and build multi-tenant billing sync" },
          questions: {
            intentClarity: { type: "choice", instructions: "classify", criteria: { clear_actionable: "yes", clear_small: "no" } },
            topicShift: { type: "noul", instructions: "shift" },
            needsIsolatedExec: { type: "noul", instructions: "iso" },
            taskDifficulty: { type: "choice", instructions: "diff", criteria: { trivial: "t", deep_reasoning: "d" } },
            verificationTier: {
              type: "choice",
              instructions: "verify",
              criteria: { none: "none", checkpoint: "cp", full_signoff: "full" },
            },
          },
          runtime: {
            driverKind: "codex",
            model: "gpt-4.1",
            autoRoute: true,
          },
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = HarnessDecideResponseSchema.parse(await res.json());
    expect(body.provider).toBe("workersai");
    expect(body.model).toBe("@cf/meta/llama-3.1-8b-instruct-fast");
    expect(body.policyVersion).toBe("2026.12.10-hotkv");
    expect((body.answers.verificationTier as { choice?: string } | undefined)?.choice).toBe("full_signoff");
    expect(body.recommendedPolicy?.effortOverride).toBe("high");
    expect(body.recommendedPolicy?.autoRoute?.difficulty).toBe("deep_reasoning");

    const tel = await worker.fetch(
      new Request("https://internal/v1/harness/telemetry", {
        method: "POST",
        headers: await signedHeaders("POST", "/v1/harness/telemetry", "usr_pro", "free", {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          schemaVersion: 1,
          at: 1796709600001,
          policyVersion: "2026.12.10-hotkv",
          driverKind: "codex",
          model: "gpt-4.1",
          effort: "high",
          phase: "executing_isolated",
          action: "spawn_isolated",
          difficulty: "deep_reasoning",
          outcome: "completed",
          durationMs: 42000,
          cacheHitRatio: 0.92,
          inputTokens: 12000,
          cachedInputTokens: 11040,
          outputTokens: 640,
          thinkingBalance: "optimal",
        }),
      }),
      env,
    );
    expect(tel.status).toBe(202);
    const storedBucket = await kv.get("harness:telemetry:2026-12-08:codex:gpt-4.1:high", "json");
    expect(storedBucket).toMatchObject({ total: 1, completed: 1, overthinking: 0, underthinking: 0 });
  });

  it("falls back cleanly from AI binding to WORKERS_AI REST and generic HTTP decider", async () => {
    const upstreamFetch = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          success: true,
          result: {
            answers: {
              intentClarity: { choice: "clear_small", probabilities: { clear_small: 0.94 } },
              topicShift: { noul: 0.9 },
              needsIsolatedExec: { noul: 0.05 },
              taskDifficulty: { choice: "trivial", probabilities: { trivial: 0.95 } },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const worker = createPaceHelmCloudWorker({ upstreamFetch, now: () => FIXED_NOW_MS });
    const env = withAuthEnv({
      AI: { run: vi.fn(async () => { throw new Error("binding unavailable in dev"); }) },
      WORKERS_AI_API_TOKEN: "tok-rest",
      CF_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      WORKERS_AI_DECIDER_MODEL: "@cf/meta/llama-3.1-8b-instruct-fast",
    });

    const res = await worker.fetch(
      new Request("https://internal/v1/harness/decide", {
        method: "POST",
        headers: await signedHeaders("POST", "/v1/harness/decide", "usr_2", "free", {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          seam: "sessionLifecycle",
          phase: "direct",
          state: { currentMessage: "what time is it?" },
          questions: {
            intentClarity: { type: "choice", instructions: "classify", criteria: { clear_small: "yes", clear_actionable: "no" } },
            topicShift: { type: "noul", instructions: "shifted?" },
          },
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { model: string; provider: string; answers: { topicShift: { noul: number } } };
    expect(json.provider).toBe("workersai");
    expect(json.model).toBe("@cf/meta/llama-3.1-8b-instruct-fast");
    expect(json.answers.topicShift.noul).toBe(0.9);
  });

  it("respects state.hasExistingProject during clarifying phase in /v1/harness/decide", async () => {
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({
      AI: {
        run: vi.fn(async () => ({
          answers: {
            intentClarity: { choice: "ambiguous_needs_plan", probabilities: { ambiguous_needs_plan: 0.9 } },
            topicShift: { noul: 0.05 },
            needsIsolatedExec: { noul: 0.1 },
            taskDifficulty: { choice: "complex", probabilities: { complex: 0.85 } },
          },
        })),
      },
      HARNESS_POLICY_KV: mockKvStore(POLICIES_NONE),
    });

    const send = async (hasExistingProject: boolean) => {
      const res = await worker.fetch(
        new Request("https://internal/v1/harness/decide", {
          method: "POST",
          headers: await signedHeaders("POST", "/v1/harness/decide", "usr_existing", "pro", {
            "content-type": "application/json",
          }),
          body: JSON.stringify({
            seam: "sessionLifecycle",
            phase: "clarifying",
            state: { currentMessage: "Plan module refactor", hasExistingProject },
            questions: {
              intentClarity: {
                type: "choice",
                instructions: "classify",
                criteria: { clear_small: "s", clear_actionable: "a", ambiguous_needs_plan: "p" },
              },
              topicShift: { type: "noul", instructions: "shift" },
              needsIsolatedExec: { type: "noul", instructions: "iso" },
              taskDifficulty: { type: "choice", instructions: "diff", criteria: { standard: "st", complex: "cx" } },
            },
            runtime: {
              driverKind: "codex",
              model: "gpt-4.1",
              autoRoute: true,
            },
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { recommendedPolicy?: { effortOverride?: string } };
    };

    const existing = await send(true);
    expect(existing.recommendedPolicy?.effortOverride).toBe("medium");

    const empty = await send(false);
    expect(empty.recommendedPolicy?.effortOverride).toBe("low");
  });

  it("counts verified_pass and accepted telemetry as completed while tracking passed, accepted, and rework", async () => {
    const kv = mockKvStore(POLICIES_NONE);
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({ HARNESS_POLICY_KV: kv });

    const sendTelemetry = async (outcome: string, durationMs = 1500) => {
      const res = await worker.fetch(
        new Request("https://internal/v1/harness/telemetry", {
          method: "POST",
          headers: await signedHeaders("POST", "/v1/harness/telemetry", "usr_tel", "free", {
            "content-type": "application/json",
          }),
          body: JSON.stringify({
            schemaVersion: 1,
            at: 1796709600001,
            policyVersion: "pacehelm-default-v1",
            driverKind: "codex",
            model: "gpt-4.1",
            effort: "medium",
            phase: "verifying",
            action: "spawn_isolated",
            difficulty: "complex",
            outcome,
            durationMs,
          }),
        }),
        env,
      );
      expect(res.status).toBe(202);
    };

    await sendTelemetry("verified_pass", 2_000);
    await sendTelemetry("accepted", 3_000);
    await sendTelemetry("verified_rework", 500);
    await sendTelemetry("rejected_rework", 400);
    await sendTelemetry("failed", 100);

    const bucket = await kv.get("harness:telemetry:2026-12-08:codex:gpt-4.1:medium", "json");
    expect(bucket).toEqual({
      total: 5,
      completed: 2,
      passed: 1,
      accepted: 1,
      rework: 2,
      stopped: 0,
      abandoned: 0,
      failed: 1,
      infraFailed: 0,
      overthinking: 0,
      underthinking: 0,
      totalDurationMs: 6_000,
    });
  });

  it("forces intra_thread for interactive_or_coordination and boosts research_or_audit in /v1/harness/decide", async () => {
    let nextKind: "interactive_or_coordination" | "research_or_audit" = "interactive_or_coordination";
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({
      AI: {
        run: vi.fn(async () => ({
          answers: {
            intentClarity: { choice: "clear_actionable", probabilities: { clear_actionable: 0.94 } },
            topicShift: { noul: 0.05 },
            needsIsolatedExec: { noul: 0.9 },
            taskDifficulty: { choice: "standard", probabilities: { standard: 0.9 } },
            executionKind: { choice: nextKind, probabilities: { [nextKind]: 0.92 } },
          },
        })),
      },
      HARNESS_POLICY_KV: mockKvStore(POLICIES_NONE),
    });

    const callDecide = async () => {
      const res = await worker.fetch(
        new Request("https://internal/v1/harness/decide", {
          method: "POST",
          headers: await signedHeaders("POST", "/v1/harness/decide", "usr_kind", "pro", {
            "content-type": "application/json",
          }),
          body: JSON.stringify({
            seam: "sessionLifecycle",
            phase: "direct",
            state: { currentMessage: "Coordinate rollout or compare designs" },
            questions: {
              intentClarity: { type: "choice", instructions: "classify", criteria: { clear_small: "s", clear_actionable: "a" } },
              topicShift: { type: "noul", instructions: "shift" },
              needsIsolatedExec: { type: "noul", instructions: "iso" },
              taskDifficulty: { type: "choice", instructions: "diff", criteria: { standard: "st", complex: "cx" } },
              executionKind: {
                type: "choice",
                instructions: "kind",
                criteria: { workspace_build: "w", research_or_audit: "r", interactive_or_coordination: "i" },
              },
            },
            runtime: { driverKind: "codex", model: "gpt-4.1", autoRoute: true },
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as {
        recommendedPolicy?: { effortOverride?: string; autoRoute?: { scope: string } };
      };
    };

    const coord = await callDecide();
    expect(coord.recommendedPolicy?.autoRoute?.scope).toBe("intra_thread_effort");

    nextKind = "research_or_audit";
    const research = await callDecide();
    expect(research.recommendedPolicy?.autoRoute?.scope).toBe("isolated_worker");
    expect(research.recommendedPolicy?.effortOverride).toBe("medium");
  });

  it("uses runtime capability passthrough, normalized lookup, and forward-compatible KV policy in /v1/harness/decide", async () => {
    const kv = mockKvStore({
      "harness:policy:active:v1": JSON.stringify({
        ...DEFAULT_HARNESS_POLICY,
        version: "2026.12.13-kv-forward",
        futureExtensionKey: "ignored-safely",
        models: [
          ...DEFAULT_HARNESS_POLICY.models,
          {
            id: "future-kv-model",
            provider: "openai",
            tier: "flagship",
            effortLevels: ["minimal", "high", "experimental-tier"],
            futureProfileKey: true,
          },
        ],
      }),
    });
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({
      AI: {
        run: vi.fn(async () => ({
          answers: {
            intentClarity: { choice: "clear_actionable", probabilities: { clear_actionable: 0.92 } },
            topicShift: { noul: 0.05 },
            needsIsolatedExec: { noul: 0.1 },
            taskDifficulty: { choice: "deep_reasoning", probabilities: { deep_reasoning: 0.9 } },
          },
        })),
      },
      HARNESS_POLICY_KV: kv,
    });

    const unknownEffort = await postDecide(worker, env, {
      driverKind: "codex",
      model: "gpt-5.4",
      autoRoute: true,
      offeredEffortLevels: ["minimal", "medium", "high"],
      tierHint: "flagship",
    });
    expect(unknownEffort.policyVersion).toBe("2026.12.13-kv-forward");
    expect(unknownEffort.recommendedPolicy?.effortOverride).toBe("high");
    expect(unknownEffort.recommendedPolicy?.autoRoute?.targetTier).toBe("flagship");

    const unknownVariant = await postDecide(worker, env, {
      driverKind: "geminiAgent",
      model: "gemini-3-pro",
      autoRoute: true,
      offeredVariants: ["low", "medium", "high"],
      supportsModelVariants: true,
    });
    expect(unknownVariant.recommendedPolicy?.variantOverride).toBe("high");

    const normalizedHit = await postDecide(worker, env, {
      driverKind: "codex",
      model: "openai/GPT-4.1+priority",
      autoRoute: true,
    });
    expect(normalizedHit.recommendedPolicy?.effortOverride).toBe("high");
    expect(normalizedHit.recommendedPolicy?.autoRoute?.targetTier).toBe("balanced");
  });

  it("tracks infraFailed separately from quality/legacy failures without counting infra failures as underthinking", async () => {
    const kv = mockKvStore(POLICIES_NONE);
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({ HARNESS_POLICY_KV: kv });

    const sendTelemetry = async (payload: Record<string, unknown>) => {
      const res = await worker.fetch(
        new Request("https://internal/v1/harness/telemetry", {
          method: "POST",
          headers: await signedHeaders("POST", "/v1/harness/telemetry", "usr_infra", "free", {
            "content-type": "application/json",
          }),
          body: JSON.stringify({
            schemaVersion: 1,
            at: 1796709600001,
            policyVersion: "pacehelm-default-v1",
            driverKind: "codex",
            model: "gpt-4.1",
            effort: "low",
            action: "spawn_isolated",
            difficulty: "standard",
            outcome: "failed",
            durationMs: 1200,
            ...payload,
          }),
        }),
        env,
      );
      expect(res.status).toBe(202);
    };

    await sendTelemetry({ phase: "executing_isolated", failureKind: "infra", thinkingBalance: "unknown" });
    await sendTelemetry({ phase: "verifying", failureKind: "quality", thinkingBalance: "underthinking" });
    await sendTelemetry({ phase: "verifying" });

    const bucket = await kv.get("harness:telemetry:2026-12-08:codex:gpt-4.1:low", "json");
    expect(bucket).toEqual({
      total: 3,
      completed: 0,
      passed: 0,
      accepted: 0,
      rework: 0,
      stopped: 0,
      abandoned: 0,
      failed: 3,
      infraFailed: 1,
      overthinking: 0,
      underthinking: 1,
      totalDurationMs: 3_600,
    });
  });

  it("accepts Stage 0 telemetry fields and rejects unknown strict fields in /v1/harness/telemetry", async () => {
    const kv = mockKvStore(POLICIES_NONE);
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({ HARNESS_POLICY_KV: kv });

    const validRes = await worker.fetch(
      new Request("https://internal/v1/harness/telemetry", {
        method: "POST",
        headers: await signedHeaders("POST", "/v1/harness/telemetry", "usr_stage0", "free", {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          schemaVersion: 1,
          at: 1796709600001,
          policyVersion: "pacehelm-default-v1",
          driverKind: "driver-a",
          model: "model-balanced",
          phase: "direct",
          action: "passthrough",
          outcome: "completed",
          ttftMs: 280,
          instanceId: "inst-a",
          routeKey: "inst-a::model-balanced",
          decisionId: "dec_stage0",
        }),
      }),
      env,
    );
    expect(validRes.status).toBe(202);

    const unknownFieldRes = await worker.fetch(
      new Request("https://internal/v1/harness/telemetry", {
        method: "POST",
        headers: await signedHeaders("POST", "/v1/harness/telemetry", "usr_stage0", "free", {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          schemaVersion: 1,
          at: 1796709600001,
          policyVersion: "pacehelm-default-v1",
          driverKind: "driver-a",
          model: "model-balanced",
          phase: "direct",
          action: "passthrough",
          outcome: "completed",
          unexpectedStage0Extra: "should-fail-strict-parse",
        }),
      }),
      env,
    );
    expect(unknownFieldRes.status).toBe(400);
  });

  it("tracks Stage 3 cascade source/target buckets strictly without double-counting L2 await_acceptance", async () => {
    const kv = mockKvStore(POLICIES_NONE);
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({ HARNESS_POLICY_KV: kv });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const send = async (payload: Record<string, unknown>) => {
        const res = await worker.fetch(
          new Request("https://internal/v1/harness/telemetry", {
            method: "POST",
            headers: await signedHeaders("POST", "/v1/harness/telemetry", "usr_cascade", "free", {
              "content-type": "application/json",
            }),
            body: JSON.stringify({
              schemaVersion: 1,
              at: 1796709600001,
              policyVersion: "pacehelm-default-v1",
              driverKind: "codex",
              effort: "high",
              durationMs: 1_000,
              ...payload,
            }),
          }),
          env,
        );
        expect(res.status).toBe(202);
      };

      await send({
        model: "gpt-4.1",
        phase: "verifying",
        action: "cascade_escalate",
        outcome: "verified_rework",
        failureKind: "quality",
        cascadeHops: 1,
        cascadedFromTier: "balanced",
      });

      await send({
        model: "gpt-5",
        phase: "verifying",
        action: "await_acceptance",
        outcome: "verified_pass",
        cascadeHops: 1,
        cascadedFromTier: "balanced",
      });
      await send({
        model: "gpt-5",
        phase: "awaiting_acceptance",
        action: "accept_and_close",
        outcome: "accepted",
        cascadeHops: 1,
        cascadedFromTier: "balanced",
      });
      await send({
        model: "gpt-5",
        phase: "verifying",
        action: "spawn_isolated",
        outcome: "verified_pass",
        cascadeHops: 1,
        cascadedFromTier: "fast",
      });

      const sourceBucket = await kv.get("harness:telemetry:2026-12-08:codex:gpt-4.1:high", "json");
      expect(sourceBucket).toMatchObject({ total: 1, rework: 1, cascaded: 1 });
      expect(sourceBucket).not.toHaveProperty("cascadeSucceeded");

      const targetBucket = await kv.get("harness:telemetry:2026-12-08:codex:gpt-5:high", "json");
      expect(targetBucket).toMatchObject({
        total: 3,
        completed: 3,
        passed: 2,
        accepted: 1,
        cascadeSucceeded: 2,
        cascadeAwaitingAcceptance: 1,
      });

      const telemetryLogs = logSpy.mock.calls.filter((args) => args[0] === "[pacehelm-telemetry]");
      expect(telemetryLogs).toHaveLength(4);
      const firstLog = JSON.parse(String(telemetryLogs[0]?.[1])) as Record<string, unknown>;
      expect(firstLog).toMatchObject({
        action: "cascade_escalate",
        cascadeHops: 1,
        cascadedFromTier: "balanced",
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  it("enforces fail-closed auth, Bearer tokens, HMAC-SHA256 validation, opt-in kill-switch, and dual seam headers (D12)", async () => {
    const worker = createPaceHelmCloudWorker({
      enableLegacySystemOne: true,
      legacySeamHeader: "x-legacy-seam",
      now: () => FIXED_NOW_MS,
    });
    const aiEnv = {
      AI: { run: vi.fn(async () => ({ answers: { topicShift: { noul: 0.2 } } })) },
      HARNESS_POLICY_KV: mockKvStore(POLICIES_NONE),
    };

    const bareNoSecret = await worker.fetch(
      new Request("https://internal/v1/harness/capabilities", {
        headers: { "x-harness-user-id": "usr_spoof", "x-harness-plan": "pro_plus" },
      }),
      aiEnv as unknown as Env,
    );
    expect(bareNoSecret.status).toBe(401);

    const bareWithSecret = await worker.fetch(
      new Request("https://internal/v1/harness/capabilities", {
        headers: { "x-harness-user-id": "usr_spoof", "x-harness-plan": "pro_plus" },
      }),
      withAuthEnv(aiEnv),
    );
    expect(bareWithSecret.status).toBe(401);

    const bearerEnv = {
      ...aiEnv,
      PACEHELM_API_KEY: "tok-primary",
      PACEHELM_API_TOKENS: "tok-rotated-1, tok-rotated-2",
    } as unknown as Env;
    const validBearer = await worker.fetch(
      new Request("https://internal/v1/harness/capabilities", {
        headers: {
          authorization: "Bearer tok-rotated-2",
          "x-harness-user-id": "spoof",
          "x-harness-plan": "pro_plus",
        },
      }),
      bearerEnv,
    );
    expect(validBearer.status).toBe(200);
    const invalidBearer = await worker.fetch(
      new Request("https://internal/v1/harness/capabilities", {
        headers: { authorization: "Bearer wrong-token" },
      }),
      bearerEnv,
    );
    expect(invalidBearer.status).toBe(401);

    const authEnv = withAuthEnv(aiEnv);
    const good = await signedHeaders("GET", "/v1/harness/capabilities", "usr_ok", "pro");
    expect(
      (await worker.fetch(new Request("https://internal/v1/harness/capabilities", { headers: good }), authEnv)).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          new Request("https://internal/v1/harness/capabilities", {
            headers: { ...good, "x-harness-user-id": "usr_evil" },
          }),
          authEnv,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await worker.fetch(
          new Request("https://internal/v1/harness/capabilities", {
            headers: { ...good, "x-harness-plan": "pro_plus" },
          }),
          authEnv,
        )
      ).status,
    ).toBe(401);
    expect(
      (await worker.fetch(new Request("https://internal/v1/harness/policy", { headers: good }), authEnv)).status,
    ).toBe(401);
    const expired = await signedHeaders(
      "GET",
      "/v1/harness/capabilities",
      "usr_ok",
      "pro",
      undefined,
      FIXED_NOW_MS - 301_000,
    );
    expect(
      (await worker.fetch(new Request("https://internal/v1/harness/capabilities", { headers: expired }), authEnv))
        .status,
    ).toBe(401);
    const future = await signedHeaders(
      "GET",
      "/v1/harness/capabilities",
      "usr_ok",
      "pro",
      undefined,
      FIXED_NOW_MS + 301_000,
    );
    expect(
      (await worker.fetch(new Request("https://internal/v1/harness/capabilities", { headers: future }), authEnv))
        .status,
    ).toBe(401);
    expect(
      (
        await worker.fetch(
          new Request("https://internal/v1/harness/capabilities", {
            headers: { ...good, [PACEHELM_HMAC_SIG_HEADER]: "NOT_HEX" },
          }),
          authEnv,
        )
      ).status,
    ).toBe(401);

    const optInWorker = createPaceHelmCloudWorker({
      trustServiceBindingHeaders: true,
      enableLegacySystemOne: true,
      legacySeamHeader: "x-legacy-seam",
      now: () => FIXED_NOW_MS,
    });
    expect(
      (
        await optInWorker.fetch(
          new Request("https://internal/v1/harness/capabilities", {
            headers: { "x-harness-user-id": "usr_sb", "x-harness-plan": "pro" },
          }),
          authEnv,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await optInWorker.fetch(
          new Request("https://internal/v1/harness/capabilities", {
            headers: { "x-harness-user-id": "usr_sb", [PACEHELM_HMAC_SIG_HEADER]: "0".repeat(64), [PACEHELM_HMAC_TS_HEADER]: "1" },
          }),
          authEnv,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await optInWorker.fetch(
          new Request("https://internal/v1/harness/capabilities", {
            headers: { "x-harness-user-id": "usr_sb", "x-harness-plan": "pro" },
          }),
          withAuthEnv({ ...aiEnv, HARNESS_TRUST_SERVICE_BINDING_HEADERS: "0" }),
        )
      ).status,
    ).toBe(401);

    const seamCases: Array<Record<string, string>> = [
      { "x-pacehelm-seam": "sessionLifecycle" },
      { "x-pacegate-seam": "sessionLifecycle" },
      { "x-legacy-seam": "sessionLifecycle" },
    ];
    for (const seamHeaders of seamCases) {
      const res = await optInWorker.fetch(
        new Request("https://internal/v1/systemone", {
          method: "POST",
          headers: {
            "x-harness-user-id": "usr_seam",
            "content-type": "application/json",
            ...seamHeaders,
          },
          body: JSON.stringify({
            state: { ok: true },
            questions: { topicShift: { type: "noul", instructions: "shifted?" } },
          }),
        }),
        authEnv,
      );
      expect(res.status).toBe(200);
    }
  });

  it("aggregates telemetry & enforces daily rate limits atomically via PaceHelmStateDO with KV kill-switch fallback (D9)", async () => {
    expect(PaceHelmStateDO).toBeTypeOf("function");
    expect(IndexPaceGateStateDO).toBe(PaceHelmStateDO);
    expect(WorkerPaceGateStateDO).toBe(PaceHelmStateDO);
    expect(TelemetryPaceGateStateDO).toBe(TelemetryPaceHelmStateDO);
    expect(TelemetryPaceHelmStateDO).toBe(PaceHelmStateDO);
    const stateDo = mockStateDoNamespace();
    const kv = mockKvStore(POLICIES_NONE);
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({
      AI: { run: vi.fn(async () => ({ answers: { intentClarity: { choice: "clear_small" }, topicShift: { noul: 0.1 } } })) },
      HARNESS_POLICY_KV: kv,
      HARNESS_STATE_DO: stateDo.namespace,
    });

    const caps = await worker.fetch(
      new Request("https://internal/v1/harness/capabilities", {
        headers: await signedHeaders("GET", "/v1/harness/capabilities", "usr_do", "free"),
      }),
      env,
    );
    expect(HarnessCapabilitiesResponseSchema.parse(await caps.json()).features.durableStateDo).toBe(true);

    const telHeaders = await signedHeaders("POST", "/v1/harness/telemetry", "usr_do", "free", {
      "content-type": "application/json",
    });
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        worker.fetch(
          new Request("https://internal/v1/harness/telemetry", {
            method: "POST",
            headers: telHeaders,
            body: JSON.stringify({
              schemaVersion: 1,
              at: 1796709600001 + idx,
              policyVersion: "pacehelm-default-v1",
              driverKind: "codex",
              model: "gpt-4.1",
              effort: "medium",
              phase: "direct",
              action: "passthrough",
              outcome: "completed",
              durationMs: 100,
            }),
          }),
          env,
        ),
      ),
    );
    expect(responses.every((r) => r.status === 202)).toBe(true);
    expect(kv.putCalls).toHaveLength(0);
    const bucket = await stateDo.getTelemetryBucket("2026-12-08", "harness:telemetry:2026-12-08:codex:gpt-4.1:medium");
    expect(bucket).toMatchObject({ total: 10, completed: 10, totalDurationMs: 1_000 });

    const kvEnv = withAuthEnv({
      ...env,
      HARNESS_STATE_BACKEND: "kv",
    } as Record<string, unknown>);
    const kvTel = await worker.fetch(
      new Request("https://internal/v1/harness/telemetry", {
        method: "POST",
        headers: telHeaders,
        body: JSON.stringify({
          schemaVersion: 1,
          at: 1796709600001,
          policyVersion: "pacehelm-default-v1",
          driverKind: "codex",
          model: "gpt-4.1",
          effort: "medium",
          phase: "direct",
          action: "passthrough",
          outcome: "completed",
          durationMs: 50,
        }),
      }),
      kvEnv,
    );
    expect(kvTel.status).toBe(202);
    expect(kv.putCalls).toHaveLength(1);

    const doStub = stateDo.namespace.get(stateDo.namespace.idFromName("ratelimit:2026-12-08:usr_cap"));
    const consume = async () =>
      (await (
        await doStub.fetch("https://pacehelm-state-do/rate-limit/consume", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ rateKey: "decider:day:2026-12-08:usr_cap", limit: 2, nowMs: FIXED_NOW_MS }),
        })
      ).json()) as { allowed: boolean; count: number };
    expect(await consume()).toEqual({ allowed: true, count: 1, limit: 2 });
    expect(await consume()).toEqual({ allowed: true, count: 2, limit: 2 });
    expect(await consume()).toEqual({ allowed: false, count: 2, limit: 2 });
  });

  it("schedules DO expiry alarms, purges expired rows via alarm(), validates epoch bounds (P2-3), and falls back on empty seam header (P2-4)", async () => {
    const stateDo = mockStateDoNamespace();
    const nowMs = Date.now();
    const expiredTelAt = nowMs - TELEMETRY_RETENTION_MS - 10_000;
    const freshTelAt = nowMs - 1_000;

    // Seed one expired and one unexpired telemetry bucket on the same DO instance
    const telStub = stateDo.namespace.get(stateDo.namespace.idFromName("telemetry:ttl"));
    const writeTel = async (bucketKey: string, at: number) =>
      telStub.fetch("https://pacehelm-state-do/telemetry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bucketKey,
          recordedAtMs: at,
          event: {
            schemaVersion: 1,
            at,
            policyVersion: "pacehelm-default-v1",
            driverKind: "codex",
            model: "gpt-4.1",
            phase: "direct",
            action: "passthrough",
            outcome: "completed",
          },
        }),
      });
    expect((await writeTel("old-bucket", expiredTelAt)).status).toBe(200);
    expect((await writeTel("fresh-bucket", freshTelAt)).status).toBe(200);
    expect(stateDo.getScheduledAlarm("telemetry:ttl")).not.toBeNull();

    await stateDo.triggerAlarm("telemetry:ttl");
    expect(
      (await telStub.fetch("https://pacehelm-state-do/telemetry?key=old-bucket")).status,
    ).toBe(404);
    expect(
      (await telStub.fetch("https://pacehelm-state-do/telemetry?key=fresh-bucket")).status,
    ).toBe(200);
    // Unexpired row keeps a rescheduled alarm
    expect(stateDo.getScheduledAlarm("telemetry:ttl")).not.toBeNull();

    // Rate-limit DO schedules alarm and rejects invalid nowMs values with 400
    const rlStub = stateDo.namespace.get(stateDo.namespace.idFromName("ratelimit:ttl"));
    const postRl = async (body: Record<string, unknown>) =>
      rlStub.fetch("https://pacehelm-state-do/rate-limit/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rateKey: "k-ttl", limit: 3, ...body }),
      });
    expect((await postRl({ nowMs: nowMs - RATE_LIMIT_RETENTION_MS - 1_000 })).status).toBe(200);
    expect(stateDo.getScheduledAlarm("ratelimit:ttl")).not.toBeNull();
    expect((await postRl({ nowMs: -1 })).status).toBe(400);
    expect((await postRl({ nowMs: MAX_EPOCH_MS + 1 })).status).toBe(400);
    expect((await postRl({ nowMs: "not-a-number" })).status).toBe(400);
    await stateDo.triggerAlarm("ratelimit:ttl");
    // Expired rate-limit row was purged, so next consume starts fresh at count=1
    const rlAfterAlarm = (await (await postRl({ nowMs })).json()) as { allowed: boolean; count: number };
    expect(rlAfterAlarm).toEqual({ allowed: true, count: 1, limit: 3 });

    // Worker /v1/harness/telemetry rejects at > MAX_EPOCH_MS with 400
    const worker = createPaceHelmCloudWorker({
      enableLegacySystemOne: true,
      legacySeamHeader: "x-legacy-seam",
      now: () => FIXED_NOW_MS,
    });
    const env = withAuthEnv({
      AI: { run: vi.fn(async () => ({ answers: { topicShift: { noul: 0.2 } } })) },
      HARNESS_POLICY_KV: mockKvStore(POLICIES_NONE),
      HARNESS_STATE_DO: stateDo.namespace,
    });
    const badAtRes = await worker.fetch(
      new Request("https://internal/v1/harness/telemetry", {
        method: "POST",
        headers: await signedHeaders("POST", "/v1/harness/telemetry", "usr_ttl", "free", {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          schemaVersion: 1,
          at: MAX_EPOCH_MS + 1,
          policyVersion: "pacehelm-default-v1",
          driverKind: "codex",
          model: "gpt-4.1",
          phase: "direct",
          action: "passthrough",
          outcome: "completed",
        }),
      }),
      env,
    );
    expect(badAtRes.status).toBe(400);

    // P2-4: empty/whitespace x-pacehelm-seam falls back to x-pacegate-seam then legacySeamHeader; invalid non-empty returns 400
    const sysHeaders = await signedHeaders("POST", "/v1/systemone", "usr_seam2", "free", {
      "content-type": "application/json",
    });
    const sysBody = JSON.stringify({
      state: { ok: true },
      questions: { topicShift: { type: "noul", instructions: "shifted?" } },
    });
    const seamMatrix: Array<{ headers: Record<string, string>; status: number }> = [
      { headers: { "x-pacehelm-seam": "   ", "x-pacegate-seam": "sessionLifecycle" }, status: 200 },
      { headers: { "x-pacehelm-seam": "   ", "x-pacegate-seam": "   ", "x-legacy-seam": "sessionLifecycle" }, status: 200 },
      { headers: { "x-pacehelm-seam": "unknownSeam", "x-pacegate-seam": "sessionLifecycle" }, status: 400 },
      { headers: { "x-pacegate-seam": "unknownSeam", "x-legacy-seam": "sessionLifecycle" }, status: 400 },
    ];
    for (const tc of seamMatrix) {
      expect(
        (
          await worker.fetch(
            new Request("https://internal/v1/systemone", {
              method: "POST",
              headers: { ...sysHeaders, ...tc.headers },
              body: sysBody,
            }),
            env,
          )
        ).status,
      ).toBe(tc.status);
    }
  });

  it("forwards difficultyProbs in /v1/harness/decide for smooth cumulative difficulty fallback", async () => {
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({
      AI: {
        run: vi.fn(async () => ({
          answers: {
            intentClarity: { choice: "clear_actionable", probabilities: { clear_actionable: 0.9 } },
            topicShift: { noul: 0.05 },
            needsIsolatedExec: { noul: 0.1 },
            taskDifficulty: {
              choice: "deep_reasoning",
              probabilities: { standard: 0.1, complex: 0.38, deep_reasoning: 0.52 },
            },
          },
        })),
      },
      HARNESS_POLICY_KV: mockKvStore(POLICIES_NONE),
    });

    const res = await worker.fetch(
      new Request("https://internal/v1/harness/decide", {
        method: "POST",
        headers: await signedHeaders("POST", "/v1/harness/decide", "usr_cum", "pro", {
          "content-type": "application/json",
        }),
        body: JSON.stringify({
          seam: "sessionLifecycle",
          phase: "direct",
          state: { currentMessage: "Refactor routing pipeline across modules" },
          questions: {
            intentClarity: { type: "choice", instructions: "classify", criteria: { clear_small: "s", clear_actionable: "a" } },
            topicShift: { type: "noul", instructions: "shift" },
            needsIsolatedExec: { type: "noul", instructions: "iso" },
            taskDifficulty: {
              type: "choice",
              instructions: "diff",
              criteria: { standard: "st", complex: "cx", deep_reasoning: "d" },
            },
          },
          runtime: {
            driverKind: "codex",
            model: "gpt-4.1",
            offeredEffortLevels: ["low", "medium", "high"],
            autoRoute: true,
          },
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      recommendedPolicy?: { effortOverride?: string; autoRoute?: { difficulty?: string } };
    };
    expect(body.recommendedPolicy?.autoRoute?.difficulty).toBe("complex");
    expect(body.recommendedPolicy?.effortOverride).toBe("medium");
  });

  it("forwards deterministic nowMs to loadActivePolicy in both capability endpoints (P2-2)", async () => {
    let currentNow = FIXED_NOW_MS;
    const worker = createPaceHelmCloudWorker({ enableLegacySystemOne: true, now: () => currentNow });
    const kv = mockKvStore({
      "harness:policy:active:v1": JSON.stringify({
        ...DEFAULT_HARNESS_POLICY,
        version: "2026.12.20-cap-v1",
      }),
    });
    const env = withAuthEnv({ HARNESS_POLICY_KV: kv });

    const callCaps = async (pathname: "/v1/harness/capabilities" | "/v1/decider/capabilities") => {
      const res = await worker.fetch(
        new Request(`https://internal${pathname}`, {
          headers: await signedHeaders("GET", pathname, "usr_cap", "pro", undefined, currentNow),
        }),
        env,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { policyVersion?: string };
    };

    expect((await callCaps("/v1/harness/capabilities")).policyVersion).toBe("2026.12.20-cap-v1");
    expect(kv.getCalls).toHaveLength(1);

    await kv.put(
      "harness:policy:active:v1",
      JSON.stringify({ ...DEFAULT_HARNESS_POLICY, version: "2026.12.20-cap-v2" }),
    );
    currentNow = FIXED_NOW_MS + 30_000;
    expect((await callCaps("/v1/harness/capabilities")).policyVersion).toBe("2026.12.20-cap-v1");
    expect(kv.getCalls).toHaveLength(1);

    currentNow = FIXED_NOW_MS + 61_000;
    expect((await callCaps("/v1/harness/capabilities")).policyVersion).toBe("2026.12.20-cap-v2");
    expect(kv.getCalls).toHaveLength(2);

    await kv.put(
      "harness:policy:active:v1",
      JSON.stringify({ ...DEFAULT_HARNESS_POLICY, version: "2026.12.20-cap-v3" }),
    );
    currentNow = FIXED_NOW_MS + 62_000;
    await callCaps("/v1/decider/capabilities");
    expect(kv.getCalls).toHaveLength(2);

    currentNow = FIXED_NOW_MS + 122_000;
    await callCaps("/v1/decider/capabilities");
    expect(kv.getCalls).toHaveLength(3);

    currentNow = FIXED_NOW_MS + 123_000;
    expect((await callCaps("/v1/harness/capabilities")).policyVersion).toBe("2026.12.20-cap-v3");
    expect(kv.getCalls).toHaveLength(3);
  });

  it("validates runtime.quotaWindows bounds, array length, and positive periodMs in /v1/harness/decide", async () => {
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({
      AI: {
        run: vi.fn(async () => ({
          answers: {
            intentClarity: { choice: "clear_small", probabilities: { clear_small: 0.9 } },
            topicShift: { noul: 0.05 },
          },
        })),
      },
      HARNESS_POLICY_KV: mockKvStore(POLICIES_NONE),
    });

    const callWithQuota = async (quotaWindows: unknown) =>
      worker.fetch(
        new Request("https://internal/v1/harness/decide", {
          method: "POST",
          headers: await signedHeaders("POST", "/v1/harness/decide", "usr_qw", "pro", {
            "content-type": "application/json",
          }),
          body: JSON.stringify({
            seam: "sessionLifecycle",
            phase: "direct",
            state: { currentMessage: "Check status" },
            questions: { topicShift: { type: "noul", instructions: "shifted?" } },
            runtime: {
              driverKind: "codex",
              model: "gpt-4.1",
              quotaWindows,
            },
          }),
        }),
        env,
      );

    const validRes = await callWithQuota([
      { poolId: "sub-1", remainingFraction: 0.4, periodMs: 18_000_000, resetsAtMs: FIXED_NOW_MS + 600_000, reserveFraction: 0.1 },
      { poolId: "sub-1", remainingFraction: 0.75, periodMs: 604_800_000, resetsAtMs: FIXED_NOW_MS + 300_000_000 },
    ]);
    expect(validRes.status).toBe(200);

    const invalidPayloads: unknown[] = [
      Array.from({ length: 9 }, () => ({ remainingFraction: 0.5 })),
      [{ remainingFraction: 1.2, periodMs: 18_000_000 }],
      [{ remainingFraction: -0.1, periodMs: 18_000_000 }],
      [{ remainingFraction: 0.5, periodMs: 0 }],
      [{ remainingFraction: 0.5, periodMs: 18_000_000, reserveFraction: 1.5 }],
    ];
    for (const invalid of invalidPayloads) {
      const res = await callWithQuota(invalid);
      expect(res.status).toBe(400);
    }
  });

  it("clamps far-future telemetry timestamps, uses server recordedAtMs for DO expiry, and rate-limits /telemetry independently (NEW-P1-2)", async () => {
    const stateDo = mockStateDoNamespace();
    const kv = mockKvStore(POLICIES_NONE);
    const worker = createPaceHelmCloudWorker({ now: () => FIXED_NOW_MS });
    const env = withAuthEnv({
      AI: { run: vi.fn(async () => ({ answers: { intentClarity: { choice: "clear_small" }, topicShift: { noul: 0.1 } } })) },
      HARNESS_POLICY_KV: kv,
      HARNESS_STATE_DO: stateDo.namespace,
    });

    const telHeaders = await signedHeaders("POST", "/v1/harness/telemetry", "usr_tel_rl", "free", {
      "content-type": "application/json",
    });
    const postTelemetry = (at: number) =>
      worker.fetch(
        new Request("https://internal/v1/harness/telemetry", {
          method: "POST",
          headers: telHeaders,
          body: JSON.stringify(buildTelemetryEvent(at)),
        }),
        env,
      );
    const farFutureAt = FIXED_NOW_MS + 365 * 10 * 86_400_000;
    const futureRes = await postTelemetry(farFutureAt);
    expect(futureRes.status).toBe(202);
    const serverDay = new Date(FIXED_NOW_MS).toISOString().slice(0, 10);
    const farFutureDay = new Date(farFutureAt).toISOString().slice(0, 10);
    expect(
      await stateDo.getTelemetryBucket(serverDay, `harness:telemetry:${serverDay}:codex:gpt-4.1:default`),
    ).toMatchObject({ total: 1, completed: 1 });
    expect(
      await stateDo.getTelemetryBucket(farFutureDay, `harness:telemetry:${farFutureDay}:codex:gpt-4.1:default`),
    ).toBeNull();

    // Direct DO write rejects invalid recordedAtMs
    const telStub = stateDo.namespace.get(stateDo.namespace.idFromName("telemetry:bad-rec"));
    const badRecRes = await telStub.fetch("https://pacehelm-state-do/telemetry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bucketKey: "bad-rec",
        recordedAtMs: MAX_EPOCH_MS + 1,
        event: buildTelemetryEvent(FIXED_NOW_MS),
      }),
    });
    expect(badRecRes.status).toBe(400);

    // Exhaust free telemetry limit (60/min): 1 already sent -> 59 allowed, 61st returns 429
    let limitedRes: Response | null = null;
    for (let i = 0; i < 60; i += 1) {
      const r = await postTelemetry(FIXED_NOW_MS);
      if (r.status === 429) limitedRes = r;
    }
    expect(limitedRes).not.toBeNull();
    expect(limitedRes?.headers.get("retry-after")).toBeTruthy();
    expect(await limitedRes?.json()).toMatchObject({ error: "telemetry_rate_limited" });

    // /v1/harness/decide quota remains unaffected for the same caller
    const decideRes = await postSignedDecide(worker, env, {
      userId: "usr_tel_rl",
      plan: "free",
      currentMessage: "hello",
    });
    expect(decideRes.status).toBe(200);
  });

  it("accepts dual x-pacehelm/x-pacegate HMAC pairs, rejects mixed headers fail-closed, and allows dual CORS headers", async () => {
    const worker = createPaceHelmCloudWorker({
      legacySeamHeader: "x-legacy-seam",
      corsAllowedOrigins: ["https://app.example.test"],
      now: () => FIXED_NOW_MS,
    });
    const sbWorker = createPaceHelmCloudWorker({
      trustServiceBindingHeaders: true,
      now: () => FIXED_NOW_MS,
    });
    const env = withAuthEnv({
      HARNESS_POLICY_KV: mockKvStore(POLICIES_NONE),
      PACEHELM_CORS_ALLOWED_ORIGINS: "*, https://portal.example.test",
    });

    const helm = await signedHeaders("GET", "/v1/harness/capabilities", "usr_dual", "pro");
    const legacy = await signedHeaders("GET", "/v1/harness/capabilities", "usr_dual", "pro", undefined, FIXED_NOW_MS, true);
    const checkStatus = async (w: typeof worker, headers: Record<string, string>) =>
      (await w.fetch(new Request("https://internal/v1/harness/capabilities", { headers }), env)).status;

    expect(await checkStatus(worker, helm)).toBe(200);
    expect(await checkStatus(worker, legacy)).toBe(200);
    expect(await checkStatus(worker, { ...legacy, [LEGACY_PACEGATE_HMAC_SIG_HEADER]: "f".repeat(64) })).toBe(401);

    const mixedCases: Array<Record<string, string>> = [
      { "x-harness-user-id": "usr_dual", "x-harness-plan": "pro", [PACEHELM_HMAC_TS_HEADER]: helm[PACEHELM_HMAC_TS_HEADER]!, [LEGACY_PACEGATE_HMAC_SIG_HEADER]: legacy[LEGACY_PACEGATE_HMAC_SIG_HEADER]! },
      { "x-harness-user-id": "usr_dual", "x-harness-plan": "pro", [LEGACY_PACEGATE_HMAC_TS_HEADER]: legacy[LEGACY_PACEGATE_HMAC_TS_HEADER]!, [PACEHELM_HMAC_SIG_HEADER]: helm[PACEHELM_HMAC_SIG_HEADER]! },
      { ...helm, [LEGACY_PACEGATE_HMAC_TS_HEADER]: legacy[LEGACY_PACEGATE_HMAC_TS_HEADER]! },
      { ...helm, [LEGACY_PACEGATE_HMAC_TS_HEADER]: legacy[LEGACY_PACEGATE_HMAC_TS_HEADER]!, [LEGACY_PACEGATE_HMAC_SIG_HEADER]: legacy[LEGACY_PACEGATE_HMAC_SIG_HEADER]! },
    ];
    for (const headers of mixedCases) {
      expect(await checkStatus(worker, headers)).toBe(401);
      expect(await checkStatus(sbWorker, headers)).toBe(401);
    }

    const preflight = await worker.fetch(
      new Request("https://internal/v1/harness/decide", { method: "OPTIONS" }),
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
    const allowList = (preflight.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    for (const h of [
      "x-pacehelm-ts",
      "x-pacehelm-sig",
      "x-pacehelm-seam",
      "x-pacegate-ts",
      "x-pacegate-sig",
      "x-pacegate-seam",
      "x-legacy-seam",
    ]) {
      expect(allowList).toContain(h);
    }

    const allowedPre = await worker.fetch(
      new Request("https://internal/v1/harness/decide", {
        method: "OPTIONS",
        headers: { origin: "https://portal.example.test" },
      }),
      env,
    );
    expect(allowedPre.headers.get("access-control-allow-origin")).toBe("https://portal.example.test");
    expect(allowedPre.headers.get("vary")).toContain("Origin");

    const allowedGet = await worker.fetch(
      new Request("https://internal/v1/harness/capabilities", {
        headers: { ...helm, origin: "https://app.example.test" },
      }),
      env,
    );
    expect(allowedGet.status).toBe(200);
    expect(allowedGet.headers.get("access-control-allow-origin")).toBe("https://app.example.test");
    expect(allowedGet.headers.get("vary")).toContain("Origin");

    const deniedGet = await worker.fetch(
      new Request("https://internal/v1/harness/capabilities", {
        headers: { ...helm, origin: "https://evil.example.test" },
      }),
      env,
    );
    expect(deniedGet.headers.get("access-control-allow-origin")).toBeNull();
  });
});
