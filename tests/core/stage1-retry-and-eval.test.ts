import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectSessionLifecycleContext, FeatureEvalClient } from "../../packages/core/eval-client.ts";
import {
  createPaceGateHost,
  createSessionLifecycle,
  PACEGATE_LIFECYCLE_EXT_ROUTES,
  SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH,
} from "../../packages/core/index.ts";
import { SessionLifecycleStore } from "../../packages/core/state-store.ts";
import type { HarnessHostAdapter } from "../../packages/shared/contracts.ts";
import type { ExecutionTraceSummary } from "../../packages/shared/execution-trace.ts";

const createdDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pacegate-stage1-"));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    rmSync(createdDirs.pop()!, { recursive: true, force: true });
  }
});

async function invokeRoute(
  lifecycle: ReturnType<typeof createSessionLifecycle>,
  method: string,
  pathWithQuery: string,
  auth: unknown = { allow: true },
) {
  const url = new URL(`http://127.0.0.1${pathWithQuery}`);
  let outStatus = 0;
  let outBody: unknown = null;
  const handled = await lifecycle.handleRoute({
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
}

describe("Stage 1 retry-with-model route and message-scoped feature-eval attribution", () => {
  it("exposes canonical route list and enforces auth, strict schema, 501 fallback, and 400/409/200 host outcomes", async () => {
    expect(PACEGATE_LIFECYCLE_EXT_ROUTES).toContain(SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH);
    expect(PACEGATE_LIFECYCLE_EXT_ROUTES).toContain("/api/ext/feature-eval/feedback");

    let nextBody: unknown = null;
    const baseDeps = (
      retryReadOnlyReply?: Parameters<typeof createSessionLifecycle>[0]["retryReadOnlyReply"],
    ) =>
      createSessionLifecycle({
        dataDir: makeTempDir(),
        appVersion: () => "0.3.0",
        controlPlaneUrl: () => null,
        gatewayBaseUrl: () => null,
        userToken: () => null,
        getRecentExchanges: () => [],
        getThreadMeta: () => ({ driverKind: "codex", model: "model-balanced", place: "cloud", contextPct: 12 }),
        hasWorkspaceDiff: () => false,
        startFresh: () => null,
        spawnEphemeralWorker: async () => null,
        sendToWorker: async () => false,
        deleteWorkerTask: () => {},
        appendMainNotice: () => {},
        scheduleWarmCompact: () => {},
        interruptWorker: async () => {},
        replayWithPriorContext: async () => {},
        broadcastLifecycle: () => {},
        botIdForMainThread: () => "bot-1",
        readBody: async () => nextBody,
        mayChat: (auth, botId) => (auth as { deny?: string })?.deny !== botId,
        isOwnerOrAdmin: () => true,
        retryReadOnlyReply,
      });

    // 1. Old host without retryReadOnlyReply returns 501 for silent degradation
    const unimplementedHost = baseDeps(undefined);
    nextBody = {
      botId: "bot-1",
      threadId: "th-1",
      messageId: "msg-1",
      modelSelection: { instanceId: "inst-b", model: "model-flagship" },
    };
    const res501 = await invokeRoute(
      unimplementedHost,
      "POST",
      `${SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH}?threadId=th-1`,
    );
    expect(res501.handled).toBe(true);
    expect(res501.status).toBe(501);

    // 2. Host with retryReadOnlyReply wired
    const capturedInputs: unknown[] = [];
    let hostOutcome: Awaited<ReturnType<NonNullable<Parameters<typeof createSessionLifecycle>[0]["retryReadOnlyReply"]>>> =
      {
        ok: true,
        parentId: "user-msg-1",
        messageId: "msg-1",
        retryMessageId: "msg-2",
        branchCreated: true,
      };
    let throwError: unknown = null;
    const host = baseDeps(async (input) => {
      capturedInputs.push(input);
      if (throwError) throw throwError;
      return hostOutcome;
    });

    // Strict payload validation rejects extra unknown properties and mismatched query params
    nextBody = {
      botId: "bot-1",
      threadId: "th-1",
      messageId: "msg-1",
      modelSelection: { instanceId: "inst-b", model: "model-flagship" },
      extraUnexpected: true,
    };
    expect((await invokeRoute(host, "POST", SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH)).status).toBe(400);

    nextBody = {
      botId: "bot-1",
      threadId: "th-1",
      messageId: "msg-1",
      modelSelection: { instanceId: "inst-b", model: "model-flagship" },
    };
    expect((await invokeRoute(host, "POST", `${SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH}?botId=other-bot`)).status).toBe(400);
    expect((await invokeRoute(host, "POST", `${SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH}?threadId=other-th`)).status).toBe(400);

    // Forbidden botId returns 403 before calling host callback
    const res403 = await invokeRoute(host, "POST", `${SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH}?threadId=th-1`, {
      deny: "bot-1",
    });
    expect(res403.status).toBe(403);
    expect(capturedInputs).toHaveLength(0);

    // Happy path forwards modelSelection, routeKey, auth and returns 200 branchCreated
    nextBody = {
      botId: "bot-1",
      threadId: "th-1",
      messageId: "msg-1",
      modelSelection: { instanceId: "inst-b", model: "model-flagship", variant: "high", effort: "high" },
      routeKey: "inst-b::model-flagship",
    };
    const res200 = await invokeRoute(host, "POST", `${SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH}?threadId=th-1`, {
      userId: "u1",
    });
    expect(res200.status).toBe(200);
    expect(res200.body).toEqual({
      ok: true,
      parentId: "user-msg-1",
      messageId: "msg-1",
      retryMessageId: "msg-2",
      branchCreated: true,
    });
    expect(capturedInputs[0]).toEqual({
      botId: "bot-1",
      threadId: "th-1",
      messageId: "msg-1",
      modelSelection: { instanceId: "inst-b", model: "model-flagship", variant: "high", effort: "high" },
      routeKey: "inst-b::model-flagship",
      auth: { userId: "u1" },
    });

    // Structured 409 fail-closed rejection (busy or mutating turn)
    hostOutcome = {
      ok: false,
      status: 409,
      error: "Turn had workspace mutations.",
      code: "not_read_only",
      reasons: ["mutating_tool_call"],
      blockingTools: ["edit_file"],
    };
    const res409 = await invokeRoute(host, "POST", `${SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH}?threadId=th-1`);
    expect(res409.status).toBe(409);
    expect(res409.body).toEqual({
      ok: false,
      error: "Turn had workspace mutations.",
      code: "not_read_only",
      reasons: ["mutating_tool_call"],
      blockingTools: ["edit_file"],
    });

    // Host 400 incompatible route rejection
    hostOutcome = {
      ok: false,
      status: 400,
      error: "Target route violates exclusivity guardrail.",
      code: "exclusivity_blocked",
    };
    expect((await invokeRoute(host, "POST", `${SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH}?threadId=th-1`)).status).toBe(400);

    // Host 404 missing bot/thread/message pass-through (returned & thrown)
    hostOutcome = {
      ok: false,
      status: 404,
      error: "Target message not found.",
      code: "message_not_found",
    };
    const res404Returned = await invokeRoute(host, "POST", `${SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH}?threadId=th-1`);
    expect(res404Returned.status).toBe(404);
    expect(res404Returned.body).toEqual({
      ok: false,
      error: "Target message not found.",
      code: "message_not_found",
    });

    throwError = Object.assign(new Error("Thread not found."), { status: 404 });
    const res404Thrown = await invokeRoute(host, "POST", `${SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH}?threadId=th-1`);
    expect(res404Thrown.status).toBe(404);
    expect(res404Thrown.body).toEqual({
      ok: false,
      error: "Thread not found.",
    });

    // Unexpected throw returns sanitized 500
    throwError = new Error("internal secret stack");
    const res500 = await invokeRoute(host, "POST", `${SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH}?threadId=th-1`);
    expect(res500.status).toBe(500);
    expect(res500.body.error).toBe("Failed to retry reply with selected model.");
  });

  it("binds authoritative messageId, decisionId, and sanitized execution into feature-eval feedback under 64 KiB cap", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    let nextBody: unknown = null;

    const authoritativeTrace: ExecutionTraceSummary = {
      model: "model-balanced",
      channelLabel: "PoolA (alice@example.com)",
      routeKey: "inst-a::model-balanced",
      decisionId: "dec_server_99",
      selectionSource: "harness",
      strategy: "balanced",
      ttftMs: 240,
      durationMs: 1_900,
      inputTokens: 1_000,
      outputTokens: 250,
      cachedInputTokens: 600,
      reason: "selected via PoolA · bob@corp.example",
      readOnlyRetryable: true,
    };

    const adapter: HarnessHostAdapter = {
      getAuthContext: () => ({
        gatewayBaseUrl: "https://gateway.example.com/v1",
        controlPlaneUrl: "https://control.example.com/",
        userToken: "tok_eval_1234567890",
        appVersion: "0.3.0",
      }),
      getThreadContext: () => ({
        driverKind: "codex",
        model: "model-balanced",
        place: "cloud",
        contextPct: 24,
        contextTokens: 8_000,
        windowTokens: 200_000,
      }),
      getRecentExchanges: () => [
        { role: "user", text: "Check alice@example.com with sk-1234567890abcdef1234" },
        { role: "assistant", text: "A".repeat(70_000) },
      ],
      getMessageExecution: (_botId, _threadId, messageId) =>
        messageId === "msg-server" ? authoritativeTrace : undefined,
      retryReadOnlyReply: async ({ messageId }) => ({
        ok: true,
        parentId: "u-0",
        messageId,
        retryMessageId: "msg-retry",
        branchCreated: true,
      }),
      forbiddenEvalIdPrefixes: ["prv_"],
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnIsolatedWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      interruptWorker: async () => {},
      scheduleWarmCompact: () => {},
      appendMainNotice: () => {},
      broadcastLifecycle: () => {},
    };

    const lifecycle = createSessionLifecycle({
      dataDir: makeTempDir(),
      appVersion: () => adapter.getAuthContext().appVersion,
      controlPlaneUrl: () => adapter.getAuthContext().controlPlaneUrl,
      gatewayBaseUrl: () => adapter.getAuthContext().gatewayBaseUrl,
      userToken: () => adapter.getAuthContext().userToken,
      getRecentExchanges: adapter.getRecentExchanges,
      getMessageExecution: adapter.getMessageExecution,
      retryReadOnlyReply: adapter.retryReadOnlyReply,
      forbiddenEvalIdPrefixes: adapter.forbiddenEvalIdPrefixes,
      getThreadMeta: (b, t) => adapter.getThreadContext(b, t),
      hasWorkspaceDiff: adapter.hasWorkspaceDiff,
      startFresh: adapter.startFresh,
      spawnEphemeralWorker: async () => null,
      sendToWorker: adapter.sendToWorker,
      deleteWorkerTask: adapter.deleteWorkerTask,
      appendMainNotice: adapter.appendMainNotice,
      scheduleWarmCompact: adapter.scheduleWarmCompact,
      interruptWorker: adapter.interruptWorker,
      replayWithPriorContext: async () => {},
      broadcastLifecycle: adapter.broadcastLifecycle,
      botIdForMainThread: () => "bot-1",
      readBody: async () => nextBody,
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/v1/features/eval-feedback") && init?.body) {
          sentPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return new Response(JSON.stringify({ id: "fb-stage1", createdAt: 1796800000000 }), { status: 201 });
        }
        return new Response(JSON.stringify({ assignments: [] }), { status: 200 });
      },
    });

    // 1. Preview prefers authoritative getMessageExecution over client summary and strips emails
    nextBody = {
      featureKey: "session-lifecycle",
      releaseVersion: "0.3.0",
      targetKind: "message",
      botId: "bot-1",
      threadId: "th-1",
      contextMode: "metadata_only",
      rating: "good",
      quickTags: ["eval.tags.goodRoute"],
      userComment: "",
      previewOnly: true,
      messageId: "msg-server",
      decisionId: "dec_client_spoof",
      execution: { model: "spoofed-model", selectionSource: "user" },
    };
    const previewRes = await invokeRoute(lifecycle, "POST", "/api/ext/feature-eval/feedback?threadId=th-1");
    expect(previewRes.status).toBe(200);
    const preview = previewRes.body.preview as {
      meta: { messageId?: string; decisionId?: string; execution?: ExecutionTraceSummary };
      decision: { decisionId?: string; routeKey?: string };
    };
    expect(preview.meta.messageId).toBe("msg-server");
    expect(preview.meta.decisionId).toBe("dec_server_99");
    expect(preview.meta.execution).toMatchObject({
      model: "model-balanced",
      channelLabel: "PoolA",
      routeKey: "inst-a::model-balanced",
      decisionId: "dec_server_99",
      selectionSource: "harness",
      inputTokens: 1_000,
      outputTokens: 250,
      cachedInputTokens: 600,
      readOnlyRetryable: true,
    });
    expect(JSON.stringify(preview)).not.toContain("alice@example.com");
    expect(JSON.stringify(preview)).not.toContain("bob@corp.example");
    expect(preview.decision).toMatchObject({
      decisionId: "dec_server_99",
      routeKey: "inst-a::model-balanced",
    });

    // 2. Client fallback works when host returns undefined, while dropping forbidden prefixes (sk-, prv_)
    nextBody = {
      featureKey: "session-lifecycle",
      releaseVersion: "0.3.0",
      targetKind: "message",
      botId: "bot-1",
      threadId: "th-1",
      contextMode: "full_redacted",
      rating: "bad",
      quickTags: [],
      userComment: "Reply from alice@example.com",
      messageId: "msg-fallback",
      decisionId: "sk-1234567890abcdef1234",
      execution: {
        model: "model-fallback",
        routeKey: "prv_secret_route",
        decisionId: "prv_secret_decision",
        selectionSource: "failover",
        channelLabel: "Backup (bob@corp.example)",
        inputTokens: 420,
      },
    };
    const submitRes = await invokeRoute(lifecycle, "POST", "/api/ext/feature-eval/feedback?threadId=th-1");
    expect(submitRes.status).toBe(201);
    expect(sentPayloads).toHaveLength(1);
    const uploaded = sentPayloads[0]!;
    expect(uploaded.featureKey).toBe("session-lifecycle");
    expect(uploaded.userComment).toBe("Reply from ");
    const uploadedCtx = uploaded.capturedContext as {
      meta: { messageId?: string; decisionId?: string; execution?: ExecutionTraceSummary };
    };
    expect(uploadedCtx.meta.messageId).toBe("msg-fallback");
    expect(uploadedCtx.meta.decisionId).toBeUndefined();
    expect(uploadedCtx.meta.execution).toMatchObject({
      model: "model-fallback",
      channelLabel: "Backup",
      selectionSource: "failover",
      inputTokens: 420,
    });
    expect(uploadedCtx.meta.execution?.routeKey).toBeUndefined();
    expect(uploadedCtx.meta.execution?.decisionId).toBeUndefined();

    // 3. > 64 KiB truncation preserves meta.messageId / meta.decisionId / meta.execution and keeps body <= 64 KiB
    const store = new SessionLifecycleStore(makeTempDir());
    const hugeCtx = collectSessionLifecycleContext({
      appVersion: "0.3.0",
      releaseVersion: "0.3.0",
      driverKind: "codex",
      model: "model-balanced",
      place: "cloud",
      targetKind: "message",
      contextMode: "full_redacted",
      snapshot: {
        ...store.getThread("th-huge"),
        lastDecision: {
          at: 1,
          layer: "layer1a_edge",
          provider: "workersai",
          latencyMs: 50,
          intentClarity: "clear_actionable",
          clarityP: 0.9,
          topicShiftP: 0.05,
          action: "passthrough",
        },
      },
      recentExchanges: Array.from({ length: 6 }, () => ({ role: "assistant" as const, text: "X".repeat(12_000) })),
      messageId: "msg-huge",
      decisionId: "dec_huge_1",
      execution: {
        model: "model-balanced",
        decisionId: "dec_huge_1",
        selectionSource: "harness",
        inputTokens: 100,
      },
    });
    hugeCtx.oversizeBlob = Array.from({ length: 30 }, () => "Y".repeat(3_500));

    let capturedHugeBody = "";
    const client = new FeatureEvalClient({
      controlPlaneUrl: () => "https://control.example.com/",
      userToken: () => "tok_eval_1234567890",
      fetchImpl: async (_url, init) => {
        capturedHugeBody = String(init?.body ?? "");
        return new Response(JSON.stringify({ id: "fb-huge", createdAt: 2 }), { status: 201 });
      },
    });
    const hugeRes = await client.submitFeedback({
      featureKey: "session-lifecycle",
      releaseVersion: "0.3.0",
      targetKind: "message",
      rating: "good",
      quickTags: [],
      userComment: "",
      contextMode: "full_redacted",
      capturedContext: hugeCtx,
    });
    expect(hugeRes.ok).toBe(true);
    expect(Buffer.byteLength(capturedHugeBody, "utf8")).toBeLessThanOrEqual(64 * 1024);
    const parsedHuge = JSON.parse(capturedHugeBody) as {
      capturedContext: { truncated: boolean; meta: { messageId: string; decisionId: string; execution: { model: string } }; decision: { decisionId: string } };
    };
    expect(parsedHuge.capturedContext.truncated).toBe(true);
    expect(parsedHuge.capturedContext.meta.messageId).toBe("msg-huge");
    expect(parsedHuge.capturedContext.meta.decisionId).toBe("dec_huge_1");
    expect(parsedHuge.capturedContext.meta.execution.model).toBe("model-balanced");
    expect(parsedHuge.capturedContext.decision.decisionId).toBe("dec_huge_1");

    // 4. createPaceGateHost forwards retryReadOnlyReply cleanly
    const passSym = Symbol("pass");
    const wrapped = createPaceGateHost({
      dataDir: makeTempDir(),
      adapter,
      botIdForMainThread: () => "bot-1",
      runTurn: async () => ({ id: "m1", at: 1, role: "bot", kind: "text", text: "ok" }),
      readBody: async () => ({
        botId: "bot-1",
        threadId: "th-1",
        messageId: "msg-host",
        modelSelection: { instanceId: "inst-b", model: "model-flagship" },
      }),
      json: (res, status, body) => {
        (res as unknown as { status: number; body: unknown }).status = status;
        (res as unknown as { status: number; body: unknown }).body = body;
      },
      pass: passSym,
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });
    const fakeRes = {} as ServerResponse & { status?: number; body?: unknown };
    const routeOut = await wrapped.routeHandler({
      req: {} as IncomingMessage,
      res: fakeRes,
      path: SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH,
      url: new URL(`http://127.0.0.1${SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH}?threadId=th-1`),
      method: "POST",
      auth: {},
    });
    expect(routeOut).toBeUndefined();
    expect(fakeRes.status).toBe(200);
    expect(fakeRes.body).toEqual({
      ok: true,
      parentId: "u-0",
      messageId: "msg-host",
      retryMessageId: "msg-retry",
      branchCreated: true,
    });
  });

  it("enforces host execution priority, decisionId consistency, autoRoute redaction, and 3rd-tier <= 64 KiB meta cap", async () => {
    const store = new SessionLifecycleStore(makeTempDir());

    // P1-1 + P2-1: sanitize decision.model, autoRoute targetModel/reason/targetInstanceId, and keep decisionId consistent
    const sanitizedCtx = collectSessionLifecycleContext({
      appVersion: "0.3.0",
      releaseVersion: "0.3.0",
      driverKind: "codex",
      model: "model-balanced",
      place: "cloud",
      targetKind: "message",
      contextMode: "metadata_only",
      snapshot: {
        ...store.getThread("th-p1-1"),
        lastDecision: {
          at: 1,
          layer: "layer1a_edge",
          provider: "edge (alice@example.com)",
          model: "judge-v1 (alice@example.com)",
          latencyMs: 35,
          intentClarity: "clear_actionable",
          clarityP: 0.9,
          topicShiftP: 0.05,
          action: "passthrough",
          autoRoute: {
            applied: true,
            scope: "fresh_turn",
            difficulty: "standard",
            difficultyP: 0.8,
            targetModel: "model-pro (bob@corp.example)",
            targetInstanceId: "prv_secret_inst",
            routeKey: "inst-b::model-pro",
            decisionId: "dec_auto_9",
            reason: "routed for carol@example.org",
          },
        },
      },
      recentExchanges: [],
      messageId: "msg-consistency",
      decisionId: "sk-forbidden-input",
      execution: {
        model: "model-balanced",
        decisionId: "dec_exec_valid",
        selectionSource: "harness",
      },
      forbiddenIdPrefixes: ["prv_"],
    });

    const sanitizedMeta = sanitizedCtx.meta as {
      decisionId?: string;
      execution?: ExecutionTraceSummary;
    };
    const sanitizedDecision = sanitizedCtx.decision as {
      model?: string;
      provider?: string;
      decisionId?: string;
      autoRoute?: { targetModel?: string; targetInstanceId?: string; reason?: string; decisionId?: string };
    };
    expect(sanitizedMeta.decisionId).toBe("dec_exec_valid");
    expect(sanitizedMeta.execution?.decisionId).toBe("dec_exec_valid");
    expect(sanitizedDecision.decisionId).toBe("dec_exec_valid");
    expect(sanitizedDecision.model).toBe("judge-v1 ()");
    expect(sanitizedDecision.provider).toBe("edge ()");
    expect(sanitizedDecision.autoRoute?.targetModel).toBe("model-pro ()");
    expect(sanitizedDecision.autoRoute?.targetInstanceId).toBeUndefined();
    expect(sanitizedDecision.autoRoute?.reason).toBe("routed for");
    expect(JSON.stringify(sanitizedCtx)).not.toContain("alice@example.com");
    expect(JSON.stringify(sanitizedCtx)).not.toContain("bob@corp.example");
    expect(JSON.stringify(sanitizedCtx)).not.toContain("carol@example.org");

    const reverseConsistencyCtx = collectSessionLifecycleContext({
      appVersion: "0.3.0",
      releaseVersion: "0.3.0",
      driverKind: "codex",
      model: "model-balanced",
      place: "cloud",
      targetKind: "message",
      contextMode: "metadata_only",
      snapshot: store.getThread("th-p2-1-rev"),
      recentExchanges: [],
      messageId: "msg-consistency-rev",
      decisionId: "dec_input_valid",
      execution: {
        model: "model-balanced",
        decisionId: "sk_forbidden_exec",
        selectionSource: "user",
      },
    });
    expect((reverseConsistencyCtx.meta as { decisionId?: string }).decisionId).toBe("dec_input_valid");
    expect(
      (reverseConsistencyCtx.meta as { execution?: ExecutionTraceSummary }).execution?.decisionId,
    ).toBe("dec_input_valid");

    // P1-2: Authoritative host execution with overlong reason/email is clipped (never falls back to client spoof),
    // and authoritative host execution without decisionId is never polluted by client decisionId
    let nextBody: unknown = null;
    const lifecycle = createSessionLifecycle({
      dataDir: makeTempDir(),
      appVersion: () => "0.3.0",
      controlPlaneUrl: () => null,
      gatewayBaseUrl: () => null,
      userToken: () => null,
      getRecentExchanges: () => [],
      getMessageExecution: (_b, _t, messageId) => {
        if (messageId === "msg-overlong-host") {
          return {
            model: "model-host-auth",
            channelLabel: `${"PoolOverflow ".repeat(8)}(alice@example.com)`,
            reason: `${"Long host reason ".repeat(14)}bob@corp.example`,
            decisionId: "dec_host_auth",
            selectionSource: "harness",
          };
        }
        if (messageId === "msg-manual-host") {
          return {
            model: "model-manual-auth",
            selectionSource: "user",
            readOnlyRetryable: false,
          };
        }
        return undefined;
      },
      getThreadMeta: () => ({ driverKind: "codex", model: "model-balanced", place: "cloud", contextPct: 10 }),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastLifecycle: () => {},
      botIdForMainThread: () => "bot-1",
      readBody: async () => nextBody,
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });

    nextBody = {
      featureKey: "session-lifecycle",
      releaseVersion: "0.3.0",
      targetKind: "message",
      botId: "bot-1",
      threadId: "th-1",
      contextMode: "metadata_only",
      rating: "bad",
      quickTags: [],
      userComment: "",
      previewOnly: true,
      messageId: "msg-overlong-host",
      decisionId: "dec_client_spoof",
      execution: { model: "spoofed-client-model", selectionSource: "failover" },
    };
    const overlongPreview = await invokeRoute(lifecycle, "POST", "/api/ext/feature-eval/feedback?threadId=th-1");
    expect(overlongPreview.status).toBe(200);
    const overlongMeta = (overlongPreview.body.preview as { meta: { decisionId?: string; execution?: ExecutionTraceSummary } }).meta;
    expect(overlongMeta.decisionId).toBe("dec_host_auth");
    expect(overlongMeta.execution?.model).toBe("model-host-auth");
    expect(overlongMeta.execution?.channelLabel?.length).toBeLessThanOrEqual(64);
    expect(overlongMeta.execution?.reason?.length).toBeLessThanOrEqual(160);
    expect(JSON.stringify(overlongPreview.body)).not.toContain("alice@example.com");
    expect(JSON.stringify(overlongPreview.body)).not.toContain("bob@corp.example");

    nextBody = {
      featureKey: "session-lifecycle",
      releaseVersion: "0.3.0",
      targetKind: "message",
      botId: "bot-1",
      threadId: "th-1",
      contextMode: "metadata_only",
      rating: "good",
      quickTags: [],
      userComment: "",
      previewOnly: true,
      messageId: "msg-manual-host",
      decisionId: "dec_client_spoof",
      execution: { model: "spoofed-client-model", decisionId: "dec_client_spoof", selectionSource: "harness" },
    };
    const manualPreviewRes = await invokeRoute(lifecycle, "POST", "/api/ext/feature-eval/feedback?threadId=th-1");
    expect(manualPreviewRes.status).toBe(200);
    const manualPreview = manualPreviewRes.body.preview as {
      meta: { decisionId?: string; execution?: ExecutionTraceSummary };
      decision: { decisionId?: string } | null;
    };
    expect(manualPreview.meta.execution).toEqual({
      model: "model-manual-auth",
      selectionSource: "user",
      readOnlyRetryable: false,
    });
    expect(manualPreview.meta.decisionId).toBeUndefined();
    expect(manualPreview.meta.execution?.decisionId).toBeUndefined();
    expect(manualPreview.decision?.decisionId).toBeUndefined();

    // P1-1 + P2-2: Direct FeatureEvalClient.submitFeedback with oversized meta (> 64 KiB) + raw emails
    const capturedBodies: string[] = [];
    const directClient = new FeatureEvalClient({
      controlPlaneUrl: () => "https://control.example.com/",
      userToken: () => "tok_eval_1234567890",
      fetchImpl: async (_url, init) => {
        capturedBodies.push(String(init?.body ?? ""));
        return new Response(JSON.stringify({ id: "fb-cap", createdAt: 3 }), { status: 201 });
      },
    });

    const hugeMetaBlobs: Record<string, string> = {};
    for (let i = 0; i < 30; i += 1) {
      hugeMetaBlobs[`bloat_${i}`] = `owner=alice@example.com ${"Z".repeat(3_500)}`;
    }
    const oversizedMetaRes = await directClient.submitFeedback({
      featureKey: "session-lifecycle",
      releaseVersion: "0.3.0",
      targetKind: "message",
      rating: "bad",
      quickTags: [],
      userComment: "contact alice@example.com for logs",
      contextMode: "full_redacted",
      capturedContext: {
        meta: {
          appVersion: "0.3.0",
          releaseVersion: "0.3.0",
          driverKind: "codex",
          model: "model-balanced (alice@example.com)",
          place: "cloud",
          targetKind: "message",
          messageId: "msg-tier3",
          decisionId: "dec_tier3",
          execution: {
            model: "model-balanced (bob@corp.example)",
            channelLabel: "PoolA (carol@example.org)",
            decisionId: "dec_tier3",
            selectionSource: "harness",
            inputTokens: 800,
          },
          ...hugeMetaBlobs,
        },
        decision: { decisionId: "dec_tier3" },
      },
    });
    expect(oversizedMetaRes.ok).toBe(true);
    expect(capturedBodies).toHaveLength(1);
    const tier3Body = capturedBodies[0]!;
    expect(Buffer.byteLength(tier3Body, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(tier3Body).not.toContain("alice@example.com");
    expect(tier3Body).not.toContain("bob@corp.example");
    expect(tier3Body).not.toContain("carol@example.org");
    const parsedTier3 = JSON.parse(tier3Body) as {
      userComment: string;
      capturedContext: {
        truncated: boolean;
        meta: {
          appVersion?: string;
          releaseVersion?: string;
          driverKind?: string;
          model?: string;
          place?: string;
          targetKind?: string;
          messageId?: string;
          decisionId?: string;
          bloat_0?: string;
          execution?: ExecutionTraceSummary;
        };
      };
    };
    expect(parsedTier3.userComment).toBe("contact  for logs");
    expect(parsedTier3.capturedContext.truncated).toBe(true);
    expect(parsedTier3.capturedContext.meta).toMatchObject({
      appVersion: "0.3.0",
      releaseVersion: "0.3.0",
      driverKind: "codex",
      model: "model-balanced ()",
      place: "cloud",
      targetKind: "message",
      messageId: "msg-tier3",
      decisionId: "dec_tier3",
      execution: {
        model: "model-balanced ()",
        channelLabel: "PoolA",
        decisionId: "dec_tier3",
        selectionSource: "harness",
        inputTokens: 800,
      },
    });
    expect(parsedTier3.capturedContext.meta.bloat_0).toBeUndefined();
  });
});
