import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPaceHelmHost,
  createSessionLifecycle,
  PACEHELM_LIFECYCLE_EXT_ROUTES,
  PACEHELM_LIFECYCLE_READ_EXT_ROUTES,
  SESSION_LIFECYCLE_LOCAL_USAGE_PATH,
} from "../../packages/core/index.ts";
import { SessionLifecycleStore } from "../../packages/core/state-store.ts";
import {
  buildManagedRoutingStateView,
  resolveManagedRoutingPolicy,
  type HarnessHostAdapter,
  type InstanceLocalUsageSnapshot,
  type ManagedRoutingStateView,
} from "../../packages/shared/index.ts";
import {
  createBaseLifecycleDeps,
  createTempDirTracker,
  invokeLifecycleRoute,
  makeEmptyLocalUsageSnapshot,
} from "./lifecycle-test-helpers.ts";

const tempDirs = createTempDirTracker("pacehelm-stage2-");

afterEach(() => {
  tempDirs.cleanup();
});

async function invokeHostGet(
  host: ReturnType<typeof createPaceHelmHost>,
  pathWithQuery: string,
  auth: unknown,
) {
  const res = {} as ServerResponse & { status?: number; body?: unknown };
  await host.routeHandler({
    req: {} as IncomingMessage,
    res,
    path: SESSION_LIFECYCLE_LOCAL_USAGE_PATH,
    url: new URL(`http://127.0.0.1${pathWithQuery}`),
    method: "GET",
    auth,
  });
  return res;
}

describe("Stage 2 control plane: bot overrides, clearOverride, local-usage & eval sanitization", () => {
  it("supports tri-state bot overrides, clearOverride, Mobile invariants on /toggle & SSE, and managedRouting views", async () => {
    const store = new SessionLifecycleStore(tempDirs.makeTempDir());
    expect(store.getBotOverride("bot-1")).toBeUndefined();
    expect(store.isBotEnabled("bot-1")).toBe(true);
    expect(store.setBotEnabled("bot-1", true)).toBe(true);
    expect(store.getBotOverride("bot-1")).toBe(true);
    expect(store.getBotOverrides()).toEqual({ "bot-1": true });
    expect(store.clearBotOverride("bot-1")).toBe(true);
    expect(store.getBotOverride("bot-1")).toBeUndefined();
    expect(store.getBotOverrides()).toEqual({});
    expect(store.getBotOverride("toString")).toBeUndefined();
    expect(store.getBotOverride("constructor")).toBeUndefined();
    expect(store.isBotEnabled("toString")).toBe(true);
    expect(store.isBotEnabled("constructor")).toBe(true);

    let nextBody: unknown = null;
    let groupManaged = true;
    const groupStrategy = "quality" as const;
    const events: Array<{
      type: string;
      threadId: string;
      botId?: string;
      botEnabled?: boolean;
      botOverride?: boolean | null;
      managedRouting?: ManagedRoutingStateView;
    }> = [];

    const resolveView = (override: boolean | undefined): ManagedRoutingStateView => {
      if (override === false) {
        return {
          managed: false,
          strategy: "balanced",
          source: "off",
          overridden: groupManaged,
          groupManaged,
          groupStrategy,
        };
      }
      if (override === true) {
        return {
          managed: true,
          strategy: groupStrategy,
          source: "bot",
          overridden: !groupManaged,
          groupManaged,
          groupStrategy,
        };
      }
      return {
        managed: groupManaged,
        strategy: groupManaged ? groupStrategy : "balanced",
        source: groupManaged ? "department" : "off",
        overridden: false,
        groupManaged,
        groupStrategy,
      };
    };

    const lcRef = createSessionLifecycle(
      createBaseLifecycleDeps(tempDirs.makeTempDir(), {
        getManagedRoutingConfig: (botId) => resolveView(lcRef.store.getBotOverride(botId)),
        broadcastLifecycle: (ev) => {
          events.push(ev);
        },
        botIdForMainThread: () => "bot-dept",
        readBody: async () => nextBody,
      }),
    );

    // 1. Inherited department ON state
    const initial = await invokeLifecycleRoute(lcRef, "GET", "/api/ext/session-lifecycle/state?botId=bot-dept&threadId=t-1");
    expect(initial.status).toBe(200);
    expect(initial.body).toMatchObject({
      botId: "bot-dept",
      botEnabled: true,
      botOverride: null,
      managedRouting: {
        managed: true,
        strategy: "quality",
        source: "department",
        overridden: false,
        groupManaged: true,
        groupStrategy: "quality",
      },
    });

    // 2. Explicit bot opt-out overrides department ON and skips clarifying
    lcRef.store.setPhase("t-1", "clarifying");
    nextBody = { botId: "bot-dept", threadId: "t-1", enabled: false };
    const optOut = await invokeLifecycleRoute(lcRef, "POST", "/api/ext/session-lifecycle/toggle?botId=bot-dept&threadId=t-1");
    expect(optOut.status).toBe(200);
    expect(optOut.body).toMatchObject({
      botId: "bot-dept",
      botEnabled: false,
      botOverride: false,
      managedRouting: { managed: false, source: "off", overridden: true },
    });
    expect(lcRef.store.getThread("t-1").phase).toBe("direct");
    expect(events.at(-1)).toMatchObject({
      type: "lifecycle.bot_toggle",
      botId: "bot-dept",
      botEnabled: false,
      botOverride: false,
    });

    // 3. clearOverride without enabled flag restores inheritance and ALWAYS returns non-empty botId + boolean botEnabled
    nextBody = { botId: "bot-dept", threadId: "t-1", clearOverride: true };
    const cleared = await invokeLifecycleRoute(lcRef, "POST", "/api/ext/session-lifecycle/toggle?botId=bot-dept&threadId=t-1");
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({
      botId: "bot-dept",
      botEnabled: true,
      botOverride: null,
      managedRouting: { managed: true, strategy: "quality", source: "department", overridden: false },
    });
    expect(events.at(-1)).toMatchObject({
      type: "lifecycle.bot_toggle",
      botId: "bot-dept",
      botEnabled: true,
      botOverride: null,
    });

    // 4. Department OFF makes inherited botEnabled false while preserving non-null boolean invariant
    groupManaged = false;
    nextBody = { botId: "bot-dept", threadId: "t-1", clearOverride: true };
    const clearedWhenDeptOff = await invokeLifecycleRoute(
      lcRef,
      "POST",
      "/api/ext/session-lifecycle/toggle?botId=bot-dept&threadId=t-1",
    );
    expect(clearedWhenDeptOff.status).toBe(200);
    expect(clearedWhenDeptOff.body).toMatchObject({
      botId: "bot-dept",
      botEnabled: false,
      botOverride: null,
      managedRouting: { managed: false, source: "off", overridden: false },
    });

    // 5. clearOverride without botId/threadId and whitespace-only IDs are rejected with 400
    nextBody = { clearOverride: true };
    expect((await invokeLifecycleRoute(lcRef, "POST", "/api/ext/session-lifecycle/toggle")).status).toBe(400);
    nextBody = { botId: "   ", enabled: true };
    expect((await invokeLifecycleRoute(lcRef, "POST", "/api/ext/session-lifecycle/toggle")).status).toBe(400);
    nextBody = { threadId: "   ", enabled: true };
    expect((await invokeLifecycleRoute(lcRef, "POST", "/api/ext/session-lifecycle/toggle")).status).toBe(400);
  });

  it("enforces managed-routing and global toggle gating inside SessionLifecycleEngine turns", async () => {
    let groupManaged: boolean | undefined = false;
    let toggleBody: unknown = null;
    let judgeCalls = 0;

    const lc = createSessionLifecycle(
      createBaseLifecycleDeps(tempDirs.makeTempDir(), {
        botIdForMainThread: () => "bot-dept",
        getManagedRoutingConfig: (botId) => {
          const toggles = lc.store.getToggles();
          const groupConfig = groupManaged === undefined ? undefined : { managed: groupManaged, strategy: "quality" as const };
          const resolution = resolveManagedRoutingPolicy({
            globalEnabled: toggles.enabled && toggles.autoRoute,
            groupConfig,
            botOverride: lc.store.getBotOverride(botId),
          });
          return buildManagedRoutingStateView(resolution, { groupConfig, groupSourceLabel: "department" });
        },
        localDecide: async () => {
          judgeCalls += 1;
          return {
            ok: true,
            provider: "local",
            model: "fast-decider",
            answers: { intentClarity: { choice: "ambiguous_needs_plan", pTop: 0.9 } },
          };
        },
        readBody: async () => toggleBody,
      }),
    );

    const prompt = "Build a multi-stage onboarding workflow";

    // (a) Dept OFF + bot inherit skips judge, stays direct, and skips turn counter
    expect(await lc.beforeUserTurn({ botId: "bot-dept", threadId: "t-inh-off", text: prompt })).toEqual({
      kind: "proceed",
      planReadOnly: false,
    });
    expect(judgeCalls).toBe(0);
    expect(lc.store.getThread("t-inh-off").phase).toBe("direct");
    await lc.afterTurn({ botId: "bot-dept", threadId: "t-inh-off", ok: true, stopped: false, replyText: "ok" });
    expect(lc.store.getThread("t-inh-off").turnsSinceFreshOrCompact).toBe(0);

    // (b) Dept OFF + explicit bot ON override runs lifecycle and increments turn count
    lc.store.setBotEnabled("bot-dept", true);
    const overOn = await lc.beforeUserTurn({ botId: "bot-dept", threadId: "t-ov-on", text: prompt });
    expect(judgeCalls).toBe(1);
    expect(overOn.planReadOnly).toBe(true);
    expect(lc.store.getThread("t-ov-on").phase).toBe("clarifying");
    await lc.afterTurn({ botId: "bot-dept", threadId: "t-ov-on", ok: true, stopped: false, replyText: "clarify" });
    expect(lc.store.getThread("t-ov-on").turnsSinceFreshOrCompact).toBe(1);

    // (c) toggles.enabled=true, toggles.autoRoute=false obeys dept ON and skips dept OFF
    lc.store.clearBotOverride("bot-dept");
    lc.store.updateToggles({ enabled: true, autoRoute: false });
    groupManaged = true;
    const arOffOn = await lc.beforeUserTurn({ botId: "bot-dept", threadId: "t-ar-on", text: prompt });
    expect(judgeCalls).toBe(2);
    expect(arOffOn.planReadOnly).toBe(true);
    await lc.afterTurn({ botId: "bot-dept", threadId: "t-ar-on", ok: true, stopped: false, replyText: "clarify" });
    expect(lc.store.getThread("t-ar-on").turnsSinceFreshOrCompact).toBe(1);

    groupManaged = false;
    expect(await lc.beforeUserTurn({ botId: "bot-dept", threadId: "t-ar-off", text: prompt })).toEqual({
      kind: "proceed",
      planReadOnly: false,
    });
    expect(judgeCalls).toBe(2);
    await lc.afterTurn({ botId: "bot-dept", threadId: "t-ar-off", ok: true, stopped: false, replyText: "ok" });
    expect(lc.store.getThread("t-ar-off").turnsSinceFreshOrCompact).toBe(0);

    // (d) Global toggles.enabled=false forces OFF across engine and /state / /toggle even when bot & dept ON
    groupManaged = true;
    lc.store.updateToggles({ enabled: false, autoRoute: true });
    toggleBody = { botId: "bot-dept", threadId: "t-glob-off", enabled: true };
    const tRes = await invokeLifecycleRoute(lc, "POST", "/api/ext/session-lifecycle/toggle");
    expect(tRes.status).toBe(200);
    expect(tRes.body).toMatchObject({ botId: "bot-dept", botEnabled: false, managedRouting: { managed: false, source: "off" } });
    const sRes = await invokeLifecycleRoute(lc, "GET", "/api/ext/session-lifecycle/state?botId=bot-dept&threadId=t-glob-off");
    expect(sRes.status).toBe(200);
    expect(sRes.body).toMatchObject({ botId: "bot-dept", botEnabled: false, managedRouting: { managed: false, source: "off" } });
    expect(await lc.beforeUserTurn({ botId: "bot-dept", threadId: "t-glob-off", text: prompt })).toEqual({
      kind: "proceed",
      planReadOnly: false,
    });
    expect(judgeCalls).toBe(2);
    await lc.afterTurn({ botId: "bot-dept", threadId: "t-glob-off", ok: true, stopped: false, replyText: "ok" });
    expect(lc.store.getThread("t-glob-off").turnsSinceFreshOrCompact).toBe(0);
    lc.close();
  });

  it("exposes local-usage read route, validates auth & instanceId hygiene, and ignores extra query params", async () => {
    expect(PACEHELM_LIFECYCLE_READ_EXT_ROUTES).toContain("/api/ext/session-lifecycle/state");
    expect(PACEHELM_LIFECYCLE_READ_EXT_ROUTES).toContain(SESSION_LIFECYCLE_LOCAL_USAGE_PATH);
    expect(PACEHELM_LIFECYCLE_EXT_ROUTES).toContain(SESSION_LIFECYCLE_LOCAL_USAGE_PATH);

    const now = 1_800_000_000_000;
    const snapshots: InstanceLocalUsageSnapshot[] = [
      {
        instanceId: "inst-alpha",
        collectedAt: now,
        windows: {
          fiveHour: {
            turnCount: 4,
            inputTokens: 1_200,
            outputTokens: 300,
            cachedInputTokens: 100,
            rateLimitHits: 1,
            lastCallAt: now - 10_000,
          },
          twentyFourHour: {
            turnCount: 9,
            inputTokens: 4_000,
            outputTokens: 900,
            cachedInputTokens: 300,
            rateLimitHits: 1,
            lastCallAt: now - 10_000,
          },
        },
        cooldown: {
          active: true,
          status: "cooling_down",
          limitedAt: now - 10_000,
          retryAfterAt: now + 60_000,
          remainingMs: 60_000,
          confidence: "provider_header",
          consecutiveHits: 1,
        },
      },
      makeEmptyLocalUsageSnapshot("user@example.com", now, 1),
      makeEmptyLocalUsageSnapshot("prv_secret_inst", now, 1),
    ];

    let allowLocalUsage = true;
    const adapter: HarnessHostAdapter = {
      getAuthContext: () => ({
        gatewayBaseUrl: null,
        controlPlaneUrl: null,
        userToken: null,
        appVersion: "0.4.0",
      }),
      getThreadContext: () => ({ driverKind: "codex", model: "model-balanced", place: "local", contextPct: 10 }),
      getRecentExchanges: () => [],
      getManagedRoutingConfig: () => ({
        managed: true,
        strategy: "balanced",
        source: "department",
        overridden: false,
      }),
      getLocalUsageSnapshots: () => snapshots,
      canReadLocalUsage: () => allowLocalUsage,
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

    const host = createPaceHelmHost({
      dataDir: tempDirs.makeTempDir(),
      adapter,
      botIdForMainThread: () => "bot-1",
      runTurn: async () => ({ id: "m1", at: 1, role: "bot", kind: "text", text: "ok" }),
      readBody: async () => ({}),
      json: (res, status, body) => {
        (res as unknown as { status: number; body: unknown }).status = status;
        (res as unknown as { status: number; body: unknown }).body = body;
      },
      pass: Symbol("pass"),
      mayChat: (auth, botId) => (auth as { deny?: string })?.deny !== botId,
      isOwnerOrAdmin: () => true,
    });

    // 1. Unauthenticated caller and blocked canReadLocalUsage both receive 403
    expect((await invokeHostGet(host, SESSION_LIFECYCLE_LOCAL_USAGE_PATH, null)).status).toBe(403);
    allowLocalUsage = false;
    expect((await invokeHostGet(host, SESSION_LIFECYCLE_LOCAL_USAGE_PATH, { userId: "u1" })).status).toBe(403);
    allowLocalUsage = true;

    // 2. Ignores extra `place` query param, filters unsafe instanceIds, and supports optional `instanceId`
    const okRes = await invokeHostGet(host, `${SESSION_LIFECYCLE_LOCAL_USAGE_PATH}?place=vps-1&instanceId=inst-alpha`, {
      userId: "u1",
    });
    expect(okRes.status).toBe(200);
    expect((okRes.body as { instances: InstanceLocalUsageSnapshot[] }).instances.map((i) => i.instanceId)).toEqual([
      "inst-alpha",
    ]);

    // 3. Unfiltered response still strips email/forbidden instanceIds
    const allRes = await invokeHostGet(host, SESSION_LIFECYCLE_LOCAL_USAGE_PATH, { userId: "u1" });
    expect(allRes.status).toBe(200);
    expect((allRes.body as { instances: InstanceLocalUsageSnapshot[] }).instances.map((i) => i.instanceId)).toEqual([
      "inst-alpha",
    ]);

    // 4. Legacy host without getLocalUsageSnapshots returns empty list cleanly
    const legacy = createSessionLifecycle(createBaseLifecycleDeps(tempDirs.makeTempDir()));
    const legacyRes = await invokeLifecycleRoute(legacy, "GET", SESSION_LIFECYCLE_LOCAL_USAGE_PATH);
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.body.instances).toEqual([]);
  });

  it("sanitizes client-fallback feature-eval channelLabel, reason, and nested :: routeKey segments", async () => {
    let nextBody: unknown = null;
    const lc = createSessionLifecycle(
      createBaseLifecycleDeps(tempDirs.makeTempDir(), {
        forbiddenEvalIdPrefixes: ["cust_"],
        readBody: async () => nextBody,
      }),
    );

    nextBody = {
      featureKey: "session-lifecycle",
      releaseVersion: "0.4.0",
      targetKind: "message",
      botId: "bot-1",
      threadId: "th-1",
      contextMode: "metadata_only",
      rating: "bad",
      quickTags: [],
      userComment: "",
      previewOnly: true,
      messageId: "msg-client-only",
      decisionId: "cust_top_secret",
      execution: {
        model: "model-balanced (cust_model_secret)",
        channelLabel: "PoolA (cust_12345 · tok_short)",
        routeKey: "inst-a::cust_nested_secret",
        decisionId: "cust_exec_secret",
        reason: "routed via sk_short_leak and cust_reason_99",
      },
    };
    const res = await invokeLifecycleRoute(lc, "POST", "/api/ext/feature-eval/feedback?threadId=th-1");
    expect(res.status).toBe(200);
    const preview = res.body.preview as {
      meta: {
        decisionId?: string;
        execution?: {
          model?: string;
          channelLabel?: string;
          routeKey?: string;
          decisionId?: string;
          reason?: string;
        };
      };
    };
    expect(preview.meta.decisionId).toBeUndefined();
    expect(preview.meta.execution?.model).toBe("model-balanced ()");
    expect(preview.meta.execution?.routeKey).toBeUndefined();
    expect(preview.meta.execution?.decisionId).toBeUndefined();
    expect(preview.meta.execution?.channelLabel).toBe("PoolA");
    expect(preview.meta.execution?.reason).not.toContain("sk_short_leak");
    expect(preview.meta.execution?.reason).not.toContain("cust_reason_99");
  });

  it("persists per-bot routing strategy via existing /api/ext/session-lifecycle/toggle route and clears it on clearOverride", async () => {
    const dir = tempDirs.makeTempDir();
    const events: Array<Record<string, unknown>> = [];
    const lifecycle = createSessionLifecycle({
      dataDir: dir,
      appVersion: () => "1.0.0",
      controlPlaneUrl: () => null,
      gatewayBaseUrl: () => null,
      userToken: () => null,
      getRecentExchanges: () => [],
      getThreadMeta: () => ({
        driverKind: "codex",
        model: "m1",
        place: "local",
        contextTokens: 0,
        windowTokens: 128_000,
        contextPct: 0,
      }),
      getManagedRoutingConfig: (botId) => ({
        managed: lifecycle.store.getBotOverride(botId) ?? true,
        strategy: lifecycle.store.getBotStrategy(botId) ?? "balanced",
        source: lifecycle.store.getBotStrategy(botId) ? "bot" : "department",
        overridden: Boolean(lifecycle.store.getBotStrategy(botId)),
        groupManaged: true,
        groupStrategy: "balanced",
      }),
      hasWorkspaceDiff: () => false,
      startFresh: () => null,
      spawnEphemeralWorker: async () => null,
      sendToWorker: async () => false,
      deleteWorkerTask: () => {},
      appendMainNotice: () => {},
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastLifecycle: (ev) => events.push(ev as Record<string, unknown>),
      botIdForMainThread: (tid) => (tid === "th-strat" ? "bot-strat" : undefined),
      readBody: async (req) => JSON.parse(String((req as unknown as { rawBody?: string }).rawBody ?? "{}")),
      mayChat: () => true,
      isOwnerOrAdmin: () => true,
    });

    const invoke = async (method: string, pathAndQuery: string, body?: unknown) => {
      let status = 200;
      let payload: unknown;
      const req = { rawBody: body !== undefined ? JSON.stringify(body) : "{}" } as never;
      await lifecycle.handleRoute({
        req,
        res: {} as never,
        path: pathAndQuery.split("?")[0]!,
        url: new URL(`http://127.0.0.1${pathAndQuery}`),
        method,
        auth: { kind: "owner" },
        json: (_res, s, b) => {
          status = s;
          payload = b;
          return true;
        },
        pass: Symbol("pass"),
      });
      return { status, payload: payload as Record<string, unknown> };
    };

    // Global toggle without botId rejects strategy
    const badGlobal = await invoke("POST", "/api/ext/session-lifecycle/toggle", { strategy: "quality" });
    expect(badGlobal.status).toBe(400);

    // Per-bot strategy update via existing toggle route
    const updated = await invoke("POST", "/api/ext/session-lifecycle/toggle?botId=bot-strat&threadId=th-strat", {
      botId: "bot-strat",
      threadId: "th-strat",
      strategy: "quality",
    });
    expect(updated.status).toBe(200);
    expect(updated.payload).toMatchObject({
      botId: "bot-strat",
      botEnabled: true,
      botStrategy: "quality",
      managedRouting: { managed: true, strategy: "quality", source: "bot", overridden: true },
    });
    expect(events.at(-1)).toMatchObject({ type: "lifecycle.bot_toggle", botId: "bot-strat", botStrategy: "quality" });

    // State route reflects persisted strategy
    const state = await invoke("GET", "/api/ext/session-lifecycle/state?botId=bot-strat&threadId=th-strat");
    expect(state.status).toBe(200);
    expect(state.payload).toMatchObject({ botStrategy: "quality", managedRouting: { strategy: "quality" } });

    // Persists across store reload
    await lifecycle.store.flush();
    const reloaded = new SessionLifecycleStore(dir);
    expect(reloaded.getBotStrategy("bot-strat")).toBe("quality");

    // clearOverride clears both enabled override and strategy override
    const cleared = await invoke("POST", "/api/ext/session-lifecycle/toggle?botId=bot-strat&threadId=th-strat", {
      botId: "bot-strat",
      threadId: "th-strat",
      clearOverride: true,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.payload).toMatchObject({
      botOverride: null,
      botStrategy: null,
      managedRouting: { managed: true, strategy: "balanced", source: "department", overridden: false },
    });
  });
});
