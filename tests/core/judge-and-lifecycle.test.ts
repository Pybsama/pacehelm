import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectSessionLifecycleContext, FeatureEvalClient } from "../../packages/core/eval-client.ts";
import { createHarnessHost, createPaceGateHost } from "../../packages/core/host-adapter.ts";
import { createSessionLifecycle } from "../../packages/core/index.ts";
import {
  BREAKER_503_COOLDOWN_MS,
  BREAKER_ERR_COOLDOWN_MS,
  buildPreTurnQuestions,
  buildSanitizedJudgeState,
  SessionLifecycleJudgeClient,
} from "../../packages/core/judge-client.ts";
import { SessionLifecycleEngine } from "../../packages/core/lifecycle-engine.ts";
import {
  buildExecutionBrief,
  VOLATILE_CLARIFYING_PROTOCOL,
  VOLATILE_CLARIFYING_PROTOCOL_EMPTY_WORKSPACE,
  type BriefExchange,
} from "../../packages/core/readonly-policy.ts";
import { SessionLifecycleStore } from "../../packages/core/state-store.ts";
import type { IsolatedTaskStatus, TurnExecutionPolicy } from "../../packages/shared/contracts.ts";
import { DEFAULT_HARNESS_POLICY } from "../../packages/shared/default-policy.ts";

const createdDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pacegate-lifecycle-test-"));
  createdDirs.push(dir);
  return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SessionLifecycleJudgeClient", () => {
  it("handles Layer 0 slash commands and short acks in 0ms without hitting Gateway", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "tok-123",
      fetchImpl: fetchSpy,
    });

    const plan = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "/plan Build an analytics dashboard",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 5,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(plan.layer).toBe("layer0");
    expect(plan.intentClarity).toBe("ambiguous_needs_plan");

    const compact = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "/compact",
      phase: "clarifying",
      clarifyingRounds: 1,
      turnsSinceFreshOrCompact: 2,
      contextUsagePct: 20,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(compact.layer).toBe("layer0");
    expect(compact.intentClarity).toBe("clear_small");

    const ack = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "ok",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 1,
      contextUsagePct: 10,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(ack.layer).toBe("layer0");
    expect(ack.intentClarity).toBe("clear_small");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("calls Layer 1a Edge decider when available and breaks cleanly on 503/429/errors to Layer 1b/Layer 2", async () => {
    let clock = 1_000_000;
    const fetchSpy = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.endsWith("/harness/capabilities")) {
        return jsonResponse({ available: true, provider: "edge", model: "edge-decider" });
      }
      return jsonResponse({
        answers: {
          intentClarity: { choice: "ambiguous_needs_plan", probabilities: { ambiguous_needs_plan: 0.89 } },
          topicShift: { noul: 0.1 },
          planConfirmed: { noul: 0 },
        },
      });
    });

    const localDecide = vi.fn(async () => ({
      ok: true,
      provider: "ollama",
      model: "qwen3:1.7b",
      answers: {
        intentClarity: { choice: "clear_actionable", pTop: 0.92 },
        topicShift: { p: 0.05 },
        planConfirmed: { p: 0.1 },
      },
    }));

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "tok-123",
      localDecide,
      fetchImpl: fetchSpy,
      now: () => clock,
    });

    expect(await judge.refreshCapabilities()).toBe(true);
    const res1 = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "Help me redesign our auth flow",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 2,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(res1.layer).toBe("layer1a_edge");
    expect(res1.intentClarity).toBe("ambiguous_needs_plan");
    expect(res1.clarityP).toBeCloseTo(0.89, 2);

    // Trigger 503 -> 15-minute circuit breaker -> falls back to Layer 1b without calling Gateway again.
    fetchSpy.mockImplementationOnce(async () => jsonResponse({ error: "DECIDER_API_KEY not configured" }, 503));
    const res2 = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "Refactor payment webhook handler",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 2,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(judge.isCircuitOpen()).toBe(true);
    expect(res2.layer).toBe("layer1b_local");
    expect(res2.circuitBroken).toBe(true);

    const callsBeforeBreakerHit = fetchSpy.mock.calls.length;
    await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "Check deployment script",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 2,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(fetchSpy.mock.calls.length).toBe(callsBeforeBreakerHit);

    // Advance past 503 cooldown and verify 429 cooldown.
    clock += BREAKER_503_COOLDOWN_MS + 100;
    judge.resetCircuitForTests();
    fetchSpy.mockImplementationOnce(async () => jsonResponse({ error: "rate limit" }, 429));
    await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "Update metrics query",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 2,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(judge.isCircuitOpen()).toBe(true);
    clock += BREAKER_ERR_COOLDOWN_MS + 100;
    expect(judge.isCircuitOpen()).toBe(false);
  });

  it("avoids spawning heavy-process Layer 2 judge on short direct messages", async () => {
    const generateText = vi.fn(async () => '{"intentClarity":"ambiguous_needs_plan","clarityP":0.9}');
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      ownEngineJudge: () => ({ lightweight: false, generateText }),
    });

    const shortDirect = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "Fix line 42 typo",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 1,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(generateText).not.toHaveBeenCalled();
    expect(shortDirect.layer).toBe("layer0");
    expect(shortDirect.provider).toBe("fallback");

    const clarifyingFollowUp = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "Go with option A",
      phase: "clarifying",
      clarifyingRounds: 1,
      turnsSinceFreshOrCompact: 1,
      contextUsagePct: 5,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(clarifyingFollowUp.layer).toBe("layer2_harness");
  });
});

describe("SessionLifecycleEngine (4 stages)", () => {
  function setupHarness(options?: {
    contextPct?: number | null;
    preJudgeAnswer?: (input: { message: string; phase: string }) => {
      intentClarity: "clear_small" | "clear_actionable" | "ambiguous_needs_plan";
      clarityP: number;
      topicShiftP: number;
      planConfirmedP?: number;
      needsIsolatedExecP?: number;
      phaseCompletedP?: number;
    };
    workerSendSuccess?: boolean;
  }) {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let exchanges: BriefExchange[] = [];
    let workerCounter = 0;
    const spawnedWorkers: Array<{ botId: string; mainThreadId: string; brief: string; workerThreadId: string }> = [];
    const sentToWorkers: Array<{ workerThreadId: string; text: string }> = [];
    const deletedWorkers: string[] = [];
    const mainNotices: Array<{ threadId: string; text: string }> = [];
    const freshDividers: string[] = [];
    const compacted: Array<{ threadId: string; contextTokens?: number }> = [];
    const replayed: string[] = [];

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async ({ state }) => {
        const msg = String(state.currentMessage ?? "");
        const phase = String(state.phase ?? "direct");
        if (options?.preJudgeAnswer) {
          const a = options.preJudgeAnswer({ message: msg, phase });
          return {
            ok: true,
            provider: "test-local",
            answers: {
              intentClarity: { choice: a.intentClarity, pTop: a.clarityP },
              topicShift: { p: a.topicShiftP },
              planConfirmed: { p: a.planConfirmedP ?? 0 },
              needsIsolatedExec: { p: a.needsIsolatedExecP ?? 0 },
              phaseCompleted: { p: a.phaseCompletedP ?? 0 },
            },
          };
        }
        return {
          ok: true,
          provider: "test-local",
          answers: {
            intentClarity: { choice: "clear_actionable", pTop: 0.9 },
            topicShift: { p: 0 },
            planConfirmed: { p: 0 },
          },
        };
      },
      ownEngineJudge: () => ({
        lightweight: true,
        generateText: async () => '{"phaseCompletedP": 0.88}',
      }),
    });

    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => exchanges,
      getContextUsagePct: () => ({ pct: options?.contextPct ?? 5, tokens: 40_000, instanceId: "official-gateway" }),
      hasWorkspaceDiff: () => false,
      startFresh: (_botId, threadId) => {
        const id = `fresh-${freshDividers.length + 1}`;
        freshDividers.push(`${threadId}:${id}`);
        return { id };
      },
      spawnEphemeralWorker: async (input) => {
        workerCounter += 1;
        const workerThreadId = `worker-${workerCounter}`;
        spawnedWorkers.push({ ...input, workerThreadId });
        return { workerThreadId };
      },
      sendToWorker: async (input) => {
        sentToWorkers.push({ workerThreadId: input.workerThreadId, text: input.text });
        return options?.workerSendSuccess ?? true;
      },
      deleteWorkerTask: (_botId, workerThreadId) => {
        deletedWorkers.push(workerThreadId);
      },
      appendMainNotice: (_botId, threadId, text) => {
        mainNotices.push({ threadId, text });
      },
      scheduleWarmCompact: (target, contextTokens) => {
        compacted.push({ threadId: target.threadId, contextTokens });
      },
      interruptWorker: async () => {},
      replayWithPriorContext: async (input) => {
        replayed.push(input.text);
      },
      broadcastState: () => {},
    });

    return {
      store,
      engine,
      setExchanges: (next: BriefExchange[]) => {
        exchanges = next;
      },
      spawnedWorkers,
      sentToWorkers,
      deletedWorkers,
      mainNotices,
      freshDividers,
      compacted,
      replayed,
    };
  }

  it("Stage 1 + skipClarify + direct execution for short 1-turn confirmed plans", async () => {
    const h = setupHarness({
      contextPct: 4,
      preJudgeAnswer: ({ phase }) =>
        phase === "clarifying"
          ? { intentClarity: "clear_actionable", clarityP: 0.9, topicShiftP: 0, planConfirmedP: 0.92 }
          : { intentClarity: "ambiguous_needs_plan", clarityP: 0.85, topicShiftP: 0 },
    });

    const enter = await h.engine.beforeUserTurn({ botId: "b1", threadId: "main-1", text: "Help redesign auth" });
    expect(enter.kind).toBe("proceed");
    expect(enter.planReadOnly).toBe(true);
    expect(enter.volatileInstruction).toContain("Read-only planning mode");
    expect(h.store.getThread("main-1").phase).toBe("clarifying");

    // 1B gate is NOT met (clarifyingRounds = 1, turns = 0, ctx = 4%) -> runs directly in main thread.
    const confirmed = await h.engine.beforeUserTurn({ botId: "b1", threadId: "main-1", text: "Looks good, proceed" });
    expect(confirmed.kind).toBe("proceed");
    expect(confirmed.planReadOnly).toBe(false);
    expect(confirmed.decision?.action).toBe("exit_clarifying_direct");
    expect(h.spawnedWorkers).toHaveLength(0);

    // Explicit skip button records clarifySkippedCount and returns to direct.
    await h.engine.beforeUserTurn({ botId: "b1", threadId: "main-2", text: "/plan Something big" });
    expect(h.store.getThread("main-2").phase).toBe("clarifying");
    const afterSkip = h.engine.skipClarify("main-2");
    expect(afterSkip.phase).toBe("direct");
    expect(h.store.getMetrics().clarifySkippedCount).toBe(1);
  });

  it("Stage 2 (1B + 2 + 1A): spawns worker after 2 clarifying rounds, retains on failure for main-chat resume, and deletes after success + Stage 3 warm compact", async () => {
    const h = setupHarness({
      contextPct: 40,
      preJudgeAnswer: ({ message, phase }) => {
        if (phase === "clarifying" && message.includes("confirm")) {
          return { intentClarity: "clear_actionable", clarityP: 0.9, topicShiftP: 0, planConfirmedP: 0.95 };
        }
        return { intentClarity: "ambiguous_needs_plan", clarityP: 0.86, topicShiftP: 0, planConfirmedP: 0.1 };
      },
    });
    h.setExchanges([
      { role: "user", text: "Refactor payments with sk_test_secret1234567890" },
      { role: "assistant", text: "Plan:\n1. Split webhook handler\n2. Add tests" },
    ]);

    await h.engine.beforeUserTurn({ botId: "b1", threadId: "main-1", text: "/plan Refactor payments" });
    await h.engine.beforeUserTurn({ botId: "b1", threadId: "main-1", text: "Use idempotency key" });
    expect(h.store.getThread("main-1").clarifyingRounds).toBe(2);

    const spawned = await h.engine.beforeUserTurn({ botId: "b1", threadId: "main-1", text: "confirm and run" });
    expect(spawned.kind).toBe("handled_by_worker");
    expect(spawned.workerThreadId).toBe("worker-1");
    expect(h.spawnedWorkers[0].brief).toContain("[Isolated Execution Brief");
    expect(h.spawnedWorkers[0].brief).not.toContain("sk_test_secret1234567890");

    // 1A delayed destruction: worker failure keeps worker alive in awaiting_fix.
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "worker-1",
      ok: false,
      stopped: false,
      replyText: "",
      errorText: "Missing API URL in .env",
    });
    expect(h.deletedWorkers).toHaveLength(0);
    expect(h.store.getThread("main-1").phase).toBe("awaiting_fix");
    expect(h.store.getThread("main-1").isolatedTask?.status).toBe("awaiting_fix");

    // User replies directly in main chat -> routed 0ms to retained worker.
    const resumed = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "main-1",
      text: "Set API URL to https://api.example.com",
    });
    expect(resumed.kind).toBe("handled_by_worker");
    expect(resumed.decision?.action).toBe("resume_isolated");
    expect(h.sentToWorkers).toHaveLength(1);
    expect(h.sentToWorkers[0].workerThreadId).toBe("worker-1");

    // Worker completes -> posts summary to main thread, deletes worker, and triggers warm compact (ctx 40% >= 35%).
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "worker-1",
      ok: true,
      stopped: false,
      replyText: "All webhook tests pass.",
    });
    expect(h.deletedWorkers).toEqual(["worker-1"]);
    expect(h.mainNotices).toEqual([{ threadId: "main-1", text: "All webhook tests pass." }]);
    expect(h.store.getThread("main-1").phase).toBe("direct");
    expect(h.store.getThread("main-1").isolatedTask?.status).toBe("completed");
    expect(h.compacted).toEqual([{ threadId: "main-1", contextTokens: 40_000 }]);
  });

  it("Stage 4 (2A): auto startFresh on high topicShift, protects short follow-ups, and supports undo replay", async () => {
    const h = setupHarness({
      preJudgeAnswer: () => ({ intentClarity: "clear_actionable", clarityP: 0.9, topicShiftP: 0.92 }),
    });
    h.setExchanges([
      { role: "user", text: "Check Redis cache eviction" },
      { role: "assistant", text: "LRU eviction is currently configured." },
    ]);
    h.store.patchThread("main-1", { turnsSinceFreshOrCompact: 2 });

    // Short anaphoric follow-up must NOT trigger auto_fresh even if judge says high topicShiftP.
    const followUp = await h.engine.beforeUserTurn({ botId: "b1", threadId: "main-1", text: "继续" });
    expect(followUp.decision?.action).not.toBe("auto_fresh");
    expect(h.freshDividers).toHaveLength(0);

    // Distinct new task triggers auto_fresh.
    const shifted = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "main-1",
      text: "Now help me draft a quarterly marketing email for Japan users",
    });
    expect(shifted.decision?.action).toBe("auto_fresh");
    expect(shifted.autoFreshDividerId).toBe("fresh-1");
    expect(h.freshDividers).toEqual(["main-1:fresh-1"]);

    // User clicks "Resend with prior context".
    const undone = await h.engine.undoAutoFresh("b1", "main-1");
    expect(undone.ok).toBe(true);
    expect(undone.snapshot.autoFresh?.undone).toBe(true);
    expect(h.store.getMetrics().autoFreshUndoneCount).toBe(1);
    expect(h.replayed[0]).toContain("[Prior context restored by user]");
    expect(h.replayed[0]).toContain("Check Redis cache eviction");
    expect(h.replayed[0]).toContain("draft a quarterly marketing email");
  });

  it("enters clarifying mode at clarityP 0.68 and passes through at clarityP 0.55", async () => {
    let score = 0.55;
    const h = setupHarness({
      preJudgeAnswer: () => ({
        intentClarity: "ambiguous_needs_plan",
        clarityP: score,
        topicShiftP: 0,
      }),
    });

    const low = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-threshold",
      text: "我想做一个多租户 SaaS 报表系统",
    });
    expect(low.planReadOnly).toBe(false);
    expect(low.decision?.action).toBe("passthrough");

    score = 0.68;
    const mid = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-threshold",
      text: "我想做一个多租户 SaaS 报表系统",
    });
    expect(mid.planReadOnly).toBe(true);
    expect(mid.decision?.action).toBe("enter_clarifying");
    expect(h.store.getThread("t-threshold").phase).toBe("clarifying");
  });

  it("exits clarifying mode cleanly when user shifts to an unrelated clear topic", async () => {
    const h = setupHarness({
      preJudgeAnswer: () => ({
        intentClarity: "clear_actionable",
        clarityP: 0.92,
        topicShiftP: 0.95,
        planConfirmedP: 0.05,
      }),
    });
    h.store.patchThread("t-abandon", {
      phase: "clarifying",
      clarifyingRounds: 1,
      turnsSinceFreshOrCompact: 1,
    });
    h.setExchanges([
      { role: "user", text: "Help me design a multi-tenant SaaS reporting system" },
      { role: "assistant", text: "Please confirm data sources and delivery target." },
    ]);

    const res = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-abandon",
      text: "Check Redis cache eviction policy in server/cache.ts",
    });
    expect(res.kind).toBe("proceed");
    expect(res.planReadOnly).toBe(false);
    expect(res.autoFreshDividerId).toBe("fresh-1");
    expect(res.decision?.action).toBe("auto_fresh");
    expect(h.store.getThread("t-abandon").phase).toBe("direct");
    expect(h.store.getThread("t-abandon").clarifyingRounds).toBe(0);
  });

  it("distinguishes 1-turn confirm (direct) vs 3-turn mixed flow (spawn_isolated), clears completed cards on next turn, and prevents late afterTurn resurrection after abandonIsolated", async () => {
    const h = setupHarness({
      contextPct: 4,
      preJudgeAnswer: ({ message, phase }) => {
        if (phase === "clarifying" && message.includes("确认")) {
          return { intentClarity: "clear_actionable", clarityP: 0.93, topicShiftP: 0, planConfirmedP: 0.93 };
        }
        if (message.includes("纯 HTML")) {
          return { intentClarity: "ambiguous_needs_plan", clarityP: 0.85, topicShiftP: 0 };
        }
        if (message.includes("任务管理小页面")) {
          return { intentClarity: "ambiguous_needs_plan", clarityP: 0.5, topicShiftP: 0 };
        }
        return { intentClarity: "clear_small", clarityP: 0.9, topicShiftP: 0 };
      },
    });

    // 1-turn quick clarify + afterTurn (clarifyingRounds=1, turnsSinceFreshOrCompact=1) -> executes directly on Turn 2.
    await h.engine.beforeUserTurn({ botId: "b1", threadId: "t-short", text: "纯 HTML 方案先定下" });
    await h.engine.afterTurn({ botId: "b1", threadId: "t-short", ok: true, stopped: false, replyText: "Proposed scheme." });
    expect(h.store.getThread("t-short").turnsSinceFreshOrCompact).toBe(1);
    const shortConfirm = await h.engine.beforeUserTurn({ botId: "b1", threadId: "t-short", text: "确认执行" });
    expect(shortConfirm.kind).toBe("proceed");
    expect(shortConfirm.decision?.action).toBe("exit_clarifying_direct");
    expect(h.spawnedWorkers).toHaveLength(0);

    // 3-turn mixed flow (Turn 1 direct -> Turn 2 clarify -> Turn 3 confirm) -> meets isolatedMinTurns=2 -> spawns worker!
    const t1 = await h.engine.beforeUserTurn({ botId: "b1", threadId: "t-mixed", text: "做一个任务管理小页面" });
    expect(t1.decision?.action).toBe("passthrough");
    await h.engine.afterTurn({ botId: "b1", threadId: "t-mixed", ok: true, stopped: false, replyText: "Overview." });

    const t2 = await h.engine.beforeUserTurn({ botId: "b1", threadId: "t-mixed", text: "做成纯 HTML/JS 单文件，先补充方案" });
    expect(t2.decision?.action).toBe("enter_clarifying");
    await h.engine.afterTurn({ botId: "b1", threadId: "t-mixed", ok: true, stopped: false, replyText: "Draft plan." });
    expect(h.store.getThread("t-mixed").turnsSinceFreshOrCompact).toBe(2);

    const t3 = await h.engine.beforeUserTurn({ botId: "b1", threadId: "t-mixed", text: "确认方案，开始执行并写好文件" });
    expect(t3.kind).toBe("handled_by_worker");
    expect(t3.decision?.action).toBe("spawn_isolated");
    expect(h.spawnedWorkers).toHaveLength(1);
    const workerId = h.spawnedWorkers[0].workerThreadId;

    // Abandon while running: calling late afterTurn must NOT resurrect the abandoned card.
    const abandoned = h.engine.abandonIsolated("b1", "t-mixed");
    expect(abandoned.isolatedTask?.status).toBe("abandoned");
    expect(h.deletedWorkers).toEqual([workerId]);
    await h.engine.afterTurn({ botId: "b1", threadId: workerId, ok: false, stopped: true, replyText: "" });
    expect(h.store.getThread("t-mixed").isolatedTask?.status).toBe("abandoned");
    expect(h.store.getThread("t-mixed").phase).toBe("direct");

    // Next user turn clears completed/abandoned isolatedTask automatically.
    h.store.patchThread("t-done", {
      phase: "direct",
      isolatedTask: {
        mainThreadId: "t-done",
        workerThreadId: "w-old",
        brief: "Old task",
        status: "completed",
        recentSteps: [],
        updatedAt: 100,
      },
    });
    await h.engine.beforeUserTurn({ botId: "b1", threadId: "t-done", text: "好的" });
    expect(h.store.getThread("t-done").isolatedTask).toBeNull();
  });

  it("preserves stopped state when interrupted engine emits ok:true, stopped:false after stopIsolated, and completes on resume", async () => {
    const h = setupHarness({
      contextPct: 6,
      preJudgeAnswer: ({ phase }) =>
        phase === "clarifying"
          ? { intentClarity: "clear_actionable", clarityP: 0.9, topicShiftP: 0, planConfirmedP: 0.92 }
          : { intentClarity: "ambiguous_needs_plan", clarityP: 0.85, topicShiftP: 0 },
    });
    h.store.patchThread("t-stop", { phase: "clarifying", clarifyingRounds: 2, turnsSinceFreshOrCompact: 2 });

    const spawned = await h.engine.beforeUserTurn({ botId: "b1", threadId: "t-stop", text: "确认执行" });
    expect(spawned.kind).toBe("handled_by_worker");
    const workerId = spawned.workerThreadId!;

    const stoppedSnap = await h.engine.stopIsolated("b1", "t-stop");
    expect(stoppedSnap.phase).toBe("awaiting_fix");
    expect(stoppedSnap.isolatedTask?.status).toBe("stopped");

    // Late turn.completed from interrupted engine with ok:true, stopped:false must NOT mark completed or delete worker.
    await h.engine.afterTurn({
      botId: "b1",
      threadId: workerId,
      ok: true,
      stopped: false,
      replyText: "I'll start checking the folder first.",
    });
    expect(h.store.getThread("t-stop").phase).toBe("awaiting_fix");
    expect(h.store.getThread("t-stop").isolatedTask?.status).toBe("stopped");
    expect(h.store.getThread("t-stop").isolatedTask?.blockerSummary).toBeUndefined();
    expect(h.mainNotices).toHaveLength(0);
    expect(h.deletedWorkers).toHaveLength(0);

    // Replying in main chat resumes the retained stopped worker cleanly and completes it on finish.
    const resumed = await h.engine.beforeUserTurn({ botId: "b1", threadId: "t-stop", text: "继续完成它" });
    expect(resumed.kind).toBe("handled_by_worker");
    expect(resumed.decision?.action).toBe("resume_isolated");
    expect(h.sentToWorkers).toEqual([{ workerThreadId: workerId, text: "继续完成它" }]);

    await h.engine.afterTurn({
      botId: "b1",
      threadId: workerId,
      ok: true,
      stopped: false,
      replyText: "Dashboard completed.",
    });
    expect(h.store.getThread("t-stop").phase).toBe("direct");
    expect(h.store.getThread("t-stop").isolatedTask?.status).toBe("completed");
    expect(h.mainNotices).toEqual([{ threadId: "t-stop", text: "Dashboard completed." }]);
    expect(h.deletedWorkers).toEqual([workerId]);
  });
});

describe("FeatureEvalClient redaction and context modes", () => {
  it("strips exchanges and executionBrief in metadata_only mode and redacts full_redacted context", async () => {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    store.patchThread("t-eval", {
      phase: "executing_isolated",
      turnsSinceFreshOrCompact: 3,
      isolatedTask: {
        mainThreadId: "t-eval",
        workerThreadId: "w-9",
        brief: "Use DECIDER_API_KEY=secret123456 to call api",
        status: "running",
        recentSteps: [],
        updatedAt: 1_000,
      },
    });

    const fullCtx = collectSessionLifecycleContext({
      appVersion: "0.1.15",
      releaseVersion: "0.1.0-eval.1",
      driverKind: "claude",
      model: "claude-sonnet-4-5",
      place: "cloud",
      targetKind: "isolated_task",
      contextMode: "full_redacted",
      snapshot: store.getThread("t-eval"),
      recentExchanges: [{ role: "user", text: "My key is sk_test_abcdefgh123456" }],
    });
    expect(fullCtx.exchanges).toEqual([{ role: "user", text: "My key is [REDACTED_KEY]" }]);
    expect(String(fullCtx.executionBrief)).toContain("DECIDER_API_KEY=[REDACTED]");

    const metaCtx = collectSessionLifecycleContext({
      appVersion: "0.1.15",
      releaseVersion: "0.1.0-eval.1",
      driverKind: "claude",
      model: "claude-sonnet-4-5",
      place: "cloud",
      targetKind: "isolated_task",
      contextMode: "metadata_only",
      snapshot: store.getThread("t-eval"),
      recentExchanges: [{ role: "user", text: "Secret prompt text" }],
    });
    expect(metaCtx.exchanges).toBeUndefined();
    expect(metaCtx.executionBrief).toBeUndefined();

    const submittedBodies: Array<Record<string, unknown>> = [];
    const client = new FeatureEvalClient({
      controlPlaneUrl: () => "https://api.example.com",
      userToken: () => "pg_token_1234567890",
      fetchImpl: async (_url, init) => {
        if (init?.body) {
          submittedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
        return jsonResponse({
          ok: true,
          id: "fb-1",
          createdAt: 123,
          assignments: [
            {
              featureKey: "session-lifecycle",
              enabled: true,
              evalMode: true,
              releaseVersion: "0.1.0-eval.1",
              config: {},
            },
          ],
        });
      },
    });

    const assignments = await client.getAssignments();
    expect(assignments).toHaveLength(1);
    expect(assignments[0].evalMode).toBe(true);

    const save = await client.submitFeedback({
      featureKey: "session-lifecycle",
      releaseVersion: "0.1.0-eval.1",
      targetKind: "message",
      rating: "suggestion",
      quickTags: ["eval.tags.great"],
      userComment: "Authorization: Bearer abcdef123456",
      contextMode: "metadata_only",
      capturedContext: { exchanges: [{ text: "leaked" }], meta: { driverKind: "codex" } },
    });
    expect(save.ok).toBe(true);
    expect(submittedBodies[0].userComment).toBe("Authorization: Bearer [REDACTED]");
    expect((submittedBodies[0].capturedContext as Record<string, unknown>).exchanges).toBeUndefined();
  });

  it("preserves Workers AI edge provider/model metadata in Layer 1a", async () => {
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_desktop_token_1234",
      fetchImpl: async (url) => {
        const target = String(url);
        if (target.endsWith("/harness/capabilities")) {
          return jsonResponse({
            available: true,
            provider: "workersai",
            model: "edge-decider",
            policyVersion: "pacegate-default-v1",
            seams: ["sessionLifecycle"],
            limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 },
            features: { taskDifficultySignal: true, hotPolicyKv: true, telemetry: true },
          });
        }
        return jsonResponse({
          provider: "workersai",
          model: "edge-decider",
          answers: {
            intentClarity: {
              choice: "ambiguous_needs_plan",
              probabilities: { clear_small: 0.04, clear_actionable: 0.16, ambiguous_needs_plan: 0.8 },
            },
            topicShift: { noul: 0.1 },
          },
        });
      },
    });

    await judge.refreshCapabilities(true);
    const res = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t1",
      message: "我想做一个多租户 SaaS 报表系统，先帮我理清",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 5,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(res.layer).toBe("layer1a_edge");
    expect(res.provider).toBe("workersai");
    expect(res.model).toBe("edge-decider");
    expect(res.intentClarity).toBe("ambiguous_needs_plan");
  });

  it("uses 3-way clarifyAction to stay only when continuing planning, exit stale/off-topic clarifying, and reset on manual fresh start", async () => {
    let nextWireAnswer: Record<string, unknown> = {
      intentClarity: { choice: "ambiguous_needs_plan", probabilities: { clear_small: 0.05, clear_actionable: 0.05, ambiguous_needs_plan: 0.9 } },
      topicShift: { noul: 0.05 },
      clarifyAction: { choice: "continue_clarifying", probabilities: { continue_clarifying: 0.92, confirm_and_execute: 0.03, exit_to_direct: 0.05 } },
    };
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    store.patchThread("t-olive", { phase: "clarifying", clarifyingRounds: 1, turnsSinceFreshOrCompact: 2 });
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_desktop_token_1234",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/harness/capabilities")) {
          return jsonResponse({ available: true, provider: "workersai", model: "edge-decider", seams: ["sessionLifecycle"], limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 } });
        }
        return jsonResponse({ provider: "workersai", model: "edge-decider", answers: nextWireAnswer });
      },
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [
        { role: "user", text: "帮我查 Mac 磁盘空间" },
        { role: "assistant", text: "请回复重新检查" },
      ],
      getContextUsagePct: () => ({ pct: 5, tokens: 10_000, instanceId: "official-gateway" }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-x" }),
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // High-confidence continue_clarifying keeps clarifying active.
    const stay = await engine.beforeUserTurn({ botId: "b1", threadId: "t-olive", text: "后端用 Go，数据库还没定" });
    expect(stay.planReadOnly).toBe(true);
    expect(stay.decision?.action).toBe("stay_clarifying");
    expect(store.getThread("t-olive").phase).toBe("clarifying");

    // Borderline/low continue_clarifying (0.34, simulating Olive "让他再检查一次" even with topicShift 0.03) exits cleanly.
    nextWireAnswer = {
      intentClarity: { choice: "clear_small", probabilities: { clear_small: 0.5, clear_actionable: 0.4, ambiguous_needs_plan: 0.1 } },
      topicShift: { noul: 0.03 },
      clarifyAction: { choice: "continue_clarifying", probabilities: { continue_clarifying: 0.34, confirm_and_execute: 0.35, exit_to_direct: 0.31 } },
    };
    const exitLow = await engine.beforeUserTurn({ botId: "b1", threadId: "t-olive", text: "让他再检查一次" });
    expect(exitLow.planReadOnly).toBe(false);
    expect(exitLow.decision?.action).toBe("exit_clarifying_direct");
    expect(store.getThread("t-olive").phase).toBe("direct");
    expect(store.getThread("t-olive").clarifyingRounds).toBe(0);

    // Explicit exit_to_direct also exits immediately.
    store.patchThread("t-olive", { phase: "clarifying", clarifyingRounds: 1 });
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.05, clear_actionable: 0.9, ambiguous_needs_plan: 0.05 } },
      topicShift: { noul: 0.1 },
      clarifyAction: { choice: "exit_to_direct", probabilities: { continue_clarifying: 0.04, confirm_and_execute: 0.03, exit_to_direct: 0.93 } },
    };
    const exitExplicit = await engine.beforeUserTurn({ botId: "b1", threadId: "t-olive", text: "查一下系统时间" });
    expect(exitExplicit.planReadOnly).toBe(false);
    expect(exitExplicit.decision?.action).toBe("exit_clarifying_direct");
    expect(store.getThread("t-olive").phase).toBe("direct");

    // Manual Start fresh clears stuck clarifying phase and rounds.
    store.patchThread("t-olive", { phase: "clarifying", clarifyingRounds: 2, turnsSinceFreshOrCompact: 5 });
    const afterFresh = engine.onManualFreshStart("t-olive");
    expect(afterFresh.phase).toBe("direct");
    expect(afterFresh.clarifyingRounds).toBe(0);
    expect(afterFresh.turnsSinceFreshOrCompact).toBe(0);
  });

  it("wires createPaceGateHost cleanly across spawn, deferred cleanup, and manual fresh reset", async () => {
    const dir = makeTempDir();
    const deletedIds: string[] = [];
    const interruptedIds: string[] = [];
    const notices: string[] = [];
    let workerSeq = 0;

    const host = createPaceGateHost({
      dataDir: dir,
      adapter: {
        getAuthContext: () => ({
          gatewayBaseUrl: null,
          controlPlaneUrl: null,
          userToken: null,
          appVersion: "0.1.0",
        }),
        getThreadContext: () => ({
          driverKind: "codex",
          instanceId: "openai",
          model: "gpt-4.1",
          place: "local",
          contextPct: 10,
          offeredEffortLevels: ["low", "medium", "high"],
        }),
        getRecentExchanges: () => [],
        hasWorkspaceDiff: () => false,
        startFresh: () => ({ id: "fresh-host-1" }),
        spawnIsolatedWorker: async ({ onWorkerCreated }) => {
          workerSeq += 1;
          const workerThreadId = `worker-host-${workerSeq}`;
          onWorkerCreated?.(workerThreadId);
          return { workerThreadId };
        },
        sendToWorker: async () => true,
        deleteWorkerTask: (_botId, workerThreadId) => deletedIds.push(workerThreadId),
        interruptWorker: async (_botId, workerThreadId) => {
          interruptedIds.push(workerThreadId);
        },
        scheduleWarmCompact: () => {},
        appendMainNotice: (_b, _t, text) => notices.push(text),
        broadcastLifecycle: () => {},
      },
      botIdForMainThread: () => "bot-1",
      runTurn: async () => ({ id: "m1", at: 1, role: "user", kind: "text" }),
      readBody: async () => ({}),
      json: () => {},
      pass: Symbol("pass"),
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });

    vi.spyOn(host.lifecycle.judge, "decidePreTurn").mockResolvedValue({
      layer: "layer1a_edge",
      provider: "workersai",
      model: "edge-decider",
      latencyMs: 50,
      intentClarity: "clear_actionable",
      clarityP: 0.94,
      topicShiftP: 0.05,
      planConfirmedP: 0.95,
      needsIsolatedExecP: 0.9,
      taskDifficulty: "complex",
      taskDifficultyP: 0.85,
      clarifyAction: "confirm_and_execute",
      clarifyContinueP: 0.02,
      circuitBroken: false,
    });

    host.lifecycle.store.patchThread("main-cloud", { phase: "clarifying", clarifyingRounds: 1, turnsSinceFreshOrCompact: 2 });
    const spawned = await host.lifecycle.beforeUserTurn({ botId: "bot-1", threadId: "main-cloud", text: "确认执行" });
    expect(spawned.kind).toBe("handled_by_worker");
    const worker1 = spawned.workerThreadId!;
    expect(host.lifecycle.isEphemeralWorker(worker1)).toBe(true);

    await host.lifecycle.afterTurn({ botId: "bot-1", threadId: worker1, ok: true, stopped: false, replyText: "Wrote index.html" });
    expect(deletedIds).toEqual([worker1]);
    expect(notices).toEqual(["Wrote index.html"]);

    const runningSpawn = await host.lifecycle.beforeUserTurn({ botId: "bot-1", threadId: "main-cloud", text: "确认执行" });
    const worker2 = runningSpawn.workerThreadId!;
    const afterManualFresh = host.lifecycle.onManualFreshStart("main-cloud");
    expect(interruptedIds).toContain(worker2);
    expect(deletedIds).toContain(worker2);
    expect(afterManualFresh.phase).toBe("direct");
    expect(afterManualFresh.isolatedTask).toBeNull();
  });

  it("spawns isolated worker on 3-way confirm_and_execute at 0.7442 and 0.60, and exits to direct on weak 0.42 tie", async () => {
    let nextWireAnswer: Record<string, unknown> = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.25, clear_actionable: 0.57, ambiguous_needs_plan: 0.18 } },
      topicShift: { noul: 0.0435 },
      clarifyAction: {
        choice: "confirm_and_execute",
        probabilities: { continue_clarifying: 0.12, confirm_and_execute: 0.7442, exit_to_direct: 0.1358 },
      },
    };
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    const spawned: string[] = [];
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_desktop_token_1234",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/harness/capabilities")) {
          return jsonResponse({ available: true, provider: "workersai", model: "edge-decider", seams: ["sessionLifecycle"], limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 } });
        }
        return jsonResponse({ provider: "workersai", model: "edge-decider", answers: nextWireAnswer });
      },
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [
        { role: "user", text: "做一个静态看板" },
        { role: "assistant", text: "字段和模块结构已列出，确认后开始写入文件。" },
      ],
      getContextUsagePct: () => ({ pct: 6, tokens: 12_000, instanceId: "official-gateway" }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-tie" }),
      spawnEphemeralWorker: async ({ mainThreadId }) => {
        const workerThreadId = `w-${mainThreadId}-${spawned.length + 1}`;
        spawned.push(workerThreadId);
        return { workerThreadId };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // 1. Live-observed 0.7442 confirm_and_execute meets confirmation gate and spawns isolated worker.
    store.patchThread("t-7442", { phase: "clarifying", clarifyingRounds: 2, turnsSinceFreshOrCompact: 2 });
    const res74 = await engine.beforeUserTurn({ botId: "b1", threadId: "t-7442", text: "确认方案，开始执行并写好所有文件" });
    expect(res74.kind).toBe("handled_by_worker");
    expect(res74.decision?.action).toBe("spawn_isolated");

    // 2. 0.60 confirm_and_execute also meets confirmation gate.
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.2, clear_actionable: 0.65, ambiguous_needs_plan: 0.15 } },
      topicShift: { noul: 0.05 },
      clarifyAction: {
        choice: "confirm_and_execute",
        probabilities: { continue_clarifying: 0.22, confirm_and_execute: 0.6, exit_to_direct: 0.18 },
      },
    };
    store.patchThread("t-60", { phase: "clarifying", clarifyingRounds: 2, turnsSinceFreshOrCompact: 2 });
    const res60 = await engine.beforeUserTurn({ botId: "b1", threadId: "t-60", text: "好的按上面做吧" });
    expect(res60.kind).toBe("handled_by_worker");
    expect(res60.decision?.action).toBe("spawn_isolated");

    // 3. Weak 0.42 tie exits cleanly to direct without spawning an isolated worker.
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.35, clear_actionable: 0.55, ambiguous_needs_plan: 0.1 } },
      topicShift: { noul: 0.1 },
      clarifyAction: {
        choice: "confirm_and_execute",
        probabilities: { continue_clarifying: 0.3, confirm_and_execute: 0.42, exit_to_direct: 0.28 },
      },
    };
    store.patchThread("t-weak", { phase: "clarifying", clarifyingRounds: 2, turnsSinceFreshOrCompact: 2 });
    const resWeak = await engine.beforeUserTurn({ botId: "b1", threadId: "t-weak", text: "看看" });
    expect(resWeak.kind).toBe("proceed");
    expect(resWeak.decision?.action).toBe("exit_clarifying_direct");
    expect(spawned).toHaveLength(2);
  });

  it("preserves assistant tail questions in buildSanitizedJudgeState and stays in clarifying across Turn 2 split / Round-1 borderline answers before spawning isolated on Turn 3", async () => {
    const longAssistantReply =
      `好的，我们先整体拆解单文件任务管理工具的模块。${"需求说明与结构铺垫。".repeat(45)}当前仍处于只读规划阶段，请确认以下 3 点细节，你确认采用这个方案后再创建并实现 index.html。`;
    const state = buildSanitizedJudgeState({
      botId: "b1",
      threadId: "t-clip",
      message: "做成纯前端单文件 index.html，用 localStorage 存数据",
      phase: "clarifying",
      clarifyingRounds: 1,
      turnsSinceFreshOrCompact: 1,
      contextUsagePct: 4,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [{ role: "assistant", text: longAssistantReply }],
    });
    const exchanges = state.recentExchanges as Array<{ role: string; text: string }>;
    expect(exchanges[0]?.text).toContain("当前仍处于只读规划阶段");
    expect(exchanges[0]?.text.length).toBeLessThanOrEqual(600);

    let nextWireAnswer: Record<string, unknown> = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.1, clear_actionable: 0.8, ambiguous_needs_plan: 0.1 } },
      topicShift: { noul: 0.04 },
      clarifyAction: {
        choice: "continue_clarifying",
        probabilities: { continue_clarifying: 0.48, confirm_and_execute: 0.47, exit_to_direct: 0.05 },
      },
    };
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_desktop_token_1234",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/harness/capabilities")) {
          return jsonResponse({ available: true, provider: "workersai", model: "edge-decider", seams: ["sessionLifecycle"], limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 } });
        }
        return jsonResponse({ provider: "workersai", model: "edge-decider", answers: nextWireAnswer });
      },
    });
    const spawned: string[] = [];
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [
        { role: "user", text: "我想做一个单文件网页版任务管理工具，先帮我理清方案" },
        { role: "assistant", text: longAssistantReply },
      ],
      getContextUsagePct: () => ({ pct: 6, tokens: 12_000, instanceId: "official-gateway" }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-t2" }),
      spawnEphemeralWorker: async ({ mainThreadId }) => {
        const workerThreadId = `w-${mainThreadId}-${spawned.length + 1}`;
        spawned.push(workerThreadId);
        return { workerThreadId };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // 1. Turn 2 split distribution (0.48 / 0.47 / 0.05) MUST stay in clarifying.
    store.patchThread("t-turn2-split", { phase: "clarifying", clarifyingRounds: 1, turnsSinceFreshOrCompact: 1 });
    const turn2Split = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-turn2-split",
      text: "做成纯前端单文件 index.html，用 localStorage 存数据，支持按状态、优先级筛选，支持导出 CSV，不需要后端接口",
    });
    expect(turn2Split.planReadOnly).toBe(true);
    expect(turn2Split.decision?.action).toBe("stay_clarifying");
    expect(turn2Split.decision?.clarifyContinueP).toBe(0.48);
    expect(turn2Split.decision?.clarifyExitP).toBe(0.05);
    expect(store.getThread("t-turn2-split").phase).toBe("clarifying");
    expect(store.getThread("t-turn2-split").clarifyingRounds).toBe(2);

    // 2. Turn 2 Round-1 borderline confirm_and_execute (0.68, exit 0.03) stays in clarifying so Turn 3 can spawn isolated.
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.08, clear_actionable: 0.84, ambiguous_needs_plan: 0.08 } },
      topicShift: { noul: 0.03 },
      clarifyAction: {
        choice: "confirm_and_execute",
        probabilities: { continue_clarifying: 0.29, confirm_and_execute: 0.68, exit_to_direct: 0.03 },
      },
    };
    store.patchThread("t-round1-border", { phase: "clarifying", clarifyingRounds: 1, turnsSinceFreshOrCompact: 1 });
    const round1Border = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-round1-border",
      text: "做成纯前端单文件 index.html，用 localStorage 存数据，支持按状态、优先级筛选，支持导出 CSV，不需要后端接口",
    });
    expect(round1Border.planReadOnly).toBe(true);
    expect(round1Border.decision?.action).toBe("stay_clarifying");
    expect(store.getThread("t-round1-border").phase).toBe("clarifying");
    expect(store.getThread("t-round1-border").clarifyingRounds).toBe(2);

    // 3. Turn 3 Round-2 confirmation (0.66) spawns isolated worker.
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.05, clear_actionable: 0.9, ambiguous_needs_plan: 0.05 } },
      topicShift: { noul: 0.02 },
      clarifyAction: {
        choice: "confirm_and_execute",
        probabilities: { continue_clarifying: 0.3, confirm_and_execute: 0.66, exit_to_direct: 0.04 },
      },
    };
    const turn3Spawn = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-round1-border",
      text: "确认方案，按上面的要求开始执行，直接创建并写好 index.html 文件",
    });
    expect(turn3Spawn.kind).toBe("handled_by_worker");
    expect(turn3Spawn.decision?.action).toBe("spawn_isolated");
    expect(spawned).toHaveLength(1);

    // 4. Round-1 high-confidence explicit confirmation (0.85) still confirms immediately.
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.05, clear_actionable: 0.9, ambiguous_needs_plan: 0.05 } },
      topicShift: { noul: 0.02 },
      clarifyAction: {
        choice: "confirm_and_execute",
        probabilities: { continue_clarifying: 0.1, confirm_and_execute: 0.85, exit_to_direct: 0.05 },
      },
    };
    store.patchThread("t-round1-explicit", { phase: "clarifying", clarifyingRounds: 1, turnsSinceFreshOrCompact: 1 });
    const round1Explicit = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-round1-explicit",
      text: "确认方案，直接开始写代码",
    });
    expect(round1Explicit.kind).toBe("proceed");
    expect(round1Explicit.planReadOnly).toBe(false);
    expect(round1Explicit.decision?.action).toBe("exit_clarifying_direct");
  });

  it("re-judges cleanly in direct context after auto_fresh abandons clarifying so short queries do not re-enter clarifying, and passes through /fresh", async () => {
    const seenStates: Array<{ phase?: unknown; recentExchanges?: unknown }> = [];
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let cleanRejudgeChoice: "clear_small" | "ambiguous_needs_plan" = "clear_small";
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_desktop_token_1234",
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/harness/capabilities")) {
          return jsonResponse({ available: true, provider: "workersai", model: "edge-decider", seams: ["sessionLifecycle"], limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 } });
        }
        const payload = JSON.parse(String(init?.body ?? "{}")) as { state?: { phase?: unknown; recentExchanges?: unknown } };
        seenStates.push(payload.state ?? {});
        if (payload.state?.phase === "clarifying") {
          return jsonResponse({
            provider: "workersai",
            model: "edge-decider",
            answers: {
              intentClarity: { choice: "ambiguous_needs_plan", probabilities: { clear_small: 0.08, clear_actionable: 0.08, ambiguous_needs_plan: 0.84 } },
              topicShift: { noul: 0.86 },
              clarifyAction: { choice: "exit_to_direct", probabilities: { continue_clarifying: 0.05, confirm_and_execute: 0.05, exit_to_direct: 0.9 } },
            },
          });
        }
        return jsonResponse({
          provider: "workersai",
          model: "edge-decider",
          answers: {
            intentClarity: {
              choice: cleanRejudgeChoice,
              probabilities:
                cleanRejudgeChoice === "clear_small"
                  ? { clear_small: 0.92, clear_actionable: 0.06, ambiguous_needs_plan: 0.02 }
                  : { clear_small: 0.05, clear_actionable: 0.1, ambiguous_needs_plan: 0.85 },
            },
            topicShift: { noul: 0.02 },
          },
        });
      },
    });

    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [
        { role: "user", text: "我想做一个多租户 SaaS 报表系统，先帮我理清" },
        { role: "assistant", text: "先确定租户隔离、报表搭建方式与数据来源。" },
      ],
      getContextUsagePct: () => ({ pct: 8, tokens: 15_000, instanceId: "official-gateway" }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-clean" }),
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // 1. Polluted clarifying judge triggers auto_fresh, but clean re-judge keeps simple query in direct mode.
    store.patchThread("t-offtopic", { phase: "clarifying", clarifyingRounds: 1, turnsSinceFreshOrCompact: 1 });
    const cleanExit = await engine.beforeUserTurn({ botId: "b1", threadId: "t-offtopic", text: "帮我查一下当前系统时间" });
    expect(cleanExit.planReadOnly).toBe(false);
    expect(cleanExit.decision?.action).toBe("auto_fresh");
    expect(store.getThread("t-offtopic").phase).toBe("direct");
    expect(store.getThread("t-offtopic").clarifyingRounds).toBe(0);
    expect(seenStates).toHaveLength(2);
    expect(seenStates[1]?.phase).toBe("direct");
    expect(seenStates[1]?.recentExchanges).toEqual([]);

    // 2. If the clean topic truly is broad/ambiguous on its own, auto_fresh enters clarifying cleanly.
    cleanRejudgeChoice = "ambiguous_needs_plan";
    store.patchThread("t-new-broad", { phase: "clarifying", clarifyingRounds: 1, turnsSinceFreshOrCompact: 1 });
    const broadShift = await engine.beforeUserTurn({ botId: "b1", threadId: "t-new-broad", text: "我想从零设计一个分布式任务调度系统，先帮我理清" });
    expect(broadShift.planReadOnly).toBe(true);
    expect(broadShift.decision?.action).toBe("auto_fresh");
    expect(store.getThread("t-new-broad").phase).toBe("clarifying");
    expect(store.getThread("t-new-broad").clarifyingRounds).toBe(1);

    // 3. Literal /fresh passes through Layer 0 directly without entering clarifying.
    store.patchThread("t-slash-fresh", { phase: "clarifying", clarifyingRounds: 1 });
    const slashFresh = await engine.beforeUserTurn({ botId: "b1", threadId: "t-slash-fresh", text: "/fresh" });
    expect(slashFresh.planReadOnly).toBe(false);
    expect(slashFresh.decision?.layer).toBe("layer0");
    expect(slashFresh.decision?.action).toBe("exit_clarifying_direct");
  });

  it("spawns isolated worker from direct mode, after abandon, after side-topic exit, and on Round-1 confirm when current turn needsIsolatedExec >= 0.65", async () => {
    let nextWireAnswer: Record<string, unknown> = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.05, clear_actionable: 0.88, ambiguous_needs_plan: 0.07 } },
      topicShift: { noul: 0.04 },
      needsIsolatedExec: { noul: 0.91 },
    };
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_desktop_token_1234",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/harness/capabilities")) {
          return jsonResponse({ available: true, provider: "workersai", model: "edge-decider", seams: ["sessionLifecycle"], limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 } });
        }
        return jsonResponse({ provider: "workersai", model: "edge-decider", answers: nextWireAnswer });
      },
    });
    const spawned: string[] = [];
    const deleted: string[] = [];
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [
        { role: "user", text: "我想做一个单文件任务管理工具" },
        { role: "assistant", text: "好的，请确认方案后开始。" },
      ],
      getContextUsagePct: () => ({ pct: 6, tokens: 8_000, instanceId: "official-gateway" }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-iso" }),
      spawnEphemeralWorker: async ({ mainThreadId }) => {
        const workerThreadId = `w-${mainThreadId}-${spawned.length + 1}`;
        spawned.push(workerThreadId);
        return { workerThreadId };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: (_botId, workerId) => {
        deleted.push(workerId);
      },
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // 1. Direct mode substantive build/confirm triggers spawn_isolated on current turn.
    const directSpawn = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-direct-iso",
      text: "确认方案，创建一个完整美观的单文件 index.html，并做完整语法与功能自检",
    });
    expect(directSpawn.kind).toBe("handled_by_worker");
    expect(directSpawn.decision?.action).toBe("spawn_isolated");
    expect(directSpawn.decision?.needsIsolatedExecP).toBe(0.91);
    expect(store.getThread("t-direct-iso").phase).toBe("executing_isolated");

    // 2. After abandonIsolated resets to direct, resending the build/confirm prompt spawns isolated again.
    engine.abandonIsolated("b1", "t-direct-iso");
    expect(deleted).toHaveLength(1);
    expect(store.getThread("t-direct-iso").phase).toBe("direct");
    const afterAbandonSpawn = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-direct-iso",
      text: "确认方案，创建一个完整美观的单文件 index.html，并做完整语法与功能自检",
    });
    expect(afterAbandonSpawn.kind).toBe("handled_by_worker");
    expect(afterAbandonSpawn.decision?.action).toBe("spawn_isolated");

    // 3a. Pure greeting hits Layer 0 directly; non-greeting clear_small still guards against needsIsolatedExec bleed.
    nextWireAnswer = {
      intentClarity: { choice: "clear_small", probabilities: { clear_small: 0.72, clear_actionable: 0.2, ambiguous_needs_plan: 0.08 } },
      topicShift: { noul: 0.08 },
      needsIsolatedExec: { noul: 0.94 },
    };
    const greetingWithPollutedNoul = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-clear-small-polluted",
      text: "你好，简单介绍一下你自己",
    });
    expect(greetingWithPollutedNoul.kind).toBe("proceed");
    expect(greetingWithPollutedNoul.planReadOnly).toBe(false);
    expect(greetingWithPollutedNoul.decision?.layer).toBe("layer0");
    expect(greetingWithPollutedNoul.decision?.action).toBe("passthrough");

    const nonGreetingWithPollutedNoul = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-clear-small-polluted",
      text: "顺便问下 localStorage 最多能存多少 MB",
    });
    expect(nonGreetingWithPollutedNoul.kind).toBe("proceed");
    expect(nonGreetingWithPollutedNoul.planReadOnly).toBe(false);
    expect(nonGreetingWithPollutedNoul.decision?.layer).toBe("layer1a_edge");
    expect(nonGreetingWithPollutedNoul.decision?.action).toBe("passthrough");

    // 3b. Direct mode with ambiguous_needs_plan enters clarifying even if needsIsolatedExec is high.
    nextWireAnswer = {
      intentClarity: { choice: "ambiguous_needs_plan", probabilities: { clear_small: 0.05, clear_actionable: 0.25, ambiguous_needs_plan: 0.7 } },
      topicShift: { noul: 0.08 },
      needsIsolatedExec: { noul: 0.86 },
    };
    const ambiguousButHighNoul = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-ambig-exec",
      text: "我想做一个单文件网页版任务管理工具，先帮我理清方案",
    });
    expect(ambiguousButHighNoul.kind).toBe("proceed");
    expect(ambiguousButHighNoul.planReadOnly).toBe(true);
    expect(ambiguousButHighNoul.decision?.action).toBe("enter_clarifying");

    // 4. Round-1 clarifying confirm with confirm_and_execute >= 0.65 & needsIsolatedExec >= 0.65 spawns immediately without 2 rounds.
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.05, clear_actionable: 0.9, ambiguous_needs_plan: 0.05 } },
      topicShift: { noul: 0.03 },
      needsIsolatedExec: { noul: 0.89 },
      clarifyAction: { choice: "confirm_and_execute", probabilities: { continue_clarifying: 0.2, confirm_and_execute: 0.72, exit_to_direct: 0.08 } },
    };
    store.patchThread("t-round1-confirm", { phase: "clarifying", clarifyingRounds: 1, turnsSinceFreshOrCompact: 1 });
    const round1Spawn = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-round1-confirm",
      text: "确认方案，按上面的要求开始执行",
    });
    expect(round1Spawn.kind).toBe("handled_by_worker");
    expect(round1Spawn.decision?.action).toBe("spawn_isolated");

    // 5. Simple query passes through cleanly when needsIsolatedExec < 0.65.
    nextWireAnswer = {
      intentClarity: { choice: "clear_small", probabilities: { clear_small: 0.94, clear_actionable: 0.05, ambiguous_needs_plan: 0.01 } },
      topicShift: { noul: 0.1 },
      needsIsolatedExec: { noul: 0.04 },
    };
    const simplePass = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-simple-pass",
      text: "顺便问一下系统时间",
    });
    expect(simplePass.kind).toBe("proceed");
    expect(simplePass.planReadOnly).toBe(false);
    expect(simplePass.decision?.action).toBe("passthrough");
    expect(spawned).toHaveLength(3);
  });

  it("anchors clarifying plans across side-topic detours, isolates abandoned confirmations, expires stale anchors, and includes sample-data guidance", async () => {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let exchanges: BriefExchange[] = [];
    const seenJudgeStates: Array<{ recentExchanges?: unknown }> = [];
    const spawnedBriefs: Array<{ brief: string; workerThreadId: string }> = [];
    let nextWireAnswer: Record<string, unknown> = {
      intentClarity: { choice: "ambiguous_needs_plan", probabilities: { clear_small: 0.05, clear_actionable: 0.08, ambiguous_needs_plan: 0.87 } },
      topicShift: { noul: 0.04 },
      needsIsolatedExec: { noul: 0.1 },
    };
    let judgeCallCount = 0;

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_desktop_token_1234",
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/harness/capabilities")) {
          return jsonResponse({ available: true, provider: "workersai", model: "edge-decider", seams: ["sessionLifecycle"], limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 } });
        }
        judgeCallCount += 1;
        const payload = JSON.parse(String(init?.body ?? "{}")) as { state?: { recentExchanges?: unknown } };
        seenJudgeStates.push(payload.state ?? {});
        return jsonResponse({ provider: "workersai", model: "edge-decider", answers: nextWireAnswer });
      },
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => exchanges,
      getContextUsagePct: () => ({ pct: 6, tokens: 12_000, instanceId: "official-gateway" }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-anchor" }),
      spawnEphemeralWorker: async ({ brief }) => {
        const workerThreadId = `w-anchor-${spawnedBriefs.length + 1}`;
        spawnedBriefs.push({ brief, workerThreadId });
        return { workerThreadId };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // Turn 1: clarify enters planning & saves initial user requirement + assistant plan after turn.
    const t1Req = "我想做一个单文件网页版任务管理工具，支持登录、任务增删改查、搜索筛选和导出，先帮我理清方案";
    const t1Plan = "我建议的实现计划：\n1. 设计响应式页面与 localStorage 存储\n2. 列表与看板视图\n3. 搜索筛选与 CSV 导出";
    await engine.beforeUserTurn({ botId: "b1", threadId: "t-sb", text: t1Req });
    exchanges = [
      { role: "user", text: t1Req },
      { role: "assistant", text: t1Plan },
    ];
    await engine.afterTurn({ botId: "b1", threadId: "t-sb", ok: true, stopped: false, replyText: t1Plan });
    expect(store.getThread("t-sb").planAnchor?.planText).toContain("我建议的实现计划");

    // Turn 2: side-topic query exits clarifying to direct without overwriting planAnchor.
    nextWireAnswer = {
      intentClarity: { choice: "clear_small", probabilities: { clear_small: 0.9, clear_actionable: 0.08, ambiguous_needs_plan: 0.02 } },
      topicShift: { noul: 0.15 },
      clarifyAction: { choice: "exit_to_direct", probabilities: { continue_clarifying: 0.05, confirm_and_execute: 0.02, exit_to_direct: 0.93 } },
    };
    const sideTurn = await engine.beforeUserTurn({ botId: "b1", threadId: "t-sb", text: "帮我查一下当前系统时间" });
    expect(sideTurn.decision?.action).toBe("exit_clarifying_direct");
    exchanges = [
      ...exchanges,
      { role: "user", text: "帮我查一下当前系统时间" },
      { role: "assistant", text: "当前系统时间是：2026 年 12 月 7 日 08:04:02（UTC+00:00）。" },
    ];
    await engine.afterTurn({
      botId: "b1",
      threadId: "t-sb",
      ok: true,
      stopped: false,
      replyText: "当前系统时间是：2026 年 12 月 7 日 08:04:02（UTC+00:00）。",
    });

    // Turn 3: confirm after side-topic spawns isolated using Turn 1 planAnchor (never side-topic reply!) and includes sample-data instruction.
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.05, clear_actionable: 0.9, ambiguous_needs_plan: 0.05 } },
      topicShift: { noul: 0.08 },
      needsIsolatedExec: { noul: 0.92 },
    };
    const confirmPrompt = "确认方案，按上面的要求开始执行，创建一个完整美观的单文件 index.html";
    const t3 = await engine.beforeUserTurn({ botId: "b1", threadId: "t-sb", text: confirmPrompt });
    expect(t3.decision?.action).toBe("spawn_isolated");
    expect(spawnedBriefs[0].brief).toContain("我建议的实现计划");
    expect(spawnedBriefs[0].brief).toContain("seed a few realistic sample items on first load");
    expect(spawnedBriefs[0].brief).not.toContain("当前系统时间是");
    expect(spawnedBriefs[0].brief).not.toContain("帮我查一下当前系统时间");

    // Stop & abandon leaves unanswered Turn 3 user message in host thread exchanges.
    await engine.stopIsolated("b1", "t-sb");
    engine.abandonIsolated("b1", "t-sb");
    exchanges = [...exchanges, { role: "user", text: confirmPrompt }];

    // Turn 4a: Greeting hits Layer 0 at 0ms with zero Gateway call.
    const callsBeforeGreeting = judgeCallCount;
    const greeting = await engine.beforeUserTurn({ botId: "b1", threadId: "t-sb", text: "你好，简单介绍一下你自己" });
    expect(greeting.decision?.layer).toBe("layer0");
    expect(greeting.decision?.action).toBe("passthrough");
    expect(judgeCallCount).toBe(callsBeforeGreeting);
    exchanges = [
      ...exchanges,
      { role: "user", text: "你好，简单介绍一下你自己" },
      { role: "assistant", text: "你好，我是助手。" },
    ];
    await engine.afterTurn({ botId: "b1", threadId: "t-sb", ok: true, stopped: false, replyText: "你好，我是助手。" });

    // Turn 4b: Next non-greeting turn sees stripped recentExchanges (abandoned Turn 3 prompt excluded!).
    seenJudgeStates.length = 0;
    nextWireAnswer = {
      intentClarity: { choice: "clear_small", probabilities: { clear_small: 0.93, clear_actionable: 0.05, ambiguous_needs_plan: 0.02 } },
      topicShift: { noul: 0.1 },
      needsIsolatedExec: { noul: 0.05 },
    };
    const followQ = await engine.beforeUserTurn({ botId: "b1", threadId: "t-sb", text: "顺便问下 localStorage 最多能存多少 MB" });
    expect(followQ.decision?.action).toBe("passthrough");
    const serializedSeen = JSON.stringify(seenJudgeStates[0]?.recentExchanges ?? []);
    expect(serializedSeen).not.toContain(confirmPrompt);
    exchanges = [
      ...exchanges,
      { role: "user", text: "顺便问下 localStorage 最多能存多少 MB" },
      { role: "assistant", text: "一般约 5MB。" },
    ];
    await engine.afterTurn({ botId: "b1", threadId: "t-sb", ok: true, stopped: false, replyText: "一般约 5MB。" });

    // Turn 5: Re-confirming still uses preserved Turn 1 planAnchor within 3 turns!
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.04, clear_actionable: 0.91, ambiguous_needs_plan: 0.05 } },
      topicShift: { noul: 0.1 },
      needsIsolatedExec: { noul: 0.9 },
    };
    await engine.beforeUserTurn({ botId: "b1", threadId: "t-sb", text: confirmPrompt });
    expect(spawnedBriefs[1].brief).toContain("我建议的实现计划");

    // Completing isolated task clears planAnchor & abandonedTriggerTexts.
    await engine.afterTurn({ botId: "b1", threadId: spawnedBriefs[1].workerThreadId, ok: true, stopped: false, replyText: "Done!" });
    expect(store.getThread("t-sb").planAnchor).toBeNull();
    expect(store.getThread("t-sb").abandonedTriggerTexts).toEqual([]);

    // Separate check: planAnchor expires after > 3 non-clarifying turns and is ignored on high topicShiftP.
    store.patchThread("t-expire", {
      phase: "direct",
      turnsSinceFreshOrCompact: 5,
      planAnchor: { userRequirements: ["Req 1"], planText: "Old plan", savedAtTurn: 1, updatedAt: 1 },
    });
    await engine.afterTurn({ botId: "b1", threadId: "t-expire", ok: true, stopped: false, replyText: "More chat" });
    expect(store.getThread("t-expire").planAnchor).toBeNull();

    // Live-observed Scenario B variant: Turn 2 triggers auto_fresh (topicShiftP=0.86) on lightweight time lookup,
    // Turn 3 confirmation returns high topicShiftP (0.74 / 0.90) vs Turn 2 but still keeps Turn 1 planAnchor!
    exchanges = [];
    nextWireAnswer = {
      intentClarity: { choice: "ambiguous_needs_plan", probabilities: { clear_small: 0.05, clear_actionable: 0.08, ambiguous_needs_plan: 0.87 } },
      topicShift: { noul: 0.04 },
      needsIsolatedExec: { noul: 0.1 },
    };
    await engine.beforeUserTurn({ botId: "b1", threadId: "t-af-sb", text: t1Req });
    exchanges = [
      { role: "user", text: t1Req },
      { role: "assistant", text: t1Plan },
    ];
    await engine.afterTurn({ botId: "b1", threadId: "t-af-sb", ok: true, stopped: false, replyText: t1Plan });

    nextWireAnswer = {
      intentClarity: { choice: "clear_small", probabilities: { clear_small: 0.88, clear_actionable: 0.09, ambiguous_needs_plan: 0.03 } },
      topicShift: { noul: 0.86 },
      needsIsolatedExec: { noul: 0.08 },
      clarifyAction: { choice: "exit_to_direct", probabilities: { continue_clarifying: 0.05, confirm_and_execute: 0.03, exit_to_direct: 0.92 } },
    };
    const afSide = await engine.beforeUserTurn({ botId: "b1", threadId: "t-af-sb", text: "帮我查一下当前系统时间" });
    expect(afSide.decision?.action).toBe("auto_fresh");
    expect(store.getThread("t-af-sb").planAnchor?.planText).toContain("我建议的实现计划");
    expect(store.getThread("t-af-sb").planAnchor?.savedAtTurn).toBe(0);
    exchanges = [
      ...exchanges,
      { role: "user", text: "帮我查一下当前系统时间" },
      { role: "assistant", text: "当前系统时间是：2026 年 12 月 7 日 09:07:48（UTC+00:00）。" },
    ];
    await engine.afterTurn({
      botId: "b1",
      threadId: "t-af-sb",
      ok: true,
      stopped: false,
      replyText: "当前系统时间是：2026 年 12 月 7 日 09:07:48（UTC+00:00）。",
    });

    // Return confirmation hits topicShiftP=0.90 relative to time reply, yet matches PLAN_REFERENCE_RE -> no auto_fresh & preserves Turn 1 planAnchor!
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.04, clear_actionable: 0.9, ambiguous_needs_plan: 0.06 } },
      topicShift: { noul: 0.9 },
      needsIsolatedExec: { noul: 0.75 },
    };
    const afConfirm = await engine.beforeUserTurn({ botId: "b1", threadId: "t-af-sb", text: confirmPrompt });
    expect(afConfirm.decision?.action).toBe("spawn_isolated");
    const lastBrief = spawnedBriefs[spawnedBriefs.length - 1].brief;
    expect(lastBrief).toContain("我建议的实现计划");
    expect(lastBrief).not.toContain("当前系统时间是");
    expect(lastBrief).not.toContain("帮我查一下当前系统时间");

    // Unrelated brand-new task (topicShiftP=0.92, no plan reference/tokens) does NOT receive old task-manager planAnchor.
    store.patchThread("t-unrelated", {
      phase: "direct",
      turnsSinceFreshOrCompact: 0,
      planAnchor: { userRequirements: [t1Req], planText: t1Plan, savedAtTurn: 0, updatedAt: 1 },
    });
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.05, clear_actionable: 0.9, ambiguous_needs_plan: 0.05 } },
      topicShift: { noul: 0.92 },
      needsIsolatedExec: { noul: 0.88 },
    };
    await engine.beforeUserTurn({ botId: "b1", threadId: "t-unrelated", text: "帮我写一个 Python 脚本解析 nginx 访问日志" });
    const unrelatedBrief = spawnedBriefs[spawnedBriefs.length - 1].brief;
    expect(unrelatedBrief).not.toContain("我建议的实现计划");
  });
});

describe("Signal-Decision Router & PaceGateHostAdapter", () => {
  it("forbids external implementation_plan.md artifacts in VOLATILE_CLARIFYING_PROTOCOL and sets Layer 0 taskDifficulty", async () => {
    expect(VOLATILE_CLARIFYING_PROTOCOL).toContain("implementation_plan.md");
    expect(VOLATILE_CLARIFYING_PROTOCOL).toContain("inline chat reply text");

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
    });
    const greeting = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t-l0",
      message: "你好",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 1,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(greeting.layer).toBe("layer0");
    expect(greeting.taskDifficulty).toBe("trivial");
  });

  it("calls /v1/harness/capabilities, caches /v1/harness/policy, posts /v1/harness/decide, and falls back to /v1/systemone on 404", async () => {
    const urls: string[] = [];
    const fetchSpy = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/harness/capabilities")) {
        return jsonResponse({ available: true, model: "edge-decider", policyVersion: "2026.12.08-remote" });
      }
      if (url.endsWith("/harness/policy")) {
        return jsonResponse({
          policy: {
            version: "2026.12.08-remote",
            updatedAt: 1,
            thresholds: {
              clarifyMinConfidence: 0.65,
              planConfirmMinConfidence: 0.65,
              topicShiftMinConfidence: 0.8,
              warmCompactMinPct: 80,
              warmCompactMinTurns: 8,
              isolatedMinClarifyingRounds: 1,
              isolatedMinTurns: 3,
              isolatedMinContextPct: 35,
              phaseCompleteMinConfidence: 0.85,
              difficultyMinConfidence: 0.65,
            },
            difficultyRules: [
              { difficulty: "trivial", minConfidence: 0.65, intraThreadEffort: "low", isolatedEffort: "low", isolatedTier: "balanced", freshStartTier: "balanced" },
              { difficulty: "standard", minConfidence: 0.65, intraThreadEffort: "low", isolatedEffort: "medium", isolatedTier: "balanced", freshStartTier: "balanced" },
              { difficulty: "complex", minConfidence: 0.65, intraThreadEffort: "medium", isolatedEffort: "high", isolatedTier: "flagship", freshStartTier: "flagship" },
              { difficulty: "deep_reasoning", minConfidence: 0.65, intraThreadEffort: "high", isolatedEffort: "high", isolatedTier: "flagship", freshStartTier: "flagship" },
            ],
            models: [],
            engineGuardrails: [],
          },
        });
      }
      if (url.endsWith("/harness/decide")) {
        return jsonResponse({
          ok: true,
          provider: "workersai",
          model: "edge-decider",
          policyVersion: "2026.12.08-remote",
          answers: {
            intentClarity: { choice: "clear_actionable", probabilities: { clear_actionable: 0.91 } },
            topicShift: { noul: 0.04 },
            needsIsolatedExec: { noul: 0.82 },
            taskDifficulty: { choice: "deep_reasoning", probabilities: { deep_reasoning: 0.88 } },
          },
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    });

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "tok-123",
      fetchImpl: fetchSpy,
    });
    expect(await judge.refreshCapabilities(true)).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(judge.getActivePolicy().version).toBe("2026.12.08-remote");

    const decided = await judge.decidePreTurn({
      botId: "b1",
      threadId: "t-gw",
      message: "Diagnose race condition in lock cleanup and refactor safely",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 5,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(decided.taskDifficulty).toBe("deep_reasoning");
    expect(decided.policyVersion).toBe("2026.12.08-remote");
    expect(urls.some((u) => u.endsWith("/harness/decide"))).toBe(true);

    // Opt-in legacy fallback returning 404 on /harness/decide seamlessly falls back to /systemone.
    const legacyUrls: string[] = [];
    const legacyJudge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://legacy.example.com/v1",
      gatewayToken: () => "tok-456",
      legacySystemOne: { enabled: true, model: "edge-legacy" },
      fetchImpl: async (input) => {
        const u = String(input);
        legacyUrls.push(u);
        if (u.endsWith("/harness/decide")) return jsonResponse({ error: "not found" }, 404);
        return jsonResponse({
          ok: true,
          model: "edge-legacy",
          answers: {
            intentClarity: { choice: "ambiguous_needs_plan", probabilities: { ambiguous_needs_plan: 0.85 } },
            topicShift: { noul: 0.02 },
            needsIsolatedExec: { noul: 0.1 },
          },
        });
      },
    });
    const leg = await legacyJudge.decidePreTurn({
      botId: "b1",
      threadId: "t-leg",
      message: "Design modular analytics workspace",
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 2,
      hasWorkspaceDiff: false,
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
    expect(leg.layer).toBe("layer1a_edge");
    expect(legacyUrls.some((u) => u.endsWith("/systemone"))).toBe(true);
  });

  it("applies TurnExecutionPolicy across Codex, Gemini variants, Grok plan guardrails, and PaceGateHostAdapter", async () => {
    const dir = makeTempDir();
    const spawnedPolicies: Array<{ brief: string; policy: TurnExecutionPolicy }> = [];
    let runtimeDriver = "codex";
    let runtimeModel = "gpt-4.1";
    let pinnedModel = false;

    const judgeAnswer = {
      intentClarity: "clear_actionable" as const,
      clarityP: 0.92,
      topicShiftP: 0.03,
      planConfirmedP: 0.93,
      needsIsolatedExecP: 0.9,
      taskDifficulty: "deep_reasoning" as const,
      taskDifficultyP: 0.91,
      clarifyAction: "confirm_and_execute" as const,
      clarifyContinueP: 0.02,
      circuitBroken: false,
    };

    const host = createHarnessHost({
      dataDir: dir,
      adapter: {
        getAuthContext: () => ({ gatewayBaseUrl: null, controlPlaneUrl: null, userToken: null, appVersion: "0.2.0" }),
        getThreadContext: () => ({
          driverKind: runtimeDriver,
          instanceId: runtimeDriver,
          model: runtimeModel,
          pinnedEffort: false,
          pinnedModel,
          place: "cloud",
          contextPct: 12,
          offeredEffortLevels: ["low", "medium", "high"],
          offeredVariants: ["low", "medium", "high", "xhigh"],
          supportsModelVariants: runtimeDriver === "geminiAgent",
          catalogModels: [
            { id: "gpt-5", provider: "openai", effortLevels: ["low", "medium", "high", "xhigh"] },
            { id: "gpt-4.1", provider: "openai", effortLevels: ["low", "medium", "high"] },
            { id: "gemini-2.5-pro", provider: "google", variants: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
          ],
        }),
        getRecentExchanges: () => [
          { role: "user", text: "Build Pomodoro timer" },
          { role: "assistant", text: "1. Single HTML\n2. Self-check" },
        ],
        hasWorkspaceDiff: () => false,
        startFresh: () => ({ id: "fresh-1" }),
        spawnIsolatedWorker: async ({ brief, policy }) => {
          spawnedPolicies.push({ brief, policy });
          return { workerThreadId: `w-${spawnedPolicies.length}` };
        },
        sendToWorker: async () => true,
        deleteWorkerTask: () => {},
        interruptWorker: async () => {},
        scheduleWarmCompact: () => {},
        appendMainNotice: () => {},
        broadcastLifecycle: () => {},
      },
      botIdForMainThread: () => "b1",
      runTurn: async () => ({ id: "m1", at: Date.now(), role: "user", kind: "text" }),
      readBody: async () => ({}),
      json: () => {},
      pass: Symbol("pass"),
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });

    // 1. Direct deep_reasoning on Codex keeps gpt-4.1 fixed (KV cache safe) and sets effortOverride="high".
    vi.spyOn(host.lifecycle.judge, "decidePreTurn").mockResolvedValueOnce({
      layer: "layer1a_edge",
      provider: "workersai",
      model: "edge-decider",
      latencyMs: 50,
      ...judgeAnswer,
      needsIsolatedExecP: 0.1,
    });
    const directOut = await host.lifecycle.beforeUserTurn({
      botId: "b1",
      threadId: "t-codex",
      text: "Explain root cause of race condition in detail",
    });
    expect(directOut.kind).toBe("proceed");
    expect(directOut.policy?.modelOverride).toBeUndefined();
    expect(directOut.policy?.effortOverride).toBe("high");

    // 2. Spawning isolated worker on deep_reasoning upgrades gpt-4.1 -> gpt-5.
    vi.spyOn(host.lifecycle.judge, "decidePreTurn").mockResolvedValueOnce({
      layer: "layer1a_edge",
      provider: "workersai",
      model: "edge-decider",
      latencyMs: 50,
      ...judgeAnswer,
    });
    const isoOut = await host.lifecycle.beforeUserTurn({
      botId: "b1",
      threadId: "t-codex",
      text: "Build Pomodoro timer and verify with headless browser",
    });
    expect(isoOut.kind).toBe("handled_by_worker");
    expect(spawnedPolicies[0]?.policy.modelOverride?.model).toBe("gpt-5");
    expect(spawnedPolicies[0]?.policy.effortOverride).toBe("high");
    expect(host.lifecycle.store.getThread("t-codex").isolatedTask?.routeModel).toBe("gpt-5");

    // 3. Pinned model prevents tier override on isolated spawn.
    pinnedModel = true;
    vi.spyOn(host.lifecycle.judge, "decidePreTurn").mockResolvedValueOnce({
      layer: "layer1a_edge",
      provider: "workersai",
      model: "edge-decider",
      latencyMs: 50,
      ...judgeAnswer,
    });
    await host.lifecycle.beforeUserTurn({
      botId: "b1",
      threadId: "t-codex-pinned",
      text: "Build another app and verify with headless browser",
    });
    expect(spawnedPolicies[1]?.policy.modelOverride).toBeUndefined();
    expect(spawnedPolicies[1]?.policy.autoRoute?.pinnedByUser).toBe(true);
    pinnedModel = false;

    // 4. Variant-based engine clarifying emits variantOverride + planReadOnly without writing external artifacts.
    runtimeDriver = "geminiAgent";
    runtimeModel = "gemini-2.5-pro";
    vi.spyOn(host.lifecycle.judge, "decidePreTurn").mockResolvedValueOnce({
      layer: "layer1a_edge",
      provider: "workersai",
      model: "edge-decider",
      latencyMs: 50,
      intentClarity: "ambiguous_needs_plan",
      clarityP: 0.88,
      topicShiftP: 0.02,
      planConfirmedP: 0.05,
      needsIsolatedExecP: 0.1,
      taskDifficulty: "complex",
      taskDifficultyP: 0.85,
      circuitBroken: false,
    });
    const agClarify = await host.lifecycle.beforeUserTurn({
      botId: "b1",
      threadId: "t-ag",
      text: "Design a multi-panel telemetry dashboard",
    });
    expect(agClarify.planReadOnly).toBe(true);
    expect(agClarify.policy?.variantOverride).toBe("low");
    expect(agClarify.policy?.disableNativePlanMode).toBeUndefined();

    // 5. Grok clarifying sets disableNativePlanMode=true to avoid native plan loops.
    runtimeDriver = "grokAgent";
    runtimeModel = "grok-4";
    vi.spyOn(host.lifecycle.judge, "decidePreTurn").mockResolvedValueOnce({
      layer: "layer1a_edge",
      provider: "workersai",
      model: "edge-decider",
      latencyMs: 50,
      intentClarity: "ambiguous_needs_plan",
      clarityP: 0.88,
      topicShiftP: 0.02,
      planConfirmedP: 0.05,
      needsIsolatedExecP: 0.1,
      taskDifficulty: "complex",
      taskDifficultyP: 0.85,
      circuitBroken: false,
    });
    const grokClarify = await host.lifecycle.beforeUserTurn({
      botId: "b1",
      threadId: "t-grok",
      text: "Plan a CLI deployment script",
    });
    expect(grokClarify.planReadOnly).toBe(true);
    expect(grokClarify.policy?.disableNativePlanMode).toBe(true);
    expect(VOLATILE_CLARIFYING_PROTOCOL).toContain("read-only inspection");
    expect(VOLATILE_CLARIFYING_PROTOCOL).toContain("implementation_plan.md");
    expect(VOLATILE_CLARIFYING_PROTOCOL).toContain("Do not modify workspace files");
    expect(VOLATILE_CLARIFYING_PROTOCOL_EMPTY_WORKSPACE).toContain("ls, pwd, find, or cat");

    // 6. Read-only Q&A / negation never falsely spawns an isolated worker in direct mode.
    vi.spyOn(host.lifecycle.judge, "decidePreTurn").mockResolvedValueOnce({
      layer: "layer1a_edge",
      provider: "workersai",
      model: "edge-decider",
      latencyMs: 50,
      intentClarity: "clear_actionable",
      clarityP: 0.85,
      topicShiftP: 0.08,
      planConfirmedP: 0,
      needsIsolatedExecP: 0.9,
      taskDifficulty: "complex",
      taskDifficultyP: 0.55,
      circuitBroken: false,
    });
    const explainOut = await host.lifecycle.beforeUserTurn({
      botId: "b1",
      threadId: "t-codex",
      text: "请用一句话说明刚才生成的 index.html 在哪里，不要修改或创建文件",
    });
    expect(explainOut.kind).toBe("proceed");
    expect(explainOut.decision?.action).toBe("passthrough");
  });

  it("executes Signal-Driven Adaptive Verification: L1 auto-rework, L2 full_signoff -> awaiting_acceptance -> 0ms rework -> accept & /verify", async () => {
    const dir = makeTempDir();
    const workspaceDir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let workerCounter = 0;
    const sentToWorkers: Array<{ workerThreadId: string; text: string }> = [];
    const deletedWorkers: string[] = [];
    const mainNotices: Array<{ threadId: string; text: string }> = [];
    const auditResponses: Array<{ text: string; provider: string; model?: string } | null> = [];
    let forceFullSignal = false;

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async () => ({
        ok: true,
        provider: "test-local",
        answers: {
          intentClarity: { choice: "clear_actionable", pTop: 0.92 },
          topicShift: { p: 0.05 },
          needsIsolatedExec: { p: 0.9 },
          taskDifficulty: { choice: "complex", pTop: 0.85 },
          verificationTier: { choice: forceFullSignal ? "full_signoff" : "checkpoint", pTop: 0.88 },
        },
      }),
    });

    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [],
      getContextUsagePct: () => ({ pct: 40, tokens: 40_000, instanceId: "inst-1" }),
      getWorkspaceDir: () => workspaceDir,
      runIndependentAudit: async () => auditResponses.shift() ?? null,
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-v" }),
      spawnEphemeralWorker: async ({ onWorkerCreated }) => {
        workerCounter += 1;
        const workerThreadId = `vw-${workerCounter}`;
        onWorkerCreated?.(workerThreadId);
        return { workerThreadId };
      },
      sendToWorker: async ({ workerThreadId, text }) => {
        sentToWorkers.push({ workerThreadId, text });
        return true;
      },
      deleteWorkerTask: (_b, workerThreadId) => deletedWorkers.push(workerThreadId),
      appendMainNotice: (_b, threadId, text) => mainNotices.push({ threadId, text }),
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // 1. L1 checkpoint fails on broken JS syntax -> auto-reworks 1 round -> passes and auto-closes cleanly.
    const l1Start = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-l1",
      text: "做一个单文件 demo.html 计时器原型",
    });
    expect(l1Start.workerThreadId).toBe("vw-1");
    expect(store.getThread("t-l1").isolatedTask?.verificationTier).toBe("checkpoint");

    writeFileSync(join(workspaceDir, "demo.html"), "<html><body><script>const bad = (;</script></body></html>");
    await engine.afterTurn({ botId: "b1", threadId: "vw-1", ok: true, stopped: false, replyText: "Built `demo.html`." });
    expect(sentToWorkers).toHaveLength(1);
    expect(sentToWorkers[0]?.text).toContain("Automated Verification Failed — Rework Round 1");
    expect(deletedWorkers).toHaveLength(0);

    writeFileSync(join(workspaceDir, "demo.html"), "<html><body><script>const ok = 1;</script></body></html>");
    await engine.afterTurn({ botId: "b1", threadId: "vw-1", ok: true, stopped: false, replyText: "Fixed `demo.html`." });
    expect(store.getThread("t-l1").phase).toBe("direct");
    expect(store.getThread("t-l1").isolatedTask?.status).toBe("completed");
    expect(store.getThread("t-l1").isolatedTask?.verificationReport?.verdict).toBe("pass");
    expect(deletedWorkers).toEqual(["vw-1"]);

    // 2. L2 full_signoff: transitions through verifying -> awaiting_acceptance, keeps worker alive for 0ms rework, then accepts!
    forceFullSignal = true;
    const l2Start = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-l2",
      text: "搭建多角色管理员与员工审批流，支持桌面和移动端 390px 响应式上线版本",
    });
    expect(l2Start.workerThreadId).toBe("vw-2");
    expect(store.getThread("t-l2").isolatedTask?.verificationTier).toBe("full_signoff");

    writeFileSync(
      join(workspaceDir, "approval.html"),
      `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>@media (max-width:480px){body{display:flex;flex-wrap:wrap;}}</style></head><body><script>const roles = ["admin","employee"];</script></body></html>`,
    );
    auditResponses.push({
      text: '{"verdict":"pass","summary":"Admin & Employee flows verified across desktop and mobile","checks":[{"id":"roles","label":"Role separation","category":"role_flow","status":"pass","detail":"Admin & employee verified"}],"gaps":[]}',
      provider: "codex",
      model: "gpt-4.1",
    });
    await engine.afterTurn({
      botId: "b1",
      threadId: "vw-2",
      ok: true,
      stopped: false,
      replyText: "Built `approval.html` with Admin & Employee workflows.",
    });
    expect(store.getThread("t-l2").phase).toBe("awaiting_acceptance");
    expect(store.getThread("t-l2").isolatedTask?.status).toBe("awaiting_acceptance");
    expect(deletedWorkers).toEqual(["vw-1"]);

    // User requests adjustment directly while awaiting acceptance -> 0ms rework in SAME worker vw-2
    const userRework = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-l2",
      text: "手机端顶部加一个角色统计徽章",
    });
    expect(userRework.kind).toBe("handled_by_worker");
    expect(userRework.workerThreadId).toBe("vw-2");
    expect(sentToWorkers[1]?.text).toContain("[User Acceptance Feedback");

    auditResponses.push({
      text: '{"verdict":"pass","summary":"Updated mobile role badge verified","checks":[],"gaps":[]}',
      provider: "codex",
      model: "gpt-4.1",
    });
    await engine.afterTurn({
      botId: "b1",
      threadId: "vw-2",
      ok: true,
      stopped: false,
      replyText: "Added role counter badge to `approval.html`.",
    });
    expect(store.getThread("t-l2").phase).toBe("awaiting_acceptance");

    // Re-verify button checks cleanly without duplicating notice
    auditResponses.push({
      text: '{"verdict":"pass","summary":"Re-audit confirmed","checks":[],"gaps":[]}',
      provider: "codex",
      model: "gpt-4.1",
    });
    const noticesBeforeReverify = mainNotices.length;
    const reverifySnap = await engine.reverifyIsolated("b1", "t-l2");
    expect(reverifySnap.isolatedTask?.status).toBe("awaiting_acceptance");
    expect(mainNotices.length).toBe(noticesBeforeReverify);

    // Clicking accept closes and cleans up vw-2 cleanly
    const accepted = engine.acceptIsolated("b1", "t-l2");
    expect(accepted.phase).toBe("direct");
    expect(accepted.isolatedTask?.status).toBe("completed");
    expect(deletedWorkers).toEqual(["vw-1", "vw-2"]);

    // Explicit `/verify` in direct mode runs L1 checks cleanly in read-only mode
    const directVerify = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-l2",
      text: "/verify approval.html",
    });
    expect(directVerify.kind).toBe("proceed");
    expect(directVerify.planReadOnly).toBe(true);
    expect(directVerify.decision?.action).toBe("manual_verify");
    expect(directVerify.volatileInstruction).toContain("L1 deterministic check snapshot");

    // Also verify text acceptance ("确认验收") closes awaiting_acceptance cleanly
    store.patchThread("t-text-accept", {
      phase: "awaiting_acceptance",
      isolatedTask: {
        mainThreadId: "t-text-accept",
        workerThreadId: "vw-text",
        brief: "Task",
        status: "awaiting_acceptance",
        recentSteps: [],
        verificationTier: "full_signoff",
        updatedAt: 1,
      },
    });
    const textAccept = await engine.beforeUserTurn({ botId: "b1", threadId: "t-text-accept", text: "确认验收" });
    expect(textAccept.kind).toBe("proceed");
    expect(store.getThread("t-text-accept").isolatedTask?.status).toBe("completed");
    expect(deletedWorkers).toContain("vw-text");

    // 3. Topic shift during awaiting_acceptance silently accepts & closes retained worker then triggers auto_fresh
    let shiftMode = true;
    const hShiftJudge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async () => ({
        ok: true,
        provider: "test-local",
        answers: {
          intentClarity: { choice: "clear_small", pTop: 0.9 },
          topicShift: { p: shiftMode ? 0.95 : 0.05 },
          needsIsolatedExec: { p: 0 },
          taskDifficulty: { choice: "trivial", pTop: 0.9 },
        },
      }),
    });
    const shiftExchanges: BriefExchange[] = [
      { role: "user", text: "Build approval app" },
      { role: "assistant", text: "Done." },
    ];
    const shiftDeleted: string[] = [];
    const shiftFresh: string[] = [];
    const shiftEngine = new SessionLifecycleEngine({
      store,
      judge: hShiftJudge,
      getRecentExchanges: () => shiftExchanges,
      getContextUsagePct: () => ({ pct: 10, instanceId: "inst-1" }),
      hasWorkspaceDiff: () => false,
      startFresh: (_b, tid) => {
        shiftFresh.push(tid);
        return { id: "fresh-shift" };
      },
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => true,
      deleteWorkerTask: (_b, wid) => shiftDeleted.push(wid),
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });
    store.patchThread("t-shift-accept", {
      phase: "awaiting_acceptance",
      turnsSinceFreshOrCompact: 2,
      isolatedTask: {
        mainThreadId: "t-shift-accept",
        workerThreadId: "vw-shift",
        brief: "Approval app",
        status: "awaiting_acceptance",
        recentSteps: [],
        verificationTier: "full_signoff",
        updatedAt: 1,
      },
    });
    const shiftRes = await shiftEngine.beforeUserTurn({
      botId: "b1",
      threadId: "t-shift-accept",
      text: "帮我写一封给日本客户的新年问候邮件",
    });
    expect(shiftRes.decision?.action).toBe("auto_fresh");
    expect(shiftFresh).toEqual(["t-shift-accept"]);
    expect(shiftDeleted).toEqual(["vw-shift"]);
    shiftMode = false;

    // 4. verifyGen cancellation guard: stopping during verifying prevents late audit from mutating stopped state
    let resolveAudit!: (val: { text: string; provider: string } | null) => void;
    const raceEngine = new SessionLifecycleEngine({
      store,
      judge: hShiftJudge,
      getRecentExchanges: () => [],
      getContextUsagePct: () => ({ pct: 10 }),
      getWorkspaceDir: () => workspaceDir,
      runIndependentAudit: () =>
        new Promise((resolve) => {
          resolveAudit = resolve;
        }),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });
    store.patchThread("t-race", {
      phase: "executing_isolated",
      isolatedTask: {
        mainThreadId: "t-race",
        workerThreadId: "vw-race",
        brief: "Race task",
        status: "running",
        recentSteps: [],
        verificationTier: "full_signoff",
        updatedAt: 1,
      },
    });
    const verifyingPromise = raceEngine.afterTurn({
      botId: "b1",
      threadId: "vw-race",
      ok: true,
      stopped: false,
      replyText: "Created `approval.html`.",
    });
    await new Promise((r) => setTimeout(r, 25));
    await raceEngine.stopIsolated("b1", "t-race");
    resolveAudit({ text: '{"verdict":"pass","summary":"Late","checks":[],"gaps":[]}', provider: "codex" });
    await verifyingPromise;
    expect(store.getThread("t-race").phase).toBe("awaiting_fix");
    expect(store.getThread("t-race").isolatedTask?.status).toBe("stopped");
  });

  it("supports per-bot Smart Orchestration toggle with persistence, clarifying clear, and global fallback", async () => {
    const dir = makeTempDir();
    const events: Array<{ type: string; threadId: string; botId?: string; botEnabled?: boolean }> = [];
    let decideCalls = 0;
    let bodyQueue: unknown[] = [];

    const makeLc = () =>
      createSessionLifecycle({
        dataDir: dir,
        appVersion: () => "0.1.15",
        controlPlaneUrl: () => null,
        gatewayBaseUrl: () => null,
        userToken: () => null,
        localDecide: async () => {
          decideCalls += 1;
          return {
            ok: true,
            provider: "local_test",
            answers: {
              intentClarity: { choice: "ambiguous_needs_plan", pTop: 0.9 },
              needsIsolatedExec: { p: 0.85 },
              topicShift: { p: 0 },
              taskDifficulty: { choice: "standard" as const, pTop: 0.7 },
            },
          };
        },
        getRecentExchanges: () => [],
        getThreadMeta: () => ({ driverKind: "codex", model: "gpt-4.1", place: "local", contextPct: 10 }),
        hasWorkspaceDiff: () => false,
        startFresh: () => null,
        spawnEphemeralWorker: async () => null,
        sendToWorker: async () => true,
        deleteWorkerTask: () => {},
        appendMainNotice: () => {},
        scheduleWarmCompact: () => {},
        interruptWorker: async () => {},
        replayWithPriorContext: async () => {},
        broadcastLifecycle: (ev) => {
          events.push({
            type: ev.type,
            threadId: ev.threadId,
            ...(ev.botId !== undefined ? { botId: ev.botId } : {}),
            ...(ev.botEnabled !== undefined ? { botEnabled: ev.botEnabled } : {}),
          });
        },
        botIdForMainThread: (tid) => (tid === "tA" ? "botA" : tid === "tB" ? "botB" : undefined),
        readBody: async () => bodyQueue.shift(),
        mayChat: (auth, botId) => (auth as { allowBot?: string })?.allowBot !== `deny:${botId}`,
        isOwnerOrAdmin: (auth) => Boolean((auth as { admin?: boolean })?.admin),
      });

    const invoke = async (
      lc: ReturnType<typeof makeLc>,
      method: string,
      urlStr: string,
      auth: unknown = { admin: true },
      body?: unknown,
    ) => {
      if (body !== undefined) bodyQueue.push(body);
      const url = new URL(`http://127.0.0.1${urlStr}`);
      let outStatus = 0;
      let outBody: unknown = null;
      const handled = await lc.handleRoute({
        req: {} as IncomingMessage,
        res: {} as ServerResponse,
        path: url.pathname,
        url,
        method,
        auth,
        json: (_res, status, payload) => {
          outStatus = status;
          outBody = payload;
          return true;
        },
        pass: Symbol("pass"),
      });
      return { handled, status: outStatus, body: outBody as Record<string, unknown> };
    };

    const lc1 = makeLc();
    expect(lc1.store.isBotEnabled("botA")).toBe(true);
    expect(lc1.store.isBotEnabled("botB")).toBe(true);

    // Seed botA in clarifying phase to verify turning OFF skips clarifying immediately
    lc1.store.setPhase("tA", "clarifying");
    const disableRes = await invoke(
      lc1,
      "POST",
      "/api/ext/session-lifecycle/toggle?botId=botA&threadId=tA",
      { admin: false }, // non-admin with chat rights can toggle per bot
      { botId: "botA", threadId: "tA", enabled: false },
    );
    expect(disableRes).toMatchObject({
      handled: true,
      status: 200,
      body: { toggles: { enabled: true }, botId: "botA", botEnabled: false },
    });
    expect(lc1.store.getThread("tA").phase).toBe("direct");
    expect(lc1.store.isBotEnabled("botA")).toBe(false);
    expect(lc1.store.isBotEnabled("botB")).toBe(true);
    expect(lc1.store.getToggles().enabled).toBe(true);
    expect(events.some((e) => e.type === "lifecycle.bot_toggle" && e.botId === "botA" && e.botEnabled === false)).toBe(true);

    // Disabled botA bypasses lifecycle engine completely, while botB still engages clarify on broad prompt
    const turnA = await lc1.beforeUserTurn({ botId: "botA", threadId: "tA", text: "帮我做一个番茄钟小工具" });
    expect(turnA).toEqual({ kind: "proceed", planReadOnly: false });
    expect(decideCalls).toBe(0);
    await lc1.afterTurn({ botId: "botA", threadId: "tA", ok: true, stopped: false, replyText: "Done" });
    expect(lc1.store.getThread("tA").turnsSinceFreshOrCompact).toBe(0);

    const turnB = await lc1.beforeUserTurn({ botId: "botB", threadId: "tB", text: "帮我做一个番茄钟小工具" });
    expect(turnB.planReadOnly).toBe(true);
    expect(decideCalls).toBe(1);

    // Persists across store reload
    await lc1.store.flush();
    const lc2 = makeLc();
    expect(lc2.store.isBotEnabled("botA")).toBe(false);
    expect(lc2.store.isBotEnabled("botB")).toBe(true);
    const stateA = await invoke(lc2, "GET", "/api/ext/session-lifecycle/state?threadId=tA");
    expect(stateA.body).toMatchObject({ botId: "botA", botEnabled: false });
    const stateB = await invoke(lc2, "GET", "/api/ext/session-lifecycle/state?botId=botB");
    expect(stateB.body).toMatchObject({ botId: "botB", botEnabled: true });

    // ThreadId-only toggle resolves bot via botIdForMainThread and rejects unknown threadId instead of flipping global toggles
    expect(
      (await invoke(lc2, "POST", "/api/ext/session-lifecycle/toggle?threadId=unknown-thread", { admin: true }, { threadId: "unknown-thread", enabled: false })).status,
    ).toBe(400);
    expect(lc2.store.getToggles().enabled).toBe(true);
    expect(
      (await invoke(lc2, "POST", "/api/ext/session-lifecycle/toggle?threadId=tB", { admin: false }, { threadId: "tB", enabled: false })).body,
    ).toMatchObject({ botId: "botB", botEnabled: false, toggles: { enabled: true } });
    expect(lc2.store.isBotEnabled("botB")).toBe(false);
    await invoke(lc2, "POST", "/api/ext/session-lifecycle/toggle?threadId=tB", { admin: false }, { threadId: "tB", enabled: true });

    // Validation & auth checks
    expect(
      (await invoke(lc2, "POST", "/api/ext/session-lifecycle/toggle?botId=botA", { admin: true }, { botId: "botB", enabled: false })).status,
    ).toBe(400);
    expect(
      (await invoke(lc2, "POST", "/api/ext/session-lifecycle/toggle", { allowBot: "deny:botA" }, { botId: "botA", enabled: true })).status,
    ).toBe(403);
    expect(
      (await invoke(lc2, "POST", "/api/ext/session-lifecycle/toggle", { admin: false }, { enabled: false })).status,
    ).toBe(403);

    // Global off overrides all bots, and re-enabling botA restores it cleanly
    await invoke(lc2, "POST", "/api/ext/session-lifecycle/toggle", { admin: true }, { enabled: false });
    expect(lc2.store.isBotEnabled("botB")).toBe(false);
    await invoke(lc2, "POST", "/api/ext/session-lifecycle/toggle", { admin: true }, { enabled: true });
    expect(lc2.store.isBotEnabled("botA")).toBe(false);
    expect(lc2.store.isBotEnabled("botB")).toBe(true);

    await invoke(lc2, "POST", "/api/ext/session-lifecycle/toggle?botId=botA", { admin: true }, { botId: "botA", enabled: true });
    expect(lc2.store.isBotEnabled("botA")).toBe(true);
    expect(lc2.store.getBotOverrides()).toEqual({ botB: true, botA: true });

    await invoke(lc2, "POST", "/api/ext/session-lifecycle/toggle?botId=botA", { admin: true }, { botId: "botA", clearOverride: true });
    await invoke(lc2, "POST", "/api/ext/session-lifecycle/toggle?botId=botB", { admin: true }, { botId: "botB", clearOverride: true });
    expect(lc2.store.isBotEnabled("botA")).toBe(true);
    expect(lc2.store.getBotOverrides()).toEqual({});
  });

  it("preserves <attached-file> tags in isolated briefs and avoids isolating fresh empty Turn-0 checkpoint/standard requests", async () => {
    const brief = buildExecutionBrief({
      exchanges: [{ role: "user", text: '请处理 <attached-file path="/tmp/queue.mjs" name="queue.mjs" />' }],
      latestUserText: "修复并测试",
      verificationTier: "checkpoint",
    });
    expect(brief).toContain("Attached Files (read directly from these paths):");
    expect(brief).toContain('<attached-file path="/tmp/queue.mjs" name="queue.mjs" />');

    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let exchanges: BriefExchange[] = [];
    let nextWireAnswer: Record<string, unknown> = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.04, clear_actionable: 0.92, ambiguous_needs_plan: 0.04 } },
      topicShift: { noul: 0.02 },
      needsIsolatedExec: { noul: 0.88 },
      taskDifficulty: { choice: "standard", probabilities: { trivial: 0.02, standard: 0.9, complex: 0.06, deep_reasoning: 0.02 } },
      verificationTier: { choice: "checkpoint", probabilities: { none: 0.05, checkpoint: 0.88, full_signoff: 0.07 } },
    };
    const spawned: string[] = [];
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_desktop_token_1234",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/harness/capabilities")) {
          return jsonResponse({ available: true, provider: "workersai", model: "edge-decider", seams: ["sessionLifecycle"], limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 } });
        }
        return jsonResponse({ provider: "workersai", model: "edge-decider", answers: nextWireAnswer });
      },
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => exchanges,
      getContextUsagePct: () => ({ pct: 4, tokens: 4_000, instanceId: "official-gateway" }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-gate" }),
      spawnEphemeralWorker: async ({ mainThreadId }) => {
        const workerThreadId = `w-${mainThreadId}-${spawned.length + 1}`;
        spawned.push(workerThreadId);
        return { workerThreadId };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // Fresh empty Turn-0 standard + checkpoint stays direct (avoids overthinking/isolation overhead).
    const t0Std = await engine.beforeUserTurn({ botId: "b1", threadId: "t-turn0-std", text: "改一下 config.json 里的 timeoutMs" });
    expect(t0Std.kind).toBe("proceed");
    expect(t0Std.decision?.action).toBe("passthrough");

    // Fresh empty Turn-0 deep_reasoning or full_signoff DOES spawn isolated.
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.02, clear_actionable: 0.94, ambiguous_needs_plan: 0.04 } },
      topicShift: { noul: 0.02 },
      needsIsolatedExec: { noul: 0.9 },
      taskDifficulty: { choice: "deep_reasoning", probabilities: { trivial: 0.01, standard: 0.05, complex: 0.2, deep_reasoning: 0.74 } },
      verificationTier: { choice: "checkpoint", probabilities: { none: 0.02, checkpoint: 0.85, full_signoff: 0.13 } },
    };
    const t0Deep = await engine.beforeUserTurn({ botId: "b1", threadId: "t-turn0-deep", text: "定位并修复并发 queue.mjs 的死锁与退避竞态" });
    expect(t0Deep.kind).toBe("handled_by_worker");
    expect(t0Deep.decision?.action).toBe("spawn_isolated");

    // Non-empty thread with standard + checkpoint spawns isolated cleanly.
    exchanges = [{ role: "user", text: "之前的上下文" }, { role: "assistant", text: "好的" }];
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.04, clear_actionable: 0.92, ambiguous_needs_plan: 0.04 } },
      topicShift: { noul: 0.02 },
      needsIsolatedExec: { noul: 0.88 },
      taskDifficulty: { choice: "standard", probabilities: { trivial: 0.02, standard: 0.9, complex: 0.06, deep_reasoning: 0.02 } },
      verificationTier: { choice: "checkpoint", probabilities: { none: 0.05, checkpoint: 0.88, full_signoff: 0.07 } },
    };
    const nonEmptyStd = await engine.beforeUserTurn({ botId: "b1", threadId: "t-nonempty-std", text: "开始实现并运行测试" });
    expect(nonEmptyStd.kind).toBe("handled_by_worker");
    expect(nonEmptyStd.decision?.action).toBe("spawn_isolated");
  });

  it("exits Round-1 clarifying on scope lock with explicit start command while keeping non-command answers clarifying", async () => {
    const clarifyQ = buildPreTurnQuestions("clarifying") as {
      clarifyAction?: { instructions: string };
      needsIsolatedExec: { instructions: string };
    };
    expect(clarifyQ.clarifyAction?.instructions).toContain("开始做");
    expect(clarifyQ.needsIsolatedExec.instructions).toContain("开始做 V1");

    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let nextWireAnswer: Record<string, unknown> = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.05, clear_actionable: 0.85, ambiguous_needs_plan: 0.1 } },
      topicShift: { noul: 0.04 },
      needsIsolatedExec: { noul: 0.32 },
      clarifyAction: {
        choice: "continue_clarifying",
        probabilities: { continue_clarifying: 0.56, confirm_and_execute: 0.38, exit_to_direct: 0.06 },
      },
    };
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_desktop_token_1234",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/harness/capabilities")) {
          return jsonResponse({ available: true, provider: "workersai", model: "edge-decider", seams: ["sessionLifecycle"], limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 } });
        }
        return jsonResponse({ provider: "workersai", model: "edge-decider", answers: nextWireAnswer });
      },
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [
        { role: "user", text: "我想做一个团队日常任务看板工具，先帮我理清最小版本范围和关键设计，先别写代码。" },
        { role: "assistant", text: "请确认前端技术栈与筛选维度后我再开始。" },
      ],
      getContextUsagePct: () => ({ pct: 6, tokens: 8_000, instanceId: "official-gateway" }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-cmd" }),
      spawnEphemeralWorker: async ({ mainThreadId }) => ({ workerThreadId: `w-${mainThreadId}` }),
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // 1. Round-1 scope lock + explicit "开始做 V1。" confirms and exits clarifying even when judge leans continue_clarifying (0.38).
    store.patchThread("t-r1-cmd-low", { phase: "clarifying", clarifyingRounds: 1, turnsSinceFreshOrCompact: 1 });
    const out1 = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-r1-cmd-low",
      text: "V1 范围锁定：先做纯前端 HTML（localStorage 持久化），支持按日期筛选、卡片看板和汇总卡片；暂不做后端 API 和多用户登录。开始做 V1。",
    });
    expect(out1.kind).toBe("proceed");
    expect(out1.planReadOnly).toBe(false);
    expect(out1.decision?.action).toBe("exit_clarifying_direct");
    expect(store.getThread("t-r1-cmd-low").phase).toBe("direct");

    // 2. Borderline confirm_and_execute (0.68, needsIsolatedExec 0.51) with explicit start command also exits Round-1 clarifying.
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.04, clear_actionable: 0.9, ambiguous_needs_plan: 0.06 } },
      topicShift: { noul: 0.03 },
      needsIsolatedExec: { noul: 0.5148 },
      clarifyAction: {
        choice: "confirm_and_execute",
        probabilities: { continue_clarifying: 0.28, confirm_and_execute: 0.6847, exit_to_direct: 0.0353 },
      },
    };
    store.patchThread("t-r1-cmd-border", { phase: "clarifying", clarifyingRounds: 1, turnsSinceFreshOrCompact: 1 });
    const out2 = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-r1-cmd-border",
      text: "V1 范围锁定：纯前端 HTML + localStorage，开始做 V1。",
    });
    expect(out2.planReadOnly).toBe(false);
    expect(out2.decision?.action).toBe("exit_clarifying_direct");

    // 3. Scope clarification WITHOUT an explicit start command still stays in clarifying.
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.06, clear_actionable: 0.84, ambiguous_needs_plan: 0.1 } },
      topicShift: { noul: 0.03 },
      needsIsolatedExec: { noul: 0.44 },
      clarifyAction: {
        choice: "continue_clarifying",
        probabilities: { continue_clarifying: 0.62, confirm_and_execute: 0.34, exit_to_direct: 0.04 },
      },
    };
    store.patchThread("t-r1-no-cmd", { phase: "clarifying", clarifyingRounds: 1, turnsSinceFreshOrCompact: 1 });
    const stay = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-r1-no-cmd",
      text: "做成纯前端 HTML，暂不做后端 API 和多用户登录",
    });
    expect(stay.planReadOnly).toBe(true);
    expect(stay.decision?.action).toBe("stay_clarifying");
  });

  it("keeps no-edit planning and inspection turns read-only without resuming workers in awaiting_acceptance or awaiting_fix", async () => {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    const sentToWorker: string[] = [];
    const deletedWorkers: string[] = [];
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async () => ({
        ok: true,
        provider: "test-local",
        answers: {
          intentClarity: { choice: "clear_actionable", pTop: 0.8 },
          topicShift: { p: 0.1 },
          needsIsolatedExec: { p: 0.85 },
          taskDifficulty: { choice: "complex", pTop: 0.8 },
        },
      }),
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [
        { role: "user", text: "做 V1 任务看板" },
        { role: "assistant", text: "V1 已完成待验收。" },
      ],
      getContextUsagePct: () => ({ pct: 12, tokens: 12_000, instanceId: "inst-1" }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-ro" }),
      spawnEphemeralWorker: async () => ({ workerThreadId: "w-unused" }),
      sendToWorker: async ({ workerThreadId }) => {
        sentToWorker.push(workerThreadId);
        return true;
      },
      deleteWorkerTask: (_b, workerThreadId) => deletedWorkers.push(workerThreadId),
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // 1. awaiting_acceptance + "先别改代码，帮我规划下 V2..." accepts V1 & transitions to read-only clarifying without touching worker.
    store.patchThread("t-acc-plan", {
      phase: "awaiting_acceptance",
      turnsSinceFreshOrCompact: 2,
      isolatedTask: {
        mainThreadId: "t-acc-plan",
        workerThreadId: "w-v1-plan",
        brief: "Build V1",
        status: "awaiting_acceptance",
        recentSteps: [],
        verificationTier: "full_signoff",
        updatedAt: 1,
      },
    });
    const accPlan = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-acc-plan",
      text: "先别改代码，帮我规划下 V2（多用户登录 + 导出报表）应该怎么设计，先列方案和关键取舍。",
    });
    expect(sentToWorker).toHaveLength(0);
    expect(deletedWorkers).toEqual(["w-v1-plan"]);
    expect(accPlan.kind).toBe("proceed");
    expect(accPlan.planReadOnly).toBe(true);
    expect(accPlan.decision?.action).toBe("enter_clarifying");
    expect(store.getThread("t-acc-plan").phase).toBe("clarifying");
    expect(store.getThread("t-acc-plan").isolatedTask?.status).toBe("completed");

    // 2. awaiting_acceptance + read-only explanation keeps awaiting_acceptance intact without calling sendToWorker.
    store.patchThread("t-acc-q", {
      phase: "awaiting_acceptance",
      turnsSinceFreshOrCompact: 2,
      isolatedTask: {
        mainThreadId: "t-acc-q",
        workerThreadId: "w-v1-q",
        brief: "Build V1",
        status: "awaiting_acceptance",
        recentSteps: [],
        verificationTier: "full_signoff",
        updatedAt: 1,
      },
    });
    const accQ = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-acc-q",
      text: "请用一句话说明刚才生成的 index.html 在哪里，不要修改或创建文件",
    });
    expect(sentToWorker).toHaveLength(0);
    expect(accQ.kind).toBe("proceed");
    expect(accQ.planReadOnly).toBe(true);
    expect(accQ.volatileInstruction).toContain("Do NOT edit, create, or delete workspace files");
    expect(store.getThread("t-acc-q").phase).toBe("awaiting_acceptance");
    expect(store.getThread("t-acc-q").isolatedTask?.status).toBe("awaiting_acceptance");

    // 3. awaiting_fix + no-edit planning keeps awaiting_fix & worker untouched instead of resuming worker edits.
    store.patchThread("t-fix-ro", {
      phase: "awaiting_fix",
      turnsSinceFreshOrCompact: 2,
      isolatedTask: {
        mainThreadId: "t-fix-ro",
        workerThreadId: "w-v1-fix",
        brief: "Build V1",
        status: "stopped",
        recentSteps: [],
        updatedAt: 1,
      },
    });
    const fixRo = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-fix-ro",
      text: "先别改代码，帮我规划下 V2（多用户登录 + 导出报表）应该怎么设计，先列方案和关键取舍。",
    });
    expect(sentToWorker).toHaveLength(0);
    expect(fixRo.kind).toBe("proceed");
    expect(fixRo.planReadOnly).toBe(true);
    expect(store.getThread("t-fix-ro").phase).toBe("awaiting_fix");
    expect(store.getThread("t-fix-ro").isolatedTask?.status).toBe("stopped");
  });

  it("keeps post-autoFresh checkpoint turns and Codex <20% checkpoint direct turns inline while isolating high-signal/high-pct turns", async () => {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let exchanges: BriefExchange[] = [
      { role: "user", text: "写 calc.mjs" },
      { role: "assistant", text: "已创建 calc.mjs。" },
    ];
    let contextPct = 6;
    let driverKind = "codex";
    let nextWireAnswer: Record<string, unknown> = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.04, clear_actionable: 0.92, ambiguous_needs_plan: 0.04 } },
      topicShift: { noul: 0.92 },
      needsIsolatedExec: { noul: 0.9 },
      taskDifficulty: { choice: "complex", probabilities: { trivial: 0.02, standard: 0.1, complex: 0.85, deep_reasoning: 0.03 } },
      verificationTier: { choice: "checkpoint", probabilities: { none: 0.04, checkpoint: 0.9, full_signoff: 0.06 } },
    };
    const spawned: string[] = [];
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_desktop_token_1234",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/harness/capabilities")) {
          return jsonResponse({ available: true, provider: "workersai", model: "edge-decider", seams: ["sessionLifecycle"], limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 } });
        }
        return jsonResponse({ provider: "workersai", model: "edge-decider", answers: nextWireAnswer });
      },
    });
    judge.setPolicyForTests({
      ...DEFAULT_HARNESS_POLICY,
      engineGuardrails: [{ driverKind: "codex", preferInlineCheckpointBelowPct: 20 }],
    });

    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => exchanges,
      getContextUsagePct: () => ({ pct: contextPct, tokens: contextPct * 1_000, instanceId: "official-gateway" }),
      getThreadRuntime: () => ({
        driverKind,
        model: "gpt-6.1-terra",
        place: "cloud",
        contextPct,
        contextTokens: contextPct * 1_000,
        windowTokens: 475_000,
      }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-inline" }),
      spawnEphemeralWorker: async ({ mainThreadId }) => {
        const workerThreadId = `w-${mainThreadId}-${spawned.length + 1}`;
        spawned.push(workerThreadId);
        return { workerThreadId };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // 1. Post-autoFresh checkpoint/complex turn stays inline on the fresh thread (does NOT spawn isolated).
    store.patchThread("t-af-inline", { phase: "direct", turnsSinceFreshOrCompact: 2 });
    const afCheckpoint = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-af-inline",
      text: "先别管 Node.js 了，写一个 stats.py 并运行测试",
    });
    expect(afCheckpoint.kind).toBe("proceed");
    expect(afCheckpoint.decision?.action).toBe("auto_fresh");
    expect(afCheckpoint.autoFreshDividerId).toBe("fresh-inline");
    expect(spawned).toHaveLength(0);

    // 2. Codex direct checkpoint turn below 20% context stays inline to preserve KV cache.
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.04, clear_actionable: 0.92, ambiguous_needs_plan: 0.04 } },
      topicShift: { noul: 0.05 },
      needsIsolatedExec: { noul: 0.91 },
      taskDifficulty: { choice: "complex", probabilities: { trivial: 0.02, standard: 0.1, complex: 0.85, deep_reasoning: 0.03 } },
      verificationTier: { choice: "checkpoint", probabilities: { none: 0.04, checkpoint: 0.9, full_signoff: 0.06 } },
    };
    store.patchThread("t-codex-inline", { phase: "direct", turnsSinceFreshOrCompact: 2 });
    const codexLowCtx = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-codex-inline",
      text: "给 calc.mjs 增加 multiply 和 divide 并测试",
    });
    expect(codexLowCtx.kind).toBe("proceed");
    expect(codexLowCtx.decision?.action).toBe("passthrough");
    expect(spawned).toHaveLength(0);

    // 3. Codex >= 20% context spawns isolated cleanly.
    contextPct = 24;
    const codexHighCtx = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-codex-inline",
      text: "给 calc.mjs 增加方差统计并运行测试",
    });
    expect(codexHighCtx.kind).toBe("handled_by_worker");
    expect(codexHighCtx.decision?.action).toBe("spawn_isolated");

    // 4. full_signoff + complex alone stays inline after auto_fresh, while deep_reasoning isolates from 0% fresh context.
    contextPct = 6;
    driverKind = "antigravityAgent";
    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.03, clear_actionable: 0.94, ambiguous_needs_plan: 0.03 } },
      topicShift: { noul: 0.93 },
      needsIsolatedExec: { noul: 0.94 },
      taskDifficulty: { choice: "complex", probabilities: { trivial: 0.01, standard: 0.05, complex: 0.84, deep_reasoning: 0.1 } },
      verificationTier: { choice: "full_signoff", probabilities: { none: 0.01, checkpoint: 0.1, full_signoff: 0.89 } },
    };
    store.patchThread("t-af-full", { phase: "direct", turnsSinceFreshOrCompact: 2 });
    const afFullComplex = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-af-full",
      text: "搭建多角色审批流，支持桌面和移动端 390px 响应式上线版本",
    });
    expect(afFullComplex.kind).toBe("proceed");
    expect(afFullComplex.decision?.action).toBe("auto_fresh");

    nextWireAnswer = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.02, clear_actionable: 0.95, ambiguous_needs_plan: 0.03 } },
      topicShift: { noul: 0.93 },
      needsIsolatedExec: { noul: 0.94 },
      taskDifficulty: { choice: "deep_reasoning", probabilities: { trivial: 0.01, standard: 0.04, complex: 0.15, deep_reasoning: 0.8 } },
      verificationTier: { choice: "full_signoff", probabilities: { none: 0.01, checkpoint: 0.1, full_signoff: 0.89 } },
    };
    store.patchThread("t-af-deep", { phase: "direct", turnsSinceFreshOrCompact: 2 });
    const afDeep = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-af-deep",
      text: "排查并发网关死锁并重构多角色审批流上线版本",
    });
    expect(afDeep.kind).toBe("handled_by_worker");
    expect(afDeep.decision?.action).toBe("spawn_isolated");
  });

  it("supports mid-project read-only inspection, preserves plan code snippets in briefs, and keeps strict no-probe only for empty workspaces", async () => {
    const existingDir = makeTempDir();
    mkdirSync(join(existingDir, "src"), { recursive: true });
    writeFileSync(join(existingDir, "package.json"), '{"name":"existing-app"}\n');
    writeFileSync(join(existingDir, "src", "app.ts"), "export const version = 1;\n");

    const emptyDir = makeTempDir();
    const stateDir = makeTempDir();
    const seenStates: Array<Record<string, unknown>> = [];
    const spawnedBriefs: Array<{ brief: string; policy: TurnExecutionPolicy }> = [];
    let exchanges: BriefExchange[] = [];
    let currentDir = existingDir;
    let nextAnswers: Record<string, unknown> = {
      intentClarity: { choice: "ambiguous_needs_plan", probabilities: { clear_small: 0.04, clear_actionable: 0.08, ambiguous_needs_plan: 0.88 } },
      topicShift: { noul: 0.04 },
      needsIsolatedExec: { noul: 0.1 },
      taskDifficulty: { choice: "complex", probabilities: { trivial: 0.02, standard: 0.08, complex: 0.85, deep_reasoning: 0.05 } },
      verificationTier: { choice: "none", probabilities: { none: 0.9, checkpoint: 0.08, full_signoff: 0.02 } },
    };

    const store = new SessionLifecycleStore(stateDir);
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_desktop_token_1234",
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/harness/capabilities")) {
          return jsonResponse({ available: true, provider: "workersai", model: "edge-decider", seams: ["sessionLifecycle"], limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 } });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { state?: Record<string, unknown> };
        if (body.state) seenStates.push(body.state);
        return jsonResponse({ provider: "workersai", model: "edge-decider", answers: nextAnswers });
      },
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => exchanges,
      getContextUsagePct: () => ({ pct: 6, tokens: 8_000, instanceId: "openai" }),
      getWorkspaceDir: () => currentDir,
      getThreadRuntime: () => ({
        driverKind: "codex",
        instanceId: "openai",
        model: "gpt-4.1",
        place: "local",
        contextPct: 6,
        offeredEffortLevels: ["low", "medium", "high", "xhigh"],
      }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-brownfield" }),
      spawnEphemeralWorker: async ({ brief, policy, onWorkerCreated }) => {
        const workerThreadId = `w-bf-${spawnedBriefs.length + 1}`;
        onWorkerCreated?.(workerThreadId);
        spawnedBriefs.push({ brief, policy: policy ?? { planReadOnly: false } });
        return { workerThreadId };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // Existing workspace: complex clarifying allows read-only inspection and gives effort=medium (and high for deep_reasoning).
    const existingClarify = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-existing",
      text: "帮我先看下现有 src/app.ts 再规划接口重构方案",
    });
    expect(existingClarify.planReadOnly).toBe(true);
    expect(existingClarify.volatileInstruction).toBe(VOLATILE_CLARIFYING_PROTOCOL);
    expect(existingClarify.volatileInstruction).not.toContain("no existing project files");
    expect(existingClarify.policy?.effortOverride).toBe("medium");
    expect(seenStates.at(-1)?.hasExistingProject).toBe(true);

    const existingPlan = [
      "基于 `src/app.ts` 的改造计划：",
      "```ts",
      "export interface Config { timeoutMs: number; }",
      "```",
      "### 验收标准",
      "- 更新 `src/app.ts` 保持既有导出兼容",
      "- 补充单元测试并全部通过",
    ].join("\n");
    exchanges = [
      { role: "user", text: "帮我先看下现有 src/app.ts 再规划接口重构方案" },
      { role: "assistant", text: existingPlan },
    ];
    await engine.afterTurn({ botId: "b1", threadId: "t-existing", ok: true, stopped: false, replyText: existingPlan });

    // deep_reasoning stay_clarifying on existing project gets effort=high.
    nextAnswers = {
      intentClarity: { choice: "ambiguous_needs_plan", probabilities: { clear_small: 0.02, clear_actionable: 0.08, ambiguous_needs_plan: 0.9 } },
      topicShift: { noul: 0.03 },
      needsIsolatedExec: { noul: 0.1 },
      taskDifficulty: { choice: "deep_reasoning", probabilities: { trivial: 0.01, standard: 0.04, complex: 0.15, deep_reasoning: 0.8 } },
      clarifyAction: { choice: "continue_clarifying", probabilities: { continue_clarifying: 0.9, confirm_and_execute: 0.06, exit_to_direct: 0.04 } },
    };
    const stayDeep = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-existing",
      text: "补充要求：还要处理并发竞态问题，先看看影响范围",
    });
    expect(stayDeep.planReadOnly).toBe(true);
    expect(stayDeep.policy?.effortOverride).toBe("high");
    expect(stayDeep.volatileInstruction).toBe(VOLATILE_CLARIFYING_PROTOCOL);

    // Confirming plan in existing project emits existing-project brief preserving short code block without greenfield sample-data prompt.
    nextAnswers = {
      intentClarity: { choice: "clear_actionable", probabilities: { clear_small: 0.02, clear_actionable: 0.94, ambiguous_needs_plan: 0.04 } },
      topicShift: { noul: 0.02 },
      needsIsolatedExec: { noul: 0.92 },
      taskDifficulty: { choice: "complex", probabilities: { trivial: 0.02, standard: 0.08, complex: 0.85, deep_reasoning: 0.05 } },
      clarifyAction: { choice: "confirm_and_execute", probabilities: { continue_clarifying: 0.04, confirm_and_execute: 0.92, exit_to_direct: 0.04 } },
    };
    const spawned = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-existing",
      text: "确认方案，按上面开始改代码",
    });
    expect(spawned.kind).toBe("handled_by_worker");
    expect(spawnedBriefs[0]?.brief).toContain("[Isolated Execution Brief — Existing Project Workspace]");
    expect(spawnedBriefs[0]?.brief).toContain("export interface Config { timeoutMs: number; }");
    expect(spawnedBriefs[0]?.brief).not.toContain("seed a few realistic sample items on first load");

    // auto_fresh -> willEnterClarifying on existing project preserves read-only inspection permission and hasExistingProject=true.
    store.patchThread("t-af-existing", { phase: "direct", turnsSinceFreshOrCompact: 2 });
    exchanges = [
      { role: "user", text: "之前在查另一个日志问题" },
      { role: "assistant", text: "日志问题已定位。" },
    ];
    nextAnswers = {
      intentClarity: { choice: "ambiguous_needs_plan", probabilities: { clear_small: 0.03, clear_actionable: 0.07, ambiguous_needs_plan: 0.9 } },
      topicShift: { noul: 0.92 },
      needsIsolatedExec: { noul: 0.1 },
      taskDifficulty: { choice: "complex", probabilities: { trivial: 0.02, standard: 0.08, complex: 0.85, deep_reasoning: 0.05 } },
    };
    const afClarify = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-af-existing",
      text: "顺便帮我规划一下 src/app.ts 的配置迁移",
    });
    expect(afClarify.decision?.action).toBe("auto_fresh");
    expect(afClarify.planReadOnly).toBe(true);
    expect(afClarify.volatileInstruction).toBe(VOLATILE_CLARIFYING_PROTOCOL);
    expect(afClarify.policy?.effortOverride).toBe("medium");
    expect(seenStates.at(-1)?.hasExistingProject).toBe(true);

    // Empty workspace: strict no-probe protocol, hasExistingProject=false, and complex clarifying effort stays low.
    currentDir = emptyDir;
    const emptyClarify = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-empty",
      text: "帮我从零设计一个全新的待办应用",
    });
    expect(emptyClarify.planReadOnly).toBe(true);
    expect(emptyClarify.volatileInstruction).toBe(VOLATILE_CLARIFYING_PROTOCOL_EMPTY_WORKSPACE);
    expect(emptyClarify.volatileInstruction).toContain("no existing project files");
    expect(emptyClarify.volatileInstruction).toContain("ls, pwd, find, or cat");
    expect(emptyClarify.policy?.effortOverride).toBe("low");
    expect(seenStates.at(-1)?.hasExistingProject).toBe(false);
  });
});

describe("Isolated worker hardening (interrupt propagation, host APIs, concurrency protection)", () => {
  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function phaseForStatus(status: IsolatedTaskStatus): "executing_isolated" | "verifying" | "awaiting_fix" | "awaiting_acceptance" | "direct" {
    if (status === "running") return "executing_isolated";
    if (status === "verifying") return "verifying";
    if (status === "awaiting_fix" || status === "stopped") return "awaiting_fix";
    if (status === "awaiting_acceptance") return "awaiting_acceptance";
    return "direct";
  }

  function makeMinimalEngine(options?: { now?: () => number }) {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    const interrupted: string[] = [];
    const deleted: string[] = [];
    const engine = new SessionLifecycleEngine({
      store,
      judge: new SessionLifecycleJudgeClient({ gatewayBaseUrl: () => null, gatewayToken: () => null }),
      getRecentExchanges: () => [],
      getContextUsagePct: () => ({ pct: 10 }),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => true,
      deleteWorkerTask: (_botId, workerThreadId) => deleted.push(workerThreadId),
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async (_botId, workerThreadId) => {
        interrupted.push(workerThreadId);
      },
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
      ...(options?.now ? { now: options.now } : {}),
    });
    return { store, engine, interrupted, deleted };
  }

  function seedIsolatedCard(
    store: SessionLifecycleStore,
    threadId: string,
    workerThreadId: string,
    status: IsolatedTaskStatus,
    brief = "Task",
  ) {
    store.patchThread(threadId, {
      phase: phaseForStatus(status),
      isolatedTask: {
        mainThreadId: threadId,
        workerThreadId,
        brief,
        status,
        recentSteps: [],
        updatedAt: 1,
      },
    });
  }

  it("unconditionally interrupts all non-terminal workers in stopIsolated, abandonIsolated, and onManualFreshStart while skipping terminal states", async () => {
    const nonTerminalStatuses: IsolatedTaskStatus[] = [
      "running",
      "verifying",
      "awaiting_fix",
      "stopped",
      "awaiting_acceptance",
    ];
    const terminalStatuses: IsolatedTaskStatus[] = ["completed", "abandoned"];

    for (const status of nonTerminalStatuses) {
      const { store, engine, interrupted, deleted } = makeMinimalEngine();

      const workerId = `w-stop-${status}`;
      seedIsolatedCard(store, "th-stop", workerId, status);
      const stopped = await engine.stopIsolated("b1", "th-stop");
      expect(interrupted).toEqual([workerId]);
      expect(stopped.phase).toBe("awaiting_fix");
      expect(stopped.isolatedTask?.status).toBe("stopped");

      const abandonWorkerId = `w-abandon-${status}`;
      seedIsolatedCard(store, "th-abandon", abandonWorkerId, status);
      const abandoned = engine.abandonIsolated("b1", "th-abandon");
      await Promise.resolve();
      expect(interrupted).toEqual([workerId, abandonWorkerId]);
      expect(deleted).toEqual([abandonWorkerId]);
      expect(abandoned.phase).toBe("direct");
      expect(abandoned.isolatedTask?.status).toBe("abandoned");

      const freshWorkerId = `w-fresh-${status}`;
      seedIsolatedCard(store, "th-fresh", freshWorkerId, status);
      const freshed = engine.onManualFreshStart("th-fresh", "b1");
      await Promise.resolve();
      expect(interrupted).toEqual([workerId, abandonWorkerId, freshWorkerId]);
      expect(deleted).toEqual([abandonWorkerId, freshWorkerId]);
      expect(freshed.phase).toBe("direct");
      expect(freshed.isolatedTask).toBeNull();
    }

    for (const status of terminalStatuses) {
      const { store, engine, interrupted, deleted } = makeMinimalEngine();

      for (const tid of ["th-t-stop", "th-t-abandon", "th-t-fresh"]) {
        seedIsolatedCard(store, tid, `w-${tid}`, status, "Done");
      }
      const stopSnap = await engine.stopIsolated("b1", "th-t-stop");
      expect(stopSnap.phase).toBe("direct");
      expect(stopSnap.isolatedTask?.status).toBe(status);

      const abandonSnap = engine.abandonIsolated("b1", "th-t-abandon");
      expect(abandonSnap.phase).toBe("direct");
      expect(abandonSnap.isolatedTask?.status).toBe(status);

      const freshSnap = engine.onManualFreshStart("th-t-fresh", "b1");
      expect(freshSnap.phase).toBe("direct");
      expect(freshSnap.isolatedTask).toBeNull();

      await Promise.resolve();
      expect(interrupted).toHaveLength(0);
      expect(deleted).toHaveLength(0);
    }

    // sweepStaleWorkers also interrupts stale non-terminal workers before deletion.
    const {
      store: staleStore,
      engine: staleEngine,
      interrupted: staleInterrupted,
      deleted: staleDeleted,
    } = makeMinimalEngine({ now: () => 100_000_000 });
    seedIsolatedCard(staleStore, "th-stale", "w-stale-1", "awaiting_fix", "Stale");
    staleEngine.sweepStaleWorkers(() => "b1");
    await Promise.resolve();
    expect(staleInterrupted).toEqual(["w-stale-1"]);
    expect(staleDeleted).toEqual(["w-stale-1"]);
    expect(staleStore.getThread("th-stale").isolatedTask?.status).toBe("abandoned");
  });

  it("exposes first-class getActiveWorker and onParentInterrupted host APIs on createSessionLifecycle", async () => {
    const dir = makeTempDir();
    const interrupted: string[] = [];
    let shouldRejectInterrupt = false;
    const lc = createSessionLifecycle({
      dataDir: dir,
      appVersion: () => "0.1.0",
      controlPlaneUrl: () => null,
      gatewayBaseUrl: () => null,
      userToken: () => null,
      getRecentExchanges: () => [],
      getThreadMeta: () => ({ driverKind: "codex", model: "gpt-4.1", place: "local", contextPct: 10 }),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async (_botId, workerThreadId) => {
        if (shouldRejectInterrupt) throw new Error("interrupt transport failed");
        interrupted.push(workerThreadId);
      },
      replayWithPriorContext: async () => {},
      broadcastLifecycle: () => {},
      botIdForMainThread: () => "b1",
      readBody: async () => ({}),
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });

    expect(lc.getActiveWorker("th-empty")).toBeNull();
    expect(await lc.onParentInterrupted("b1", "th-empty")).toEqual({
      interrupted: false,
      workerThreadId: null,
      snapshot: null,
    });

    const activeStatuses: IsolatedTaskStatus[] = [
      "running",
      "verifying",
      "awaiting_fix",
      "stopped",
      "awaiting_acceptance",
    ];
    for (const status of activeStatuses) {
      lc.store.patchThread("th-active", {
        phase: phaseForStatus(status),
        isolatedTask: {
          mainThreadId: "th-active",
          workerThreadId: `w-${status}`,
          brief: "Active task",
          status,
          recentSteps: [],
          updatedAt: 42,
        },
      });
      expect(lc.getActiveWorker("th-active")).toEqual({
        mainThreadId: "th-active",
        workerThreadId: `w-${status}`,
        status,
        phase: phaseForStatus(status),
        updatedAt: 42,
      });
    }

    // Interrupting while verifying stops the lifecycle and interrupts the verifying worker.
    lc.store.patchThread("th-active", {
      phase: "verifying",
      isolatedTask: {
        mainThreadId: "th-active",
        workerThreadId: "w-verifying-stop",
        brief: "Verifying task",
        status: "verifying",
        recentSteps: [],
        updatedAt: 100,
      },
    });
    const res = await lc.onParentInterrupted("b1", "th-active");
    expect(res.interrupted).toBe(true);
    expect(res.workerThreadId).toBe("w-verifying-stop");
    expect(res.snapshot?.phase).toBe("awaiting_fix");
    expect(res.snapshot?.isolatedTask?.status).toBe("stopped");
    expect(interrupted).toEqual(["w-verifying-stop"]);

    // Rejection from interruptWorker propagates so host fallbacks can handle it.
    shouldRejectInterrupt = true;
    await expect(lc.onParentInterrupted("b1", "th-active")).rejects.toThrow("interrupt transport failed");
    shouldRejectInterrupt = false;

    // Terminal statuses yield null and no-op interrupt.
    for (const status of ["completed", "abandoned"] as const) {
      lc.store.patchThread("th-terminal", {
        phase: "direct",
        isolatedTask: {
          mainThreadId: "th-terminal",
          workerThreadId: `w-${status}`,
          brief: "Finished",
          status,
          recentSteps: [],
          updatedAt: 200,
        },
      });
      expect(lc.getActiveWorker("th-terminal")).toBeNull();
      expect(await lc.onParentInterrupted("b1", "th-terminal")).toEqual({
        interrupted: false,
        workerThreadId: null,
        snapshot: null,
      });
    }
  });

  it("guards concurrent user messages in executing_isolated as read-only without overwriting worker policy or spawning", async () => {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let decideCalls = 0;
    let spawnCalls = 0;
    let sentCalls = 0;
    let warmCompactCalls = 0;
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async () => {
        decideCalls += 1;
        return {
          ok: true,
          provider: "local_test",
          answers: {
            intentClarity: { choice: "clear_actionable", pTop: 0.9 },
            topicShift: { p: 0 },
            needsIsolatedExec: { p: 0.9 },
            taskDifficulty: { choice: "complex", pTop: 0.9 },
          },
        };
      },
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [],
      getContextUsagePct: () => ({ pct: 50, tokens: 100_000, instanceId: "inst-1" }),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async () => {
        spawnCalls += 1;
        return { workerThreadId: "w-unexpected" };
      },
      sendToWorker: async () => {
        sentCalls += 1;
        return true;
      },
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {
        warmCompactCalls += 1;
      },
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    const workerPolicy: TurnExecutionPolicy = { planReadOnly: false, effortOverride: "high" };
    store.patchThread("th-exec", {
      phase: "executing_isolated",
      turnsSinceFreshOrCompact: 8,
      planAnchor: {
        userRequirements: ["Build module"],
        planText: "Implement module carefully",
        savedAtTurn: 1,
        updatedAt: 100,
      },
      lastTurnPolicy: workerPolicy,
      isolatedTask: {
        mainThreadId: "th-exec",
        workerThreadId: "w-running-1",
        brief: "Implement module",
        status: "running",
        recentSteps: [],
        updatedAt: 100,
      },
    });

    const concurrent = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-exec",
      text: "顺便帮我改一下 src/app.ts 里的配置并创建新文件",
    });
    expect(concurrent.kind).toBe("proceed");
    expect(concurrent.planReadOnly).toBe(true);
    expect(concurrent.policy?.planReadOnly).toBe(true);
    expect(concurrent.volatileInstruction).toContain("isolated background task is currently executing");
    expect(decideCalls).toBe(0);
    expect(spawnCalls).toBe(0);
    expect(sentCalls).toBe(0);

    const afterGuardSnap = store.getThread("th-exec");
    expect(afterGuardSnap.phase).toBe("executing_isolated");
    expect(afterGuardSnap.isolatedTask?.workerThreadId).toBe("w-running-1");
    expect(afterGuardSnap.lastTurnPolicy).toEqual(workerPolicy);

    // Main-thread afterTurn for that read-only reply must preserve planAnchor and skip warm compact.
    await engine.afterTurn({
      botId: "b1",
      threadId: "th-exec",
      ok: true,
      stopped: false,
      replyText: "An isolated task is currently running in this workspace.",
    });
    expect(warmCompactCalls).toBe(0);
    expect(store.getThread("th-exec").planAnchor?.planText).toBe("Implement module carefully");

    // Self-healing: stale executing_isolated without an active worker heals back to direct.
    store.patchThread("th-stale-phase", {
      phase: "executing_isolated",
      isolatedTask: null,
    });
    const healedNull = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-stale-phase",
      text: "hello",
    });
    expect(healedNull.kind).toBe("proceed");
    expect(healedNull.planReadOnly).toBe(false);
    expect(store.getThread("th-stale-phase").phase).toBe("direct");

    store.patchThread("th-stale-completed", {
      phase: "executing_isolated",
      isolatedTask: {
        mainThreadId: "th-stale-completed",
        workerThreadId: "w-done",
        brief: "Done",
        status: "completed",
        recentSteps: [],
        updatedAt: 1,
      },
    });
    const healedCompleted = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-stale-completed",
      text: "hello",
    });
    expect(healedCompleted.kind).toBe("proceed");
    expect(healedCompleted.planReadOnly).toBe(false);
    expect(store.getThread("th-stale-completed").phase).toBe("direct");
    expect(store.getThread("th-stale-completed").isolatedTask).toBeNull();
  });

  it("serializes concurrent beforeUserTurn per thread to prevent double-spawning, re-checks state after awaits, and preserves other threads & error recovery", async () => {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    const gatesByThread = new Map<string, ReturnType<typeof createDeferred<void>>>();
    const decideCounts = new Map<string, number>();
    let spawnCount = 0;
    let spawnReturnOverride: Promise<{ workerThreadId: string } | null> | null = null;

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async ({ state }) => {
        const msg = String(state.currentMessage ?? "");
        const threadTag = msg.split(":")[0] ?? "";
        decideCounts.set(threadTag, (decideCounts.get(threadTag) ?? 0) + 1);
        const gate = gatesByThread.get(threadTag);
        if (gate) await gate.promise;
        return {
          ok: true,
          provider: "local_test",
          answers: {
            intentClarity: { choice: "clear_actionable", pTop: 0.95 },
            topicShift: { p: 0.05 },
            planConfirmed: { p: 0.95 },
            needsIsolatedExec: { p: 0.95 },
            taskDifficulty: { choice: "complex", pTop: 0.9 },
          },
        };
      },
    });

    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [],
      getContextUsagePct: () => ({ pct: 25 }),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async ({ onWorkerCreated }) => {
        spawnCount += 1;
        const workerThreadId = `w-concurrent-${spawnCount}`;
        onWorkerCreated?.(workerThreadId);
        if (spawnReturnOverride) return spawnReturnOverride;
        return { workerThreadId };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // 1. Concurrent beforeUserTurn on the SAME threadId + parallel independent threadB.
    const gateA = createDeferred<void>();
    gatesByThread.set("thA", gateA);
    store.patchThread("thA", { phase: "clarifying", clarifyingRounds: 2, turnsSinceFreshOrCompact: 2 });
    store.patchThread("thB", { phase: "direct", turnsSinceFreshOrCompact: 0 });

    const pA1 = engine.beforeUserTurn({ botId: "b1", threadId: "thA", text: "thA:确认方案并开始实现应用" });
    const pA2 = engine.beforeUserTurn({ botId: "b1", threadId: "thA", text: "thA:补充创建第二个页面文件" });

    // threadB must not be blocked by threadA's pending lock.
    const outB = await engine.beforeUserTurn({ botId: "b1", threadId: "thB", text: "hello" });
    expect(outB.kind).toBe("proceed");

    gateA.resolve();
    const [outA1, outA2] = await Promise.all([pA1, pA2]);
    expect(outA1.kind).toBe("handled_by_worker");
    expect(outA1.workerThreadId).toBe("w-concurrent-1");
    expect(outA2.kind).toBe("proceed");
    expect(outA2.planReadOnly).toBe(true);
    expect(spawnCount).toBe(1);
    expect(decideCounts.get("thA")).toBe(1);
    gatesByThread.delete("thA");

    // 2. Post-await re-check: state becomes executing_isolated while decidePreTurn is awaiting.
    const gateC = createDeferred<void>();
    gatesByThread.set("thC", gateC);
    store.patchThread("thC", { phase: "direct", turnsSinceFreshOrCompact: 2 });
    const pC = engine.beforeUserTurn({ botId: "b1", threadId: "thC", text: "thC:请实现完整的导出功能并写测试" });
    await Promise.resolve();
    store.patchThread("thC", {
      phase: "executing_isolated",
      isolatedTask: {
        mainThreadId: "thC",
        workerThreadId: "w-external",
        brief: "External spawn",
        status: "running",
        recentSteps: [],
        updatedAt: 50,
      },
    });
    gateC.resolve();
    const outC = await pC;
    expect(outC.kind).toBe("proceed");
    expect(outC.planReadOnly).toBe(true);
    expect(spawnCount).toBe(1);
    gatesByThread.delete("thC");

    // 3. In-flight onManualFreshStart during failed spawn must NOT revert phase from direct to clarifying.
    const spawnDeferred = createDeferred<{ workerThreadId: string } | null>();
    spawnReturnOverride = spawnDeferred.promise;
    store.patchThread("thD", { phase: "clarifying", clarifyingRounds: 2, turnsSinceFreshOrCompact: 2 });
    const pD = engine.beforeUserTurn({ botId: "b1", threadId: "thD", text: "thD:确认方案并开始实现代码" });
    await vi.waitFor(() => {
      expect(store.getThread("thD").isolatedTask?.workerThreadId).toBe("w-concurrent-2");
    });
    engine.onManualFreshStart("thD", "b1");
    expect(store.getThread("thD").phase).toBe("direct");
    spawnDeferred.resolve(null);
    const outD = await pD;
    expect(outD.kind).toBe("proceed");
    expect(store.getThread("thD").phase).toBe("direct");
    expect(store.getThread("thD").isolatedTask).toBeNull();
    spawnReturnOverride = null;

    // 4. Lock release on error: a rejection in call 1 must not wedge queued call 2 on the same threadId.
    const gateE = createDeferred<void>();
    const decideSpy = vi.spyOn(judge, "decidePreTurn").mockImplementationOnce(async () => {
      await gateE.promise;
      throw new Error("unexpected judge boom");
    });
    store.patchThread("thE", { phase: "direct", turnsSinceFreshOrCompact: 2 });
    const pE1 = engine.beforeUserTurn({ botId: "b1", threadId: "thE", text: "thE:请编写一个复杂脚本并测试" });
    const pE2 = engine.beforeUserTurn({ botId: "b1", threadId: "thE", text: "hello" });
    gateE.resolve();
    await expect(pE1).rejects.toThrow("unexpected judge boom");
    const outE2 = await pE2;
    expect(outE2.kind).toBe("proceed");
    expect(outE2.planReadOnly).toBe(false);
    decideSpy.mockRestore();
  });

  it("coalesces rapid state-store writes asynchronously and exempts active threads from eviction", async () => {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir, { flushDebounceMs: 20 });
    const stateFile = join(dir, "session-lifecycle", "state.json");

    for (let i = 0; i < 10; i += 1) {
      store.patchThread(`burst-${i}`, { turnsSinceFreshOrCompact: i + 1 });
    }
    expect(existsSync(stateFile)).toBe(false);
    await store.flush();
    expect(existsSync(stateFile)).toBe(true);
    const reloaded = JSON.parse(readFileSync(stateFile, "utf8")) as { threads: Record<string, { turnsSinceFreshOrCompact: number }> };
    expect(reloaded.threads["burst-9"]?.turnsSinceFreshOrCompact).toBe(10);

    // Seed protected active threads alongside a stale clarifying thread and >300 stale direct threads.
    const recentAt = Date.now() - 60_000;
    const activeEntries: Array<[string, Parameters<SessionLifecycleStore["patchThread"]>[1]]> = [
      ["act-clarify", { phase: "clarifying", lastDecision: { at: recentAt } as never }],
      [
        "act-running",
        {
          phase: "executing_isolated",
          isolatedTask: { mainThreadId: "act-running", workerThreadId: "w-1", brief: "b", status: "running", recentSteps: [], updatedAt: 1 },
          lastDecision: { at: 1 } as never,
        },
      ],
      [
        "act-verifying",
        {
          phase: "verifying",
          isolatedTask: { mainThreadId: "act-verifying", workerThreadId: "w-2", brief: "b", status: "verifying", recentSteps: [], updatedAt: 1 },
          lastDecision: { at: 1 } as never,
        },
      ],
      [
        "act-await-acc",
        {
          phase: "awaiting_acceptance",
          isolatedTask: { mainThreadId: "act-await-acc", workerThreadId: "w-3", brief: "b", status: "awaiting_acceptance", recentSteps: [], updatedAt: 1 },
          lastDecision: { at: 1 } as never,
        },
      ],
      [
        "act-await-fix",
        {
          phase: "awaiting_fix",
          isolatedTask: { mainThreadId: "act-await-fix", workerThreadId: "w-4", brief: "b", status: "awaiting_fix", recentSteps: [], updatedAt: 1 },
          lastDecision: { at: 1 } as never,
        },
      ],
      [
        "act-stopped",
        {
          phase: "awaiting_fix",
          isolatedTask: { mainThreadId: "act-stopped", workerThreadId: "w-5", brief: "b", status: "stopped", recentSteps: [], updatedAt: 1 },
          lastDecision: { at: 1 } as never,
        },
      ],
    ];
    for (const [id, patch] of activeEntries) {
      store.patchThread(id, patch);
    }
    store.patchThread("stale-clarify", { phase: "clarifying", lastDecision: { at: 1 } as never });
    for (let i = 0; i < 310; i += 1) {
      store.patchThread(`done-${i}`, {
        phase: "direct",
        isolatedTask: {
          mainThreadId: `done-${i}`,
          workerThreadId: `wd-${i}`,
          brief: "done",
          status: "completed",
          recentSteps: [],
          updatedAt: 1000 + i,
        },
        lastDecision: { at: 1000 + i } as never,
      });
    }
    store.flushSync();
    const afterEvict = new SessionLifecycleStore(dir);
    for (const [id] of activeEntries) {
      expect(afterEvict.getThread(id).phase).not.toBe("direct");
    }
    expect(afterEvict.getThread("stale-clarify").phase).toBe("direct");
    expect(afterEvict.getThread("done-0").isolatedTask).toBeNull();
    expect(afterEvict.getThread("done-309").isolatedTask?.status).toBe("completed");
  });

  it("handles degraded L2 verification explicitly without inflating pass counts or emitting verified_pass telemetry (D11)", async () => {
    const dir = makeTempDir();
    const workspaceDir = makeTempDir();
    writeFileSync(join(workspaceDir, "app.html"), "<!doctype html><html><body>ok</body></html>");
    const telemetryCalls: Array<Record<string, unknown>> = [];
    const store = new SessionLifecycleStore(dir);
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "tok_degraded_test",
      fetchImpl: async (input, init) => {
        if (String(input).includes("/telemetry")) {
          telemetryCalls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return jsonResponse({ ok: true }, 202);
        }
        return jsonResponse({ ok: true }, 200);
      },
    });
    const sendToWorker = vi.fn(async () => true);
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [],
      getContextUsagePct: () => ({ pct: 10 }),
      getThreadRuntime: () => ({ driverKind: "codex", model: "gpt-4.1", place: "local", contextPct: 10 }),
      hasWorkspaceDiff: () => true,
      getWorkspaceDir: () => workspaceDir,
      runIndependentAudit: async () => {
        throw new Error("auditor down");
      },
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    store.patchThread("m-deg", {
      phase: "executing_isolated",
      isolatedTask: {
        mainThreadId: "m-deg",
        workerThreadId: "w-deg",
        brief: "Build app.html",
        triggerText: "Build app.html",
        status: "running",
        recentSteps: [],
        verificationTier: "full_signoff",
        verificationRound: 0,
        startedAt: 100,
        updatedAt: 100,
      },
    });

    await engine.afterTurn({
      botId: "b1",
      threadId: "w-deg",
      ok: true,
      stopped: false,
      replyText: "Created `app.html`.",
    });

    const snap = store.getThread("m-deg");
    expect(snap.phase).toBe("awaiting_acceptance");
    expect(snap.isolatedTask?.verificationReport?.verdict).toBe("degraded");
    expect(snap.isolatedTask?.verificationReport?.degradedReason).toBe("auditor_error");
    expect(snap.lastDecision?.action).toBe("audit_degraded");
    expect(store.getMetrics().verifyAuditDegradedCount).toBe(1);
    expect(store.getMetrics().verifyFullSignoffPassCount).toBe(0);
    expect(sendToWorker).not.toHaveBeenCalled();
    expect(telemetryCalls.some((e) => e.outcome === "verified_pass")).toBe(false);

    // User acceptance still closes cleanly and records accepted telemetry.
    const accepted = engine.acceptIsolated("b1", "m-deg");
    expect(accepted.phase).toBe("direct");
    expect(accepted.isolatedTask?.status).toBe("completed");
    expect(store.getMetrics().verifyUserAcceptedCount).toBe(1);
  });

  it("prevents stale async flushes from overwriting newer flushSync state via stateVersion tracking (P2-1)", async () => {
    const dir = makeTempDir();
    const stateFile = join(dir, "session-lifecycle", "state.json");
    const store = new SessionLifecycleStore(dir, { flushDebounceMs: 50 });

    store.patchThread("race-a", { turnsSinceFreshOrCompact: 1 });
    const inFlightFlush = store.flush();
    // Mutate and flushSync immediately while the older async flush is in flight
    store.patchThread("race-a", { turnsSinceFreshOrCompact: 99 });
    store.patchThread("race-b", { turnsSinceFreshOrCompact: 2 });
    store.flushSync();

    // Sync persistence must already be visible immediately after flushSync()
    const syncReload = JSON.parse(readFileSync(stateFile, "utf8")) as {
      threads: Record<string, { turnsSinceFreshOrCompact: number }>;
    };
    expect(syncReload.threads["race-a"]?.turnsSinceFreshOrCompact).toBe(99);
    expect(syncReload.threads["race-b"]?.turnsSinceFreshOrCompact).toBe(2);

    // After the earlier async flush settles, newer state must remain intact
    await inFlightFlush;
    const afterAsyncReload = new SessionLifecycleStore(dir);
    expect(afterAsyncReload.getThread("race-a").turnsSinceFreshOrCompact).toBe(99);
    expect(afterAsyncReload.getThread("race-b").turnsSinceFreshOrCompact).toBe(2);

    // Calling flush() followed by flushSync() with another update persists cleanly
    store.patchThread("race-c", { turnsSinceFreshOrCompact: 3 });
    await store.flush();
    store.patchThread("race-c", { turnsSinceFreshOrCompact: 4 });
    store.flushSync();
    expect(new SessionLifecycleStore(dir).getThread("race-c").turnsSinceFreshOrCompact).toBe(4);
  });

  it("unifies effective difficulty across decision, isolated card, and resolveVerificationTier", async () => {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async () => ({
        ok: true,
        provider: "test-local",
        answers: {
          intentClarity: { choice: "clear_actionable", pTop: 0.94 },
          topicShift: { p: 0.05 },
          needsIsolatedExec: { p: 0.92 },
          // Borderline deep_reasoning (0.52 < 0.60) with complex mass (0.40) -> effective "complex"
          taskDifficulty: { choice: "deep_reasoning", pTop: 0.52, probabilities: { complex: 0.4, deep_reasoning: 0.52 } },
          executionKind: { choice: "workspace_build", pTop: 0.9 },
          verificationTier: { choice: "checkpoint", pTop: 0.8 },
        },
      }),
    });
    const spawnedPolicies: TurnExecutionPolicy[] = [];
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [
        { role: "user", text: "prior context" },
        { role: "assistant", text: "ready" },
      ],
      getContextUsagePct: () => ({ pct: 25, instanceId: "inst-1" }),
      getThreadRuntime: () => ({
        driverKind: "codex",
        instanceId: "inst-1",
        model: "gpt-4.1",
        place: "local",
        contextPct: 25,
        offeredEffortLevels: ["low", "medium", "high"],
        catalogModels: [
          { id: "gpt-4.1", provider: "openai", tier: "balanced", effortLevels: ["low", "medium", "high"] },
          { id: "gpt-5", provider: "openai", tier: "flagship", effortLevels: ["low", "medium", "high"] },
        ],
      }),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async ({ policy, onWorkerCreated }) => {
        if (policy) spawnedPolicies.push(policy);
        onWorkerCreated?.("w-eff-1");
        return { workerThreadId: "w-eff-1" };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    const outcome = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-eff-diff",
      text: "Refactor helper module cleanly",
    });
    expect(outcome.kind).toBe("handled_by_worker");
    // Must match effective difficulty "complex" across policy, decision, card, AND verificationTier ("checkpoint")
    expect(outcome.policy?.autoRoute?.difficulty).toBe("complex");
    expect(outcome.decision?.taskDifficulty).toBe("complex");
    expect(outcome.decision?.verificationTier).toBe("checkpoint");
    expect(store.getThread("t-eff-diff").isolatedTask?.taskDifficulty).toBe("complex");
    expect(store.getThread("t-eff-diff").isolatedTask?.verificationTier).toBe("checkpoint");
    expect(spawnedPolicies[0]?.autoRoute?.difficulty).toBe("complex");
  });

  it("reports transient flush errors and retries with bounded exponential backoff (NEW-P2-2)", async () => {
    const dir = makeTempDir();
    const blockerPath = join(dir, "session-lifecycle");
    writeFileSync(blockerPath, "obstruct mkdir");
    const flushErrors: unknown[] = [];
    const store = new SessionLifecycleStore(dir, {
      flushDebounceMs: 10,
      flushRetryBaseMs: 20,
      maxFlushRetries: 3,
      onFlushError: (err) => flushErrors.push(err),
    });

    store.patchThread("th-retry", { turnsSinceFreshOrCompact: 7 });
    await new Promise((r) => setTimeout(r, 40));
    expect(flushErrors.length).toBeGreaterThanOrEqual(1);

    unlinkSync(blockerPath);
    await new Promise((r) => setTimeout(r, 120));
    const reloaded = new SessionLifecycleStore(dir);
    expect(reloaded.getThread("th-retry").turnsSinceFreshOrCompact).toBe(7);
  });

  it("isolates throwing onFlushError callbacks without unhandled rejections or runaway retries (Harbor QA P2-2)", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "session-lifecycle"), "obstruct mkdir");
    let calls = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const store = new SessionLifecycleStore(dir, {
        flushDebounceMs: 5,
        flushRetryBaseMs: 10,
        maxFlushRetries: 2,
        onFlushError: () => {
          calls += 1;
          throw new Error("callback boom");
        },
      });
      store.patchThread("th-throw", { turnsSinceFreshOrCompact: 3 });
      await new Promise((r) => setTimeout(r, 150));
      expect(calls).toBe(3);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("clears pendingBaselineCaptures on abandon, accept, manual fresh start, and stale sweep (NEW-P2-1)", async () => {
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    const engine = new SessionLifecycleEngine({
      store,
      judge: new SessionLifecycleJudgeClient({
        gatewayBaseUrl: () => null,
        gatewayToken: () => null,
      }),
      getRecentExchanges: () => [],
      getContextUsagePct: () => ({ pct: 10 }),
      getThreadRuntime: () => ({ driverKind: "codex", model: "gpt-4.1", place: "local", contextPct: 10 }),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async () => ({ workerThreadId: "w-x" }),
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    const internal = engine as unknown as {
      preRunBaselines: Map<string, unknown>;
      pendingBaselineCaptures: Map<string, Promise<void>>;
    };
    const cases: Array<{ label: string; workerId: string; cleanup: () => void }> = [
      {
        label: "abandon",
        workerId: "w-abandon",
        cleanup: () => {
          store.patchThread("t-abandon", {
            phase: "executing_isolated",
            isolatedTask: { mainThreadId: "t-abandon", workerThreadId: "w-abandon", brief: "b", status: "running", recentSteps: [], updatedAt: Date.now() },
          });
          engine.abandonIsolated("b1", "t-abandon");
        },
      },
      {
        label: "accept",
        workerId: "w-accept",
        cleanup: () => {
          store.patchThread("t-accept", {
            phase: "awaiting_acceptance",
            isolatedTask: { mainThreadId: "t-accept", workerThreadId: "w-accept", brief: "b", status: "awaiting_acceptance", recentSteps: [], updatedAt: Date.now() },
          });
          engine.acceptIsolated("b1", "t-accept");
        },
      },
      {
        label: "fresh",
        workerId: "w-fresh",
        cleanup: () => {
          store.patchThread("t-fresh", {
            phase: "executing_isolated",
            isolatedTask: { mainThreadId: "t-fresh", workerThreadId: "w-fresh", brief: "b", status: "running", recentSteps: [], updatedAt: Date.now() },
          });
          engine.onManualFreshStart("t-fresh", "b1");
        },
      },
      {
        label: "sweep",
        workerId: "w-sweep",
        cleanup: () => {
          store.patchThread("t-sweep", {
            phase: "awaiting_fix",
            isolatedTask: { mainThreadId: "t-sweep", workerThreadId: "w-sweep", brief: "b", status: "awaiting_fix", recentSteps: [], updatedAt: 1 },
          });
          engine.sweepStaleWorkers(() => "b1");
        },
      },
    ];

    for (const c of cases) {
      let resolveCapture!: () => void;
      const promise = new Promise<void>((resolve) => {
        resolveCapture = resolve;
      }).then(() => {
        if (internal.pendingBaselineCaptures.get(c.workerId) === promise) {
          internal.preRunBaselines.set(c.workerId, { label: c.label });
          internal.pendingBaselineCaptures.delete(c.workerId);
        }
      });
      internal.preRunBaselines.set(c.workerId, { initial: true });
      internal.pendingBaselineCaptures.set(c.workerId, promise);
      c.cleanup();
      expect(internal.preRunBaselines.has(c.workerId)).toBe(false);
      expect(internal.pendingBaselineCaptures.has(c.workerId)).toBe(false);
      resolveCapture();
      await promise;
      expect(internal.preRunBaselines.has(c.workerId)).toBe(false);
    }
  });
});
