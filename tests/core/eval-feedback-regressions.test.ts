import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectSessionLifecycleContext, FeatureEvalClient } from "../../packages/core/eval-client.ts";
import {
  createSessionLifecycle,
  FEATURE_EVAL_ASSIGNMENTS_PATH,
  PACEGATE_LIFECYCLE_EXT_ROUTES,
  PACEGATE_LIFECYCLE_READ_EXT_ROUTES,
} from "../../packages/core/index.ts";
import { SessionLifecycleJudgeClient } from "../../packages/core/judge-client.ts";
import { FULL_SIGNOFF_HINT_RE, resolveVerificationTier } from "../../packages/core/layer0-signals.ts";
import {
  isShortFollowUpMessage,
  matchesAnchoredPlan,
  SessionLifecycleEngine,
} from "../../packages/core/lifecycle-engine.ts";
import {
  buildExecutionBrief,
  cleanConfirmedPlanText,
  cleanTaskRequestText,
  extractAcceptanceCriteria,
  type BriefExchange,
} from "../../packages/core/readonly-policy.ts";
import { SessionLifecycleStore } from "../../packages/core/state-store.ts";
import type { ExecutionKind, TaskDifficulty, VerificationTier } from "../../packages/shared/contracts.ts";
import { DEFAULT_HARNESS_POLICY } from "../../packages/shared/default-policy.ts";
import { createBaseLifecycleDeps } from "./lifecycle-test-helpers.ts";

const createdDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pacegate-eval-reg-"));
  createdDirs.push(dir);
  return dir;
}

function makeEvalAssignmentsResponse(featureKey: string, releaseVersion: string): Response {
  return new Response(
    JSON.stringify({ assignments: [{ featureKey, releaseVersion, active: true }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function createTestLifecycle(overrides?: Partial<Parameters<typeof createSessionLifecycle>[0]>) {
  return createSessionLifecycle(
    createBaseLifecycleDeps(makeTempDir(), {
      appVersion: () => "0.2.0",
      defaultPolicy: DEFAULT_HARNESS_POLICY,
      getThreadMeta: () => ({ driverKind: "codex", model: "gpt-4.1", place: "local", contextPct: 10 }),
      botIdForMainThread: () => "bot-a",
      isOwnerOrAdmin: (auth) => Boolean((auth as { admin?: boolean } | null)?.admin),
      ...overrides,
    }),
  );
}

afterEach(() => {
  while (createdDirs.length > 0) {
    rmSync(createdDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Evaluation feedback regressions (routing, verification, self-healing, Chinese & telemetry)", () => {
  it("prevents coordination/notification turns from spawning isolated, tightens direct threshold to 0.78, and narrows full_signoff keywords", async () => {
    // Everyday dev phrases containing "上线" / "端到端" / "e2e" do not force full_signoff alone.
    expect(FULL_SIGNOFF_HINT_RE.test("查看昨晚的端到端测试日志")).toBe(false);
    expect(FULL_SIGNOFF_HINT_RE.test("把 e2e 报告发给相关同事")).toBe(false);
    expect(FULL_SIGNOFF_HINT_RE.test("确认接口上线后的监控告警")).toBe(false);
    expect(FULL_SIGNOFF_HINT_RE.test("搭建多角色系统并准备上线")).toBe(true);
    expect(FULL_SIGNOFF_HINT_RE.test("执行端到端完整验收")).toBe(true);

    expect(
      resolveVerificationTier({
        verifyEnabled: true,
        message: "通知团队成员看一下 staging 状态",
        taskDifficulty: "deep_reasoning",
        executionKind: "interactive_or_coordination",
      }),
    ).toBe("none");

    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let nextAnswer: {
      intentClarity: "clear_small" | "clear_actionable" | "ambiguous_needs_plan";
      clarityP: number;
      topicShiftP: number;
      needsIsolatedExecP: number;
      taskDifficulty: TaskDifficulty;
      executionKind: ExecutionKind;
      verificationTier?: VerificationTier;
      clarifyAction?: "continue_clarifying" | "confirm_and_execute" | "exit_to_direct";
    } = {
      intentClarity: "clear_actionable",
      clarityP: 0.92,
      topicShiftP: 0.05,
      needsIsolatedExecP: 0.91,
      taskDifficulty: "complex",
      executionKind: "interactive_or_coordination",
    };

    const spawned: Array<{ brief: string; model?: string; effort?: string }> = [];
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async () => ({
        ok: true,
        provider: "test-local",
        answers: {
          intentClarity: { choice: nextAnswer.intentClarity, pTop: nextAnswer.clarityP },
          topicShift: { p: nextAnswer.topicShiftP },
          needsIsolatedExec: { p: nextAnswer.needsIsolatedExecP },
          taskDifficulty: { choice: nextAnswer.taskDifficulty, pTop: 0.88 },
          executionKind: { choice: nextAnswer.executionKind, pTop: 0.9 },
          ...(nextAnswer.verificationTier
            ? { verificationTier: { choice: nextAnswer.verificationTier, pTop: 0.86 } }
            : {}),
          ...(nextAnswer.clarifyAction
            ? { clarifyAction: { choice: nextAnswer.clarifyAction, continueP: 0.05 } }
            : {}),
        },
      }),
    });

    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [
        { role: "user", text: "之前讨论的进度" },
        { role: "assistant", text: "好的，了解。" },
      ],
      getContextUsagePct: () => ({ pct: 25, tokens: 30_000, instanceId: "openai" }),
      getThreadRuntime: () => ({
        driverKind: "codex",
        instanceId: "openai",
        model: "gpt-4.1",
        place: "cloud",
        contextPct: 25,
        offeredEffortLevels: ["low", "medium", "high", "xhigh"],
        catalogModels: [
          { id: "gpt-5", provider: "openai", effortLevels: ["low", "medium", "high", "xhigh"] },
          { id: "gpt-4.1", provider: "openai", effortLevels: ["low", "medium", "high"] },
        ],
      }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-1" }),
      spawnEphemeralWorker: async ({ brief, policy }) => {
        spawned.push({ brief, model: policy?.modelOverride?.model, effort: policy?.effortOverride });
        return { workerThreadId: `w-${spawned.length}` };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // 1. Notification / teammate coordination must stay in main thread even with high needsIsolatedExecP.
    const coord = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-coord",
      text: "帮我通知前端助手和后端助手同步当前测试状态并催一下进展",
    });
    expect(coord.kind).toBe("proceed");
    expect(coord.decision?.executionKind).toBe("interactive_or_coordination");
    expect(spawned).toHaveLength(0);

    // 2. Direct unanchored turn at 0.65 (and 0.75) stays inline (< 0.78 threshold).
    nextAnswer = {
      intentClarity: "clear_actionable",
      clarityP: 0.88,
      topicShiftP: 0.04,
      needsIsolatedExecP: 0.65,
      taskDifficulty: "complex",
      executionKind: "workspace_build",
    };
    const borderlineDirect = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-borderline",
      text: "把 config.json 的超时时间调成 5000ms",
    });
    expect(borderlineDirect.kind).toBe("proceed");
    expect(spawned).toHaveLength(0);

    // 3. Routine research_or_audit (standard difficulty) stays inline with boosted effort (medium).
    nextAnswer = {
      intentClarity: "clear_actionable",
      clarityP: 0.9,
      topicShiftP: 0.05,
      needsIsolatedExecP: 0.88,
      taskDifficulty: "standard",
      executionKind: "research_or_audit",
    };
    const lightAudit = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-audit-light",
      text: "帮我调研一下目前前端面板和后端接口的对比差异",
    });
    expect(lightAudit.kind).toBe("proceed");
    expect(lightAudit.policy?.effortOverride).toBe("medium");
    expect(spawned).toHaveLength(0);

    // 4. Heavy multi-step research_or_audit spawns isolated with Research & Audit brief (no sample-items boilerplate) and boosted tier/effort.
    nextAnswer = {
      intentClarity: "clear_actionable",
      clarityP: 0.93,
      topicShiftP: 0.04,
      needsIsolatedExecP: 0.91,
      taskDifficulty: "complex",
      executionKind: "research_or_audit",
      verificationTier: "checkpoint",
    };
    const heavyAudit = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-audit-heavy",
      text: "深度审计所有子仓库的配置一致性与接口规范，输出对比表和待决策项",
    });
    expect(heavyAudit.kind).toBe("handled_by_worker");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.brief).toContain("[Isolated Execution Brief — Research & Audit Session]");
    expect(spawned[0]?.brief).not.toContain("seed a few realistic sample items");
    expect(spawned[0]?.model).toBe("gpt-5");
    expect(spawned[0]?.effort).toBe("high");

    // Research worker finishing with 0 file edits passes L1 verification because requireDiff=false!
    await engine.afterTurn({
      botId: "b1",
      threadId: "w-1",
      ok: true,
      stopped: false,
      replyText: "已完成多仓配置审计，结论与选项对比如下：\n1. 方案 A 兼容性更好\n2. 待决策：是否升级 schema。",
    });
    expect(store.getThread("t-audit-heavy").phase).toBe("direct");
    expect(store.getThread("t-audit-heavy").isolatedTask?.status).toBe("completed");
    expect(store.getThread("t-audit-heavy").isolatedTask?.verificationReport?.verdict).toBe("pass");
  });

  it("skips no-diff fail and auto-rework when worker awaits user device-code auth or human decision, then resumes cleanly", async () => {
    const dir = makeTempDir();
    const workspaceDir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    const notices: string[] = [];
    const sentToWorkers: Array<{ workerThreadId: string; text: string }> = [];

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async () => ({
        ok: true,
        provider: "test-local",
        answers: {
          intentClarity: { choice: "clear_actionable", pTop: 0.95 },
          topicShift: { p: 0.02 },
          needsIsolatedExec: { p: 0.93 },
          taskDifficulty: { choice: "deep_reasoning", pTop: 0.9 },
          executionKind: { choice: "workspace_build", pTop: 0.92 },
          verificationTier: { choice: "checkpoint", pTop: 0.88 },
        },
      }),
    });

    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [],
      getContextUsagePct: () => ({ pct: 25 }),
      getWorkspaceDir: () => workspaceDir,
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async ({ onWorkerCreated }) => {
        onWorkerCreated?.("w-auth-1");
        return { workerThreadId: "w-auth-1" };
      },
      sendToWorker: async ({ workerThreadId, text }) => {
        sentToWorkers.push({ workerThreadId, text });
        return true;
      },
      deleteWorkerTask: () => {},
      appendMainNotice: (_b, _t, text) => notices.push(text),
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    const start = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-auth",
      text: "先完成 GitHub CLI 登录并创建仓库发布脚本",
    });
    expect(start.kind).toBe("handled_by_worker");

    const authReply = "请打开 https://github.com/login/device 并输入设备码 ABCD-5678 完成授权，授权后回复我继续。";
    await engine.afterTurn({
      botId: "b1",
      threadId: "w-auth-1",
      ok: true,
      stopped: false,
      replyText: authReply,
    });

    // Must NOT fail with "No created or modified files" or trigger auto-rework.
    expect(sentToWorkers).toHaveLength(0);
    expect(notices).toEqual([authReply]);
    const snap = store.getThread("t-auth");
    expect(snap.phase).toBe("awaiting_fix");
    expect(snap.isolatedTask?.status).toBe("awaiting_fix");
    expect(snap.isolatedTask?.blockerSummary).toContain("授权");
    expect(snap.isolatedTask?.verificationReport).toBeNull();

    // User finishes auth and tells main chat to continue -> routes straight to retained worker.
    const resumed = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-auth",
      text: "已完成授权，继续",
    });
    expect(resumed.kind).toBe("handled_by_worker");
    expect(resumed.decision?.action).toBe("resume_isolated");
    expect(sentToWorkers).toEqual([{ workerThreadId: "w-auth-1", text: "已完成授权，继续" }]);
  });

  it("omits Confirmed Plan without planAnchor, blocks casual chat from Acceptance Criteria, and preserves up to 8000-char tasks & code blocks", () => {
    const exchanges: BriefExchange[] = [
      { role: "user", text: "你好" },
      { role: "assistant", text: "你好，我是助手，今天可以帮你做什么？" },
      { role: "user", text: "给我下 github 的授权链接" },
      { role: "assistant", text: "上次版本 v1.0.2 已完成发布，请查收公告。" },
    ];
    const longTask = [
      "请对以下 7 个仓库逐一核查版本与测试：",
      ...Array.from({ length: 120 }, (_, i) => `- 模块 ${i + 1}: 核验配置、接口契约、错误码与回归用例输出完整报告`),
      '<attached-file path="/tmp/handoff.md" name="handoff.md" />',
    ].join("\n");
    expect(longTask.length).toBeGreaterThan(3_500);
    expect(longTask.length).toBeLessThan(8_000);

    const brief = buildExecutionBrief({
      exchanges,
      latestUserText: longTask,
      planAnchor: null,
      acceptanceCriteria: extractAcceptanceCriteria("", ["给我下授权链接", longTask], {
        excludeTexts: [longTask],
      }),
      executionKind: "research_or_audit",
    });
    expect(brief).not.toContain("Confirmed Plan:");
    expect(brief).not.toContain("你好，我是助手");
    expect(brief).not.toContain("Acceptance Criteria");
    expect(brief).toContain("Task Request:");
    expect(brief).toContain("模块 120:");
    expect(brief).toContain('<attached-file path="/tmp/handoff.md" name="handoff.md" />');

    // Over 8,000 chars preserves both head and tail with explicit truncation marker.
    const extraLong = `${"HEAD_MARKER ".repeat(450)}\n${"TAIL_MARKER ".repeat(350)}`;
    const clippedTask = cleanTaskRequestText(extraLong, 8_000);
    expect(clippedTask).toContain("HEAD_MARKER");
    expect(clippedTask).toContain("TAIL_MARKER");
    expect(clippedTask).toContain("[...truncated");

    // cleanConfirmedPlanText unit cases: <=600 code block preserved, >600 truncated, >3600 total capped.
    const shortCodePlan = `计划：\n\`\`\`ts\n${"const a = 1;\n".repeat(10)}\`\`\``;
    expect(cleanConfirmedPlanText(shortCodePlan)).toContain("const a = 1;");
    const hugeCodePlan = `计划：\n\`\`\`ts\n${"const x = 1234567890;\n".repeat(45)}\`\`\``;
    expect(cleanConfirmedPlanText(hugeCodePlan)).toContain("[code-block truncated]");
    const overMaxPlan = "内容行 ".repeat(1_200);
    const cleanedOverMax = cleanConfirmedPlanText(overMaxPlan, 3_600);
    expect(cleanedOverMax.length).toBe(3_601);
    expect(cleanedOverMax.endsWith("…")).toBe(true);
  });

  it("recognizes Chinese short follow-ups and Chinese plan-anchor n-gram overlap cleanly", async () => {
    expect(isShortFollowUpMessage("继续")).toBe(true);
    expect(isShortFollowUpMessage("继续啊")).toBe(true);
    expect(isShortFollowUpMessage("好的")).toBe(true);
    expect(isShortFollowUpMessage("好的呀")).toBe(true);
    expect(isShortFollowUpMessage("可以")).toBe(true);
    expect(isShortFollowUpMessage("再改一下")).toBe(true);
    expect(isShortFollowUpMessage("continue")).toBe(true);
    expect(isShortFollowUpMessage("好想新建一个项目")).toBe(false);

    const anchor = {
      userRequirements: ["搭建番茄钟计时器与看板视图"],
      planText: "设计响应式番茄钟面板，包含专注计时与休息提醒功能。",
    };
    expect(matchesAnchoredPlan("把番茄钟的休息提醒时间改成五分钟", anchor, 0.9)).toBe(true);
    expect(matchesAnchoredPlan("帮我排查一下数据库连接池泄漏问题", anchor, 0.9)).toBe(false);

    // "继续啊" with high topicShiftP=0.92 must NOT trigger auto_fresh.
    const dir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let freshCount = 0;
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async () => ({
        ok: true,
        provider: "test-local",
        answers: {
          intentClarity: { choice: "clear_small", pTop: 0.9 },
          topicShift: { p: 0.92 },
          needsIsolatedExec: { p: 0.05 },
          taskDifficulty: { choice: "trivial", pTop: 0.9 },
        },
      }),
    });
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => [
        { role: "user", text: "搭建番茄钟面板" },
        { role: "assistant", text: "已完成第一步。" },
      ],
      getContextUsagePct: () => ({ pct: 12 }),
      hasWorkspaceDiff: () => false,
      startFresh: () => {
        freshCount += 1;
        return { id: `fresh-${freshCount}` };
      },
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });
    store.patchThread("t-zh-follow", { phase: "direct", turnsSinceFreshOrCompact: 2 });
    const out = await engine.beforeUserTurn({ botId: "b1", threadId: "t-zh-follow", text: "继续啊" });
    expect(out.decision?.action).toBe("passthrough");
    expect(freshCount).toBe(0);
  });

  it("self-heals dead running/verifying cards on restart/state-read/beforeTurn so '继续啊' resumes instead of locking main chat", async () => {
    const dir = makeTempDir();
    const aliveWorkers = new Set<string>();
    const sentToWorkers: Array<{ workerThreadId: string; text: string }> = [];
    const broadcasts: unknown[] = [];
    let sendShouldSucceed = true;

    const lc = createSessionLifecycle({
      dataDir: dir,
      appVersion: () => "0.2.0",
      controlPlaneUrl: () => null,
      gatewayBaseUrl: () => null,
      userToken: () => null,
      defaultPolicy: DEFAULT_HARNESS_POLICY,
      getRecentExchanges: () => [],
      getThreadMeta: () => ({ driverKind: "codex", model: "gpt-4.1", place: "cloud", contextPct: 10 }),
      hasWorkspaceDiff: () => false,
      isWorkerAlive: (_botId, workerThreadId) => aliveWorkers.has(workerThreadId),
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async ({ workerThreadId, text }) => {
        sentToWorkers.push({ workerThreadId, text });
        return sendShouldSucceed;
      },
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastLifecycle: (ev) => {
        broadcasts.push(ev);
      },
      botIdForMainThread: (tid) => (tid.startsWith("th-") ? "b1" : undefined),
      readBody: async () => ({}),
      mayChat: (auth, botId) => (auth as { allowBot?: string })?.allowBot !== `deny:${botId}`,
      isOwnerOrAdmin: (auth) => Boolean((auth as { admin?: boolean })?.admin),
    });

    // Seed dead running card and dead verifying card (simulating persisted state.json across server restart).
    lc.store.patchThread("th-dead-run", {
      phase: "executing_isolated",
      isolatedTask: {
        mainThreadId: "th-dead-run",
        workerThreadId: "w-dead-run",
        brief: "Build widget",
        status: "running",
        recentSteps: [],
        updatedAt: 100,
      },
    });
    lc.store.patchThread("th-dead-verify", {
      phase: "verifying",
      isolatedTask: {
        mainThreadId: "th-dead-verify",
        workerThreadId: "w-dead-verify",
        brief: "Verify widget",
        status: "verifying",
        recentSteps: [],
        updatedAt: 100,
      },
    });
    lc.store.patchThread("th-live-run", {
      phase: "executing_isolated",
      isolatedTask: {
        mainThreadId: "th-live-run",
        workerThreadId: "w-live-run",
        brief: "Live task",
        status: "running",
        recentSteps: [],
        updatedAt: 100,
      },
    });
    aliveWorkers.add("w-live-run");

    // D13: GET /state is strictly read-only (no dead-worker mutation or SSE broadcast side effects).
    broadcasts.length = 0;
    const invokeState = async (urlStr: string, auth: unknown) => {
      let status = 0;
      let body: { snapshot?: { phase?: string; isolatedTask?: { status?: string } }; error?: string } = {};
      await lc.handleRoute({
        req: {} as IncomingMessage,
        res: {} as ServerResponse,
        path: new URL(`http://127.0.0.1${urlStr}`).pathname,
        url: new URL(`http://127.0.0.1${urlStr}`),
        method: "GET",
        auth,
        json: (_r, s, b) => {
          status = s;
          body = b as typeof body;
          return true;
        },
        pass: Symbol("pass"),
      });
      return { status, body };
    };

    const readOnlyRes = await invokeState("/api/ext/session-lifecycle/state?threadId=th-dead-verify", { admin: true });
    expect(readOnlyRes.status).toBe(200);
    expect(readOnlyRes.body.snapshot?.phase).toBe("verifying");
    expect(readOnlyRes.body.snapshot?.isolatedTask?.status).toBe("verifying");
    expect(lc.store.getThread("th-dead-verify").phase).toBe("verifying");
    expect(broadcasts).toHaveLength(0);

    // D13 auth & IDOR negative matrix on GET /state and GET /api/ext/feature-eval/assignments.
    expect((await invokeState("/api/ext/session-lifecycle/state?threadId=th-dead-verify", null)).status).toBe(403);
    expect((await invokeState("/api/ext/session-lifecycle/state?threadId=th-dead-verify", undefined)).status).toBe(403);
    expect(
      (await invokeState("/api/ext/session-lifecycle/state?botId=b1", { admin: false, allowBot: "deny:b1" })).status,
    ).toBe(403);
    expect(
      (await invokeState("/api/ext/session-lifecycle/state?botId=b2&threadId=th-dead-verify", { admin: true })).status,
    ).toBe(400);
    expect(
      (await invokeState("/api/ext/session-lifecycle/state?threadId=unknown-thread", { admin: false })).status,
    ).toBe(403);
    expect((await invokeState("/api/ext/session-lifecycle/state", { admin: false })).status).toBe(403);
    expect((await invokeState("/api/ext/session-lifecycle/state", { admin: true })).status).toBe(200);
    expect((await invokeState("/api/ext/feature-eval/assignments", null)).status).toBe(403);
    expect((await invokeState("/api/ext/feature-eval/assignments", undefined)).status).toBe(403);

    // Dead verifying card heals cleanly via reconcileAllDeadWorkers() / start().
    lc.engine.reconcileAllDeadWorkers((tid) => (tid.startsWith("th-") ? "b1" : undefined));
    expect(lc.store.getThread("th-dead-verify").phase).toBe("awaiting_fix");
    expect(lc.store.getThread("th-dead-verify").isolatedTask?.status).toBe("stopped");

    // Live worker remains guarded read-only.
    const liveConcurrent = await lc.beforeUserTurn({ botId: "b1", threadId: "th-live-run", text: "继续啊" });
    expect(liveConcurrent.kind).toBe("proceed");
    expect(liveConcurrent.planReadOnly).toBe(true);

    // Dead running worker heals on beforeUserTurn and resumes seamlessly on "继续啊"!
    const healedResume = await lc.beforeUserTurn({ botId: "b1", threadId: "th-dead-run", text: "继续啊" });
    expect(healedResume.kind).toBe("handled_by_worker");
    expect(healedResume.decision?.action).toBe("resume_isolated");
    expect(sentToWorkers).toEqual([{ workerThreadId: "w-dead-run", text: "继续啊" }]);

    // If start() runs with another dead card, reconcileAllDeadWorkers heals it on startup.
    lc.store.patchThread("th-boot-dead", {
      phase: "executing_isolated",
      isolatedTask: {
        mainThreadId: "th-boot-dead",
        workerThreadId: "w-boot-dead",
        brief: "Boot dead",
        status: "running",
        recentSteps: [],
        updatedAt: 100,
      },
    });
    lc.start();
    lc.close();
    expect(lc.store.getThread("th-boot-dead").phase).toBe("awaiting_fix");
    expect(lc.store.getThread("th-boot-dead").isolatedTask?.status).toBe("stopped");

    // If sendToWorker returns false (task deleted), cleanly falls back to direct mode.
    sendShouldSucceed = false;
    const fallbackOut = await lc.beforeUserTurn({ botId: "b1", threadId: "th-boot-dead", text: "你好" });
    expect(fallbackOut.kind).toBe("proceed");
    expect(fallbackOut.planReadOnly).toBe(false);
    expect(lc.store.getThread("th-boot-dead").phase).toBe("direct");
  });

  it("records isolated telemetry durationMs from card.startedAt and preserves numeric token stats in FeatureEval context", async () => {
    const dir = makeTempDir();
    const workspaceDir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let clock = 1_000_000;
    const fetchCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_tok_1234567890",
      now: () => clock,
      fetchImpl: async (url, init) => {
        const target = String(url);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        fetchCalls.push({ url: target, body });
        if (target.endsWith("/harness/capabilities")) {
          return new Response(JSON.stringify({ available: true, provider: "workersai", model: "edge-decider" }), {
            status: 200,
          });
        }
        if (target.endsWith("/harness/decide")) {
          return new Response(
            JSON.stringify({
              answers: {
                intentClarity: { choice: "clear_actionable", probabilities: { clear_actionable: 0.95 } },
                topicShift: { noul: 0.02 },
                needsIsolatedExec: { noul: 0.92 },
                taskDifficulty: { choice: "deep_reasoning", probabilities: { deep_reasoning: 0.9 } },
                executionKind: { choice: "research_or_audit", probabilities: { research_or_audit: 0.9 } },
                verificationTier: { choice: "checkpoint", probabilities: { checkpoint: 0.9 } },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      },
    });
    await judge.refreshCapabilities(true);

    const engine = new SessionLifecycleEngine({
      store,
      judge,
      now: () => clock,
      getRecentExchanges: () => [],
      getContextUsagePct: () => ({ pct: 20, tokens: 12_000, instanceId: "openai" }),
      getThreadRuntime: () => ({
        driverKind: "codex",
        model: "gpt-4.1",
        place: "cloud",
        contextPct: 20,
        contextTokens: 12_000,
        windowTokens: 400_000,
        offeredEffortLevels: ["minimal", "high"],
        supportsModelVariants: false,
        catalogModels: [{ id: "gpt-4.1", provider: "openai", tier: "balanced" }],
        cacheStats: { input: 10_000, cachedInput: 8_000, output: 500 },
      }),
      getWorkspaceDir: () => workspaceDir,
      hasWorkspaceDiff: () => false,
      runIndependentAudit: async () => ({
        text: '{"verdict":"pass","summary":"Audit complete","checks":[],"gaps":[]}',
        provider: "codex",
      }),
      startFresh: () => null,
      spawnEphemeralWorker: async ({ onWorkerCreated }) => {
        onWorkerCreated?.("w-tel-1");
        return { workerThreadId: "w-tel-1" };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    const start = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-tel",
      text: "深度审计所有子模块的路由安全边界并整理报告",
    });
    expect(start.kind).toBe("handled_by_worker");
    expect(store.getThread("t-tel").isolatedTask?.startedAt).toBe(1_000_000);
    const decideBody = fetchCalls.find((c) => c.url.endsWith("/harness/decide"))?.body as
      | { runtime?: Record<string, unknown> }
      | undefined;
    expect(decideBody?.runtime).toMatchObject({
      offeredEffortLevels: ["minimal", "high"],
      supportsModelVariants: false,
      tierHint: "balanced",
    });

    // Advance clock 15 seconds while worker runs; enter_verifying updates lastDecision.at to 1_015_000,
    // yet durationMs must still report >= 15_000ms from card.startedAt!
    clock += 15_000;
    await engine.afterTurn({
      botId: "b1",
      threadId: "w-tel-1",
      ok: true,
      stopped: false,
      replyText: "已完成安全边界审计，无文件修改。",
    });
    await vi.waitFor(() => {
      const tel = fetchCalls.find((c) => c.url.endsWith("/harness/telemetry"));
      expect(tel).toBeDefined();
    });
    const telBody = fetchCalls.find((c) => c.url.endsWith("/harness/telemetry"))?.body;
    expect(telBody?.outcome).toBe("verified_pass");
    expect(telBody?.durationMs).toBe(15_000);

    const evalCtx = collectSessionLifecycleContext({
      appVersion: "0.2.0",
      releaseVersion: "0.2.0",
      driverKind: "codex",
      model: "gpt-4.1",
      place: "cloud",
      targetKind: "isolated_task",
      contextMode: "full_redacted",
      snapshot: store.getThread("t-tel"),
      contextTokens: 12_000,
      windowTokens: 400_000,
      cacheStats: { input: 10_000, cachedInput: 8_000, output: 500 },
      recentExchanges: [{ role: "user", text: "token=sk-1234567890abcdef1234" }],
    });
    expect(evalCtx.contextStats).toEqual({
      contextTokens: 12_000,
      windowTokens: 400_000,
      cacheReadInputTokens: 8_000,
      inputTokens: 10_000,
      outputTokens: 500,
    });
  });

  it("emits failureKind=infra with thinkingBalance=unknown on worker stream failure, and failureKind=quality with underthinking on verification failure", async () => {
    const dir = makeTempDir();
    const workspaceDir = makeTempDir();
    const store = new SessionLifecycleStore(dir);
    let clock = 2_000_000;
    const telemetryEvents: Array<Record<string, unknown>> = [];

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => "pg_tok_1234567890",
      now: () => clock,
      fetchImpl: async (url, init) => {
        const target = String(url);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        if (target.endsWith("/harness/capabilities")) {
          return new Response(JSON.stringify({ available: true, provider: "workersai", model: "edge-decider" }), {
            status: 200,
          });
        }
        if (target.endsWith("/harness/decide")) {
          return new Response(
            JSON.stringify({
              answers: {
                intentClarity: { choice: "clear_actionable", probabilities: { clear_actionable: 0.94 } },
                topicShift: { noul: 0.02 },
                needsIsolatedExec: { noul: 0.92 },
                taskDifficulty: { choice: "standard", probabilities: { standard: 0.9 } },
                executionKind: { choice: "workspace_build", probabilities: { workspace_build: 0.92 } },
                verificationTier: { choice: "checkpoint", probabilities: { checkpoint: 0.9 } },
              },
            }),
            { status: 200 },
          );
        }
        if (target.endsWith("/harness/telemetry") && body) {
          telemetryEvents.push(body);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      },
    });
    await judge.refreshCapabilities(true);
    judge.setPolicyForTests({
      ...DEFAULT_HARNESS_POLICY,
      verification: {
        ...DEFAULT_HARNESS_POLICY.verification!,
        checkpointMaxAutoFixRounds: 0,
      },
    });

    let workerSeq = 0;
    const engine = new SessionLifecycleEngine({
      store,
      judge,
      now: () => clock,
      getRecentExchanges: () => [
        { role: "user", text: "之前讨论的配置文件调整" },
        { role: "assistant", text: "好的，请说明具体需求。" },
      ],
      getContextUsagePct: () => ({ pct: 20, tokens: 12_000, instanceId: "openai" }),
      getThreadRuntime: () => ({
        driverKind: "codex",
        model: "gpt-4.1",
        place: "cloud",
        contextPct: 20,
        cacheStats: { input: 2_000, cachedInput: 1_000, output: 150 },
      }),
      getWorkspaceDir: () => workspaceDir,
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async ({ onWorkerCreated }) => {
        workerSeq += 1;
        const workerId = `w-fail-${workerSeq}`;
        onWorkerCreated?.(workerId);
        return { workerThreadId: workerId };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // Path A: Worker runtime / stream failure must NOT count as underthinking.
    const infraRun = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-infra-fail",
      text: "帮我调整 config.json 的重连参数",
    });
    expect(infraRun.kind).toBe("handled_by_worker");
    clock += 3_000;
    await engine.afterTurn({
      botId: "b1",
      threadId: infraRun.workerThreadId!,
      ok: false,
      stopped: false,
      replyText: "",
      errorText: "Stream ended before completion",
    });
    await vi.waitFor(() => expect(telemetryEvents).toHaveLength(1));
    expect(telemetryEvents[0]).toMatchObject({
      outcome: "failed",
      phase: "executing_isolated",
      difficulty: "standard",
      failureKind: "infra",
      thinkingBalance: "unknown",
    });
    expect(telemetryEvents[0]?.thinkingBalance).not.toBe("underthinking");

    // Path B: Verification failure on standard difficulty still marks failureKind=quality and underthinking.
    const qualityRun = await engine.beforeUserTurn({
      botId: "b1",
      threadId: "t-quality-fail",
      text: "帮我新增一个工具函数并加上测试",
    });
    expect(qualityRun.kind).toBe("handled_by_worker");
    clock += 4_000;
    await engine.afterTurn({
      botId: "b1",
      threadId: qualityRun.workerThreadId!,
      ok: true,
      stopped: false,
      replyText: "Done.",
    });
    await vi.waitFor(() => expect(telemetryEvents).toHaveLength(2));
    expect(telemetryEvents[1]).toMatchObject({
      outcome: "failed",
      phase: "verifying",
      difficulty: "standard",
      failureKind: "quality",
      thinkingBalance: "underthinking",
    });
  });

  it("enforces POST auth, ownership, and IDOR validation across thread actions, retry, feedback, and toggle (P2-2)", async () => {
    const dir = makeTempDir();
    let nextBody: unknown = {};
    const lc = createTestLifecycle({
      dataDir: dir,
      botIdForMainThread: (tid) => (tid === "th-a" ? "bot-a" : tid === "th-b" ? "bot-b" : undefined),
      readBody: async () => nextBody,
      mayChat: (auth, botId) => (auth as { allow?: string[] } | null)?.allow?.includes(botId) ?? false,
    });

    const invokePost = async (urlStr: string, auth: unknown, body: unknown) => {
      nextBody = body;
      const url = new URL(`http://127.0.0.1${urlStr}`);
      let status = 0;
      let resBody: unknown = null;
      await lc.handleRoute({
        req: {} as IncomingMessage,
        res: {} as ServerResponse,
        path: url.pathname,
        url,
        method: "POST",
        auth,
        json: (_r, s, b) => {
          status = s;
          resBody = b;
          return true;
        },
        pass: Symbol("pass"),
      });
      return { status, body: resBody };
    };

    const userA = { admin: false, allow: ["bot-a"] };
    const adminAll = { admin: true, allow: ["bot-a", "bot-b"] };

    const threadActionPaths = [
      "/api/ext/session-lifecycle/skip-clarify",
      "/api/ext/session-lifecycle/stop-isolated",
      "/api/ext/session-lifecycle/abandon-isolated",
      "/api/ext/session-lifecycle/accept-isolated",
      "/api/ext/session-lifecycle/verify-isolated",
      "/api/ext/session-lifecycle/undo-fresh",
    ];
    for (const actionPath of threadActionPaths) {
      expect((await invokePost(actionPath, null, { botId: "bot-a", threadId: "th-a" })).status, `${actionPath}:null`).toBe(403);
      expect((await invokePost(actionPath, undefined, { botId: "bot-a", threadId: "th-a" })).status, `${actionPath}:undef`).toBe(403);
      expect((await invokePost(actionPath, userA, { botId: "bot-a", threadId: "th-b" })).status, `${actionPath}:cross-thread`).toBe(400);
      expect((await invokePost(actionPath, userA, { botId: "bot-a", threadId: "th-unknown" })).status, `${actionPath}:unknown`).toBe(403);
      expect((await invokePost(actionPath, userA, { botId: "   ", threadId: "th-a" })).status, `${actionPath}:blank-bot`).toBe(400);
      expect((await invokePost(actionPath, userA, { botId: "bot-a", threadId: "   " })).status, `${actionPath}:blank-thread`).toBe(400);
      expect((await invokePost(`${actionPath}?botId=bot-b`, userA, { botId: "bot-a", threadId: "th-a" })).status, `${actionPath}:q-mismatch`).toBe(400);
    }

    // retry-with-model IDOR & auth guards
    const retryPayload = {
      botId: "bot-a",
      threadId: "th-a",
      messageId: "m1",
      modelSelection: { instanceId: "inst-1", model: "gpt-4.1" },
    };
    expect((await invokePost("/api/ext/session-lifecycle/retry-with-model", null, retryPayload)).status).toBe(403);
    expect(
      (await invokePost("/api/ext/session-lifecycle/retry-with-model", userA, { ...retryPayload, threadId: "th-b" })).status,
    ).toBe(400);
    expect(
      (await invokePost("/api/ext/session-lifecycle/retry-with-model", userA, { ...retryPayload, threadId: "th-unknown" })).status,
    ).toBe(403);

    // feature-eval/feedback IDOR, whitespace & auth guards
    const evalPayload = {
      featureKey: "session-lifecycle",
      releaseVersion: "0.2.0",
      targetKind: "message",
      botId: "bot-a",
      threadId: "th-a",
      contextMode: "metadata_only",
      rating: "good",
      previewOnly: true,
    };
    expect((await invokePost("/api/ext/feature-eval/feedback", null, evalPayload)).status).toBe(403);
    expect((await invokePost("/api/ext/feature-eval/feedback", userA, { ...evalPayload, threadId: "th-b" })).status).toBe(400);
    expect((await invokePost("/api/ext/feature-eval/feedback", userA, { ...evalPayload, threadId: "th-unknown" })).status).toBe(403);
    expect((await invokePost("/api/ext/feature-eval/feedback", userA, { ...evalPayload, botId: "   " })).status).toBe(400);
    expect((await invokePost("/api/ext/feature-eval/feedback", userA, evalPayload)).status).toBe(200);

    // toggle auth & cross-bot threadId checks
    expect((await invokePost("/api/ext/session-lifecycle/toggle", null, { botId: "bot-a", enabled: false })).status).toBe(403);
    expect(
      (await invokePost("/api/ext/session-lifecycle/toggle?threadId=th-b", userA, { botId: "bot-a", threadId: "th-a", enabled: false })).status,
    ).toBe(400);
    expect(
      (await invokePost("/api/ext/session-lifecycle/toggle", adminAll, { botId: "bot-a", threadId: "th-b", enabled: false })).status,
    ).toBe(400);
    expect(
      (await invokePost("/api/ext/session-lifecycle/toggle", userA, { botId: "bot-a", threadId: "th-unknown", enabled: false })).status,
    ).toBe(403);
    expect(
      (await invokePost("/api/ext/session-lifecycle/toggle", userA, { botId: "bot-a", threadId: "th-a", enabled: false })).status,
    ).toBe(200);
  });

  it("exposes feature-eval assignments in route allowlists, gates ?refresh=1 to admins, and coalesces concurrent fetches (NEW-P1-3)", async () => {
    expect(PACEGATE_LIFECYCLE_READ_EXT_ROUTES).toContain(FEATURE_EVAL_ASSIGNMENTS_PATH);
    expect(PACEGATE_LIFECYCLE_READ_EXT_ROUTES).toHaveLength(3);
    expect(PACEGATE_LIFECYCLE_EXT_ROUTES).toContain(FEATURE_EVAL_ASSIGNMENTS_PATH);
    expect(PACEGATE_LIFECYCLE_EXT_ROUTES).toHaveLength(12);

    let upstreamCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      upstreamCalls += 1;
      if (upstreamCalls === 1) await firstGate;
      return makeEvalAssignmentsResponse("session-lifecycle", `0.${upstreamCalls}.0`);
    });

    const client = new FeatureEvalClient({
      controlPlaneUrl: () => "https://eval.example.com",
      userToken: () => "tok-assignments-123456",
      fetchImpl,
      now: () => 1_700_000_000_000,
    });

    // Single-flight coalescing across concurrent callers
    const p1 = client.getAssignments(false);
    const p2 = client.getAssignments(false);
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(upstreamCalls).toBe(1);
    expect(r1).toEqual(r2);

    // clearCache drops stale in-flight cache population
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    const staleClient = new FeatureEvalClient({
      controlPlaneUrl: () => "https://eval.example.com",
      userToken: () => "tok-stale-123456",
      fetchImpl: vi.fn<typeof fetch>(async () => {
        await staleGate;
        return makeEvalAssignmentsResponse("stale", "0.0.1");
      }),
      now: () => 1_700_000_000_000,
    });
    const inFlight = staleClient.getAssignments(true);
    staleClient.clearCache();
    releaseStale();
    await inFlight;
    expect(
      (staleClient as unknown as { cache: unknown }).cache,
    ).toBeNull();

    // Route ?refresh=1 restricted to owner/admin
    let routeFetches = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      routeFetches += 1;
      return makeEvalAssignmentsResponse("session-lifecycle", `v${routeFetches}`);
    });
    try {
      const lifecycle = createTestLifecycle({
        controlPlaneUrl: () => "https://eval.example.com",
        userToken: () => "tok-route-123456",
      });

      const callAssignments = async (refresh: boolean, auth: { admin: boolean }) => {
        let statusCode = 0;
        let body: unknown = null;
        const url = new URL(`http://localhost${FEATURE_EVAL_ASSIGNMENTS_PATH}${refresh ? "?refresh=1" : ""}`);
        await lifecycle.handleRoute({
          req: {} as IncomingMessage,
          res: {} as ServerResponse,
          path: url.pathname,
          url,
          method: "GET",
          auth,
          json: (_target, status, payload) => {
            statusCode = status;
            body = payload;
            return true;
          },
          pass: Symbol("pass"),
        });
        return { statusCode, body };
      };

      expect((await callAssignments(false, { admin: false })).statusCode).toBe(200);
      expect(routeFetches).toBe(1);
      expect((await callAssignments(true, { admin: false })).statusCode).toBe(200);
      expect(routeFetches).toBe(1);
      expect((await callAssignments(true, { admin: true })).statusCode).toBe(200);
      expect(routeFetches).toBe(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("prevents a slower non-forced getAssignments(false) from overwriting a newer forceRefresh cache (Harbor QA P2-1)", async () => {
    let calls = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      calls += 1;
      if (calls === 1) {
        await slowGate;
        return makeEvalAssignmentsResponse("session-lifecycle", "v1-slow");
      }
      return makeEvalAssignmentsResponse("session-lifecycle", "v2-fresh");
    });
    const raceClient = new FeatureEvalClient({
      controlPlaneUrl: () => "https://eval.example.com",
      userToken: () => "tok-race-123456",
      fetchImpl,
      now: () => 1_700_000_000_000,
    });

    const slow = raceClient.getAssignments(false);
    const fresh = await raceClient.getAssignments(true);
    expect(fresh[0]?.releaseVersion).toBe("v2-fresh");

    releaseSlow();
    expect((await slow)[0]?.releaseVersion).toBe("v1-slow");

    const cached = await raceClient.getAssignments(false);
    expect(cached[0]?.releaseVersion).toBe("v2-fresh");
    expect(calls).toBe(2);
  });
});
