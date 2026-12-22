import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCascadeHandoffPacket,
  collectSessionLifecycleContext,
  FeatureEvalClient,
  formatCascadeHandoffBrief,
  SessionLifecycleEngine,
  SessionLifecycleJudgeClient,
  SessionLifecycleStore,
  type BriefExchange,
  type LocalDeciderAnswer,
} from "../../packages/core/index.ts";
import { buildVerificationAuditPrompt } from "../../packages/core/readonly-policy.ts";
import { captureWorkspaceBaseline } from "../../packages/core/verification-engine.ts";
import {
  DEFAULT_CASCADE_POLICY,
  DEFAULT_HARNESS_POLICY,
  redactSensitiveText,
  resolveCascadePolicy,
  selectCascadeEscalationPolicy,
  type HarnessCatalogModel,
  type HarnessPolicyBundle,
  type HarnessThreadRuntimeContext,
  type IsolatedTaskCardState,
  type TurnExecutionPolicy,
  type VerificationReport,
} from "../../packages/shared/index.ts";
import { createTempDirTracker } from "./lifecycle-test-helpers.ts";

const tempDirs = createTempDirTracker("pacehelm-stage3-");

afterEach(() => {
  tempDirs.cleanup();
});

const SAMPLE_CATALOG: readonly HarnessCatalogModel[] = [
  { id: "gpt-5-mini", provider: "openai", tier: "fast", effortLevels: ["low", "medium", "high"] },
  { id: "gpt-4.1", provider: "openai", tier: "balanced", effortLevels: ["low", "medium", "high"] },
  { id: "gpt-5", provider: "openai", tier: "flagship", effortLevels: ["low", "medium", "high", "xhigh"] },
  { id: "claude-sonnet-4-5", provider: "anthropic", tier: "balanced", effortLevels: ["low", "medium", "high"] },
];

function makeStage3Policy(
  cascadeOverrides: Partial<NonNullable<NonNullable<HarnessPolicyBundle["verification"]>["cascade"]>> = {},
  verificationOverrides: Partial<NonNullable<HarnessPolicyBundle["verification"]>> = {},
): HarnessPolicyBundle {
  return {
    ...DEFAULT_HARNESS_POLICY,
    verification: {
      enabled: true,
      checkpointMaxAutoFixRounds: 1,
      fullSignoffMaxAutoFixRounds: 1,
      fullSignoffMinConfidence: 0.55,
      softRetainMs: 1_800_000,
      verifierTimeoutMs: 45_000,
      ...verificationOverrides,
      cascade: {
        ...DEFAULT_CASCADE_POLICY,
        ...cascadeOverrides,
      },
    },
  };
}

function makeCascadeEngineHarness(options?: {
  policy?: HarnessPolicyBundle;
  runtime?: Partial<HarnessThreadRuntimeContext>;
  workspaceDir?: string;
  verificationTier?: "checkpoint" | "full_signoff";
  taskDifficulty?: NonNullable<NonNullable<LocalDeciderAnswer["answers"]>["taskDifficulty"]>;
  recentExchanges?: BriefExchange[];
  workerIdPrefix?: string;
  offlineGateway?: boolean;
  filterCascadeCandidates?: (input: {
    botId: string;
    threadId: string;
    instanceId?: string;
    currentModel: string;
    candidates: readonly HarnessCatalogModel[];
  }) => readonly HarnessCatalogModel[] | Promise<readonly HarnessCatalogModel[]>;
  runIndependentAudit?: (input: {
    botId: string;
    threadId: string;
    prompt: string;
    timeoutMs: number;
  }) => Promise<{ text: string; provider: string; model?: string } | null>;
  spawnEphemeralWorker?: (input: {
    botId: string;
    mainThreadId: string;
    brief: string;
    policy?: TurnExecutionPolicy;
    onWorkerCreated?: (workerThreadId: string) => void;
  }) => Promise<{ workerThreadId: string } | null>;
  sendToWorker?: () => Promise<boolean>;
  isWorkerAlive?: (botId: string, workerThreadId: string) => boolean;
  hasWorkerTask?: (botId: string, workerThreadId: string) => boolean;
  appendMainNotice?: (
    botId: string,
    threadId: string,
    text: string,
    meta?: {
      kind?: "activity" | "text";
      turnSucceeded?: boolean;
      workerThreadId?: string;
      execution?: unknown;
      modelSelectionSource?: string;
    },
  ) => void;
}) {
  const dataDir = tempDirs.makeTempDir();
  const workspaceDir = options?.workspaceDir ?? tempDirs.makeTempDir();
  const store = new SessionLifecycleStore(dataDir);
  const sentTelemetry: Record<string, unknown>[] = [];
  const spawned: Array<{ mainThreadId: string; brief: string; policy?: TurnExecutionPolicy; workerId: string }> = [];
  const deletedWorkers: string[] = [];
  const interruptedWorkers: string[] = [];
  let workerCounter = 0;

  const judge = new SessionLifecycleJudgeClient({
    gatewayBaseUrl: () => (options?.offlineGateway ? null : "https://edge.example.com/v1"),
    gatewayToken: () => (options?.offlineGateway ? null : "tok-secret-123456"),
    defaultPolicy: options?.policy ?? makeStage3Policy({}, { checkpointMaxAutoFixRounds: 0, fullSignoffMaxAutoFixRounds: 0 }),
    localDecide: async ({ phase }) => {
      if (phase === "direct") {
        return {
          ok: true,
          provider: "local",
          answers: {
            intentClarity: { choice: "clear_actionable", pTop: 0.95 },
            topicShift: { p: 0.05 },
            needsIsolatedExec: { p: 0.95 },
            taskDifficulty: options?.taskDifficulty ?? { choice: "complex", pTop: 0.9 },
            executionKind: { choice: "workspace_build", pTop: 0.9 },
            ...(options?.verificationTier
              ? { verificationTier: { choice: options.verificationTier, pTop: 0.9 } }
              : {}),
          },
        };
      }
      return null;
    },
    fetchImpl: options?.offlineGateway
      ? undefined
      : vi.fn<typeof fetch>(async (url, init) => {
          const target = String(url);
          if (target.endsWith("/harness/capabilities")) {
            return new Response(
              JSON.stringify({
                available: true,
                provider: "workersai",
                model: "m",
                policyVersion: "v1",
                seams: ["sessionLifecycle"],
                limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 },
                features: {
                  taskDifficultySignal: true,
                  hotPolicyKv: true,
                  telemetry: true,
                  verificationTier: true,
                  statefulCascade: true,
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (target.endsWith("/harness/telemetry")) {
            sentTelemetry.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
            return new Response(JSON.stringify({ ok: true }), { status: 202 });
          }
          return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
        }),
  });

  const runtime: HarnessThreadRuntimeContext = {
    driverKind: "codex",
    instanceId: "inst-openai-main",
    model: "gpt-4.1",
    place: "local",
    contextPct: 25,
    offeredEffortLevels: ["low", "medium", "high", "xhigh"],
    catalogModels: SAMPLE_CATALOG,
    ...options?.runtime,
  };

  const engine = new SessionLifecycleEngine({
    store,
    judge,
    getRecentExchanges: () => options?.recentExchanges ?? [],
    getContextUsagePct: () => ({ pct: runtime.contextPct, instanceId: runtime.instanceId }),
    getThreadRuntime: () => runtime,
    hasWorkspaceDiff: () => false,
    getWorkspaceDir: () => workspaceDir,
    ...(options?.isWorkerAlive ? { isWorkerAlive: options.isWorkerAlive } : {}),
    ...(options?.hasWorkerTask ? { hasWorkerTask: options.hasWorkerTask } : {}),
    filterCascadeCandidates: options?.filterCascadeCandidates,
    forbiddenEvalIdPrefixes: ["prv_", "cust_"],
    runIndependentAudit: options?.runIndependentAudit,
    startFresh: () => null,
    spawnEphemeralWorker: async (input) => {
      if (options?.spawnEphemeralWorker) {
        return options.spawnEphemeralWorker(input);
      }
      workerCounter += 1;
      const workerId = `${options?.workerIdPrefix ?? "w"}-${workerCounter}`;
      input.onWorkerCreated?.(workerId);
      spawned.push({ mainThreadId: input.mainThreadId, brief: input.brief, policy: input.policy, workerId });
      return { workerThreadId: workerId };
    },
    sendToWorker: options?.sendToWorker ?? (async () => false),
    deleteWorkerTask: (_b, workerId) => deletedWorkers.push(workerId),
    appendMainNotice: options?.appendMainNotice ?? (() => {}),
    scheduleWarmCompact: () => {},
    interruptWorker: async (_b, workerId) => {
      interruptedWorkers.push(workerId);
    },
    replayWithPriorContext: async () => {},
    broadcastState: () => {},
  });

  return {
    store,
    judge,
    engine,
    workspaceDir,
    sentTelemetry,
    spawned,
    deletedWorkers,
    interruptedWorkers,
  };
}

const PRIOR_CONTEXT_EXCHANGES: BriefExchange[] = [
  { role: "user", text: "prior context" },
  { role: "assistant", text: "ready" },
];

async function failWorkerWithBrokenSyntax(
  harness: ReturnType<typeof makeCascadeEngineHarness>,
  fileName: string,
  workerThreadId: string,
): Promise<void> {
  writeFileSync(join(harness.workspaceDir, fileName), "const broken = ;\n");
  await harness.engine.afterTurn({
    botId: "b1",
    threadId: workerThreadId,
    ok: true,
    stopped: false,
    replyText: `Created \`${fileName}\`.`,
  });
}

describe("Stage 3 Stateful Cascade core, handoff, telemetry & eval guards", () => {
  it("falls back explicitly to DEFAULT_CASCADE_POLICY when KV/legacy policy omits verification or cascade", () => {
    expect(resolveCascadePolicy(undefined)).toEqual(DEFAULT_CASCADE_POLICY);
    expect(
      resolveCascadePolicy({
        enabled: true,
        checkpointMaxAutoFixRounds: 1,
        fullSignoffMaxAutoFixRounds: 2,
        fullSignoffMinConfidence: 0.55,
        softRetainMs: 1_800_000,
        verifierTimeoutMs: 45_000,
      }),
    ).toEqual(DEFAULT_CASCADE_POLICY);
  });

  it("selects same-provider flagship upgrade, ignores caller tierHint, enforces effort/variant mutual exclusion, and rejects invalid sources", () => {
    const balancedToFlagship = selectCascadeEscalationPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      driverKind: "codex",
      instanceId: "inst-openai-1",
      currentModel: "gpt-4.1",
      catalogModels: SAMPLE_CATALOG,
      eligibleSourceTiers: ["fast", "balanced"],
    });
    expect(balancedToFlagship).not.toBeNull();
    expect(balancedToFlagship?.fromTier).toBe("balanced");
    expect(balancedToFlagship?.toModel).toBe("gpt-5");
    expect(balancedToFlagship?.toTier).toBe("flagship");
    expect(balancedToFlagship?.policy.modelOverride?.instanceId).toBe("inst-openai-1");
    expect(balancedToFlagship?.policy.effortOverride).toBe("high");
    expect(balancedToFlagship?.policy.variantOverride).toBeUndefined();

    // Variant engine enforces variantOverride only (never both effortOverride and variantOverride).
    const variantUpgrade = selectCascadeEscalationPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      driverKind: "geminiAgent",
      instanceId: "inst-google-1",
      currentModel: "gemini-2.5-flash",
      supportsModelVariants: true,
      catalogModels: [
        { id: "gemini-2.5-flash", provider: "google", tier: "fast", variants: ["low", "medium"].map((id) => ({ id })) },
        {
          id: "gemini-2.5-pro",
          provider: "google",
          tier: "flagship",
          variants: ["low", "medium", "high"].map((id) => ({ id })),
        },
      ],
    });
    expect(variantUpgrade?.toModel).toBe("gemini-2.5-pro");
    expect(variantUpgrade?.policy.variantOverride).toBe("high");
    expect(variantUpgrade?.policy.effortOverride).toBeUndefined();

    // Rejects already-flagship, pinnedModel, unknown model, and cross-provider only catalog.
    expect(
      selectCascadeEscalationPolicy({
        policy: DEFAULT_HARNESS_POLICY,
        driverKind: "codex",
        currentModel: "gpt-5",
        catalogModels: SAMPLE_CATALOG,
      }),
    ).toBeNull();
    expect(
      selectCascadeEscalationPolicy({
        policy: DEFAULT_HARNESS_POLICY,
        driverKind: "codex",
        currentModel: "gpt-4.1",
        pinnedModel: true,
        catalogModels: SAMPLE_CATALOG,
      }),
    ).toBeNull();
    expect(
      selectCascadeEscalationPolicy({
        policy: DEFAULT_HARNESS_POLICY,
        driverKind: "codex",
        currentModel: "unclassified-custom-model",
        catalogModels: SAMPLE_CATALOG,
      }),
    ).toBeNull();
    expect(
      selectCascadeEscalationPolicy({
        policy: DEFAULT_HARNESS_POLICY,
        driverKind: "claude",
        currentModel: "claude-sonnet-4-5",
        catalogModels: SAMPLE_CATALOG,
      }),
    ).toBeNull();
  });

  it("builds redacted baseline-grounded handoff packets bounded to strict UTF-8 byte limits", async () => {
    const cwd = tempDirs.makeTempDir();
    writeFileSync(join(cwd, "existing.txt"), "keep untouched\n");
    const preBaseline = captureWorkspaceBaseline(cwd);
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src", "broken.js"), `const secret = "prv_secret_999";\nconst email = "ops@example.com";\nfunction bad() {}\n`);
    writeFileSync(join(cwd, "src", "large.txt"), "中文边界测试内容。".repeat(800));

    const card: IsolatedTaskCardState = {
      mainThreadId: "th-1",
      workerThreadId: "w-1",
      brief: "Create `src/broken.js` with valid code",
      triggerText: "Build module for owner ops@example.com token prv_leak_123",
      status: "verifying",
      recentSteps: [],
      updatedAt: 100,
    };
    const report: VerificationReport = {
      tier: "checkpoint",
      verdict: "fail",
      round: 1,
      maxAutoFixRounds: 1,
      auditorProvider: "deterministic",
      summary: "Syntax error in `src/broken.js` with cust_tok_abc",
      checks: [
        {
          id: "syntax",
          label: "Syntax & script validation",
          category: "syntax",
          status: "fail",
          detail: "Unexpected token in src/broken.js",
        },
      ],
      gaps: ["Fix syntax error in src/broken.js (token prv_gap_1)"],
      evaluatedAt: 200,
    };

    const packet = await buildCascadeHandoffPacket({
      hop: 1,
      cwd,
      baseline: preBaseline,
      fromModel: "gpt-4.1",
      fromTier: "balanced",
      toModel: "gpt-5",
      toTier: "flagship",
      card,
      report,
      acceptanceCriteria: ["Passes syntax validation"],
      forbiddenIdPrefixes: ["prv_", "cust_"],
    });
    expect(packet.changedFiles).toEqual(["src/broken.js", "src/large.txt"]);
    expect(packet.fileExcerpts[0]?.path).toBe("src/broken.js");
    expect(packet.originalUserGoal).not.toContain("ops@example.com");
    expect(packet.originalUserGoal).not.toContain("prv_");

    const brief = formatCascadeHandoffBrief(packet, { maxBytes: 2_048, forbiddenIdPrefixes: ["prv_", "cust_"] });
    expect(Buffer.byteLength(brief, "utf8")).toBeLessThanOrEqual(2_048);
    expect(brief).toContain("src/broken.js");
    expect(brief).not.toContain("prv_secret_999");
    expect(brief).not.toContain("cust_tok_abc");
    expect(brief).not.toContain("ops@example.com");
  });

  it("escalates failed balanced worker to flagship even when main thread has flagship tierHint, inherits pre-task baseline, and records source-bucket + terminal telemetry", async () => {
    const h = makeCascadeEngineHarness({
      runtime: {
        driverKind: "codex",
        instanceId: "inst-openai-main",
        model: "gpt-5",
        tierHint: "flagship",
      },
      policy: {
        ...makeStage3Policy({}, { checkpointMaxAutoFixRounds: 1 }),
        difficultyRules: [
          {
            difficulty: "complex",
            minConfidence: 0.5,
            intraThreadEffort: "medium",
            isolatedEffort: "medium",
            isolatedTier: "balanced",
            freshStartTier: "balanced",
          },
        ],
      },
    });
    await h.judge.refreshCapabilities(true);

    writeFileSync(join(h.workspaceDir, "unchanged.txt"), "baseline\n");
    const started = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-main",
      text: "Create app.js and verify syntax",
    });
    expect(started.kind).toBe("handled_by_worker");
    expect(started.workerThreadId).toBe("w-1");
    expect(started.policy?.modelOverride?.model).toBe("gpt-4.1");
    expect(h.store.getThread("th-main").isolatedTask?.routeModel).toBe("gpt-4.1");

    // Worker 1 writes a valid file + a broken JS file; Round 1 triggers in-place rework via sendToWorker === false?
    // Set sendToWorker on round 1 -> actually our default returns false, so round 1 exhausts immediately & cascades!
    writeFileSync(join(h.workspaceDir, "worker1-edit.txt"), "partial progress\n");
    writeFileSync(join(h.workspaceDir, "app.js"), "const x = ;\n");
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "w-1",
      ok: true,
      stopped: false,
      replyText: "Created `app.js` and `worker1-edit.txt`.",
    });

    const midSnap = h.store.getThread("th-main");
    expect(midSnap.phase).toBe("executing_isolated");
    expect(midSnap.isolatedTask?.workerThreadId).toBe("w-2");
    expect(midSnap.isolatedTask?.mainThreadId).toBe("th-main");
    expect(midSnap.isolatedTask?.status).toBe("running");
    expect(midSnap.isolatedTask?.verificationReport).toBeNull();
    expect(midSnap.isolatedTask?.brief).not.toContain("[Stateful Cascade Handoff");
    expect(midSnap.isolatedTask?.cascadeHops).toBe(1);
    expect(midSnap.isolatedTask?.cascadedFromModel).toBe("gpt-4.1");
    expect(midSnap.isolatedTask?.cascadedFromTier).toBe("balanced");
    expect(midSnap.isolatedTask?.routeModel).toBe("gpt-5");
    expect(midSnap.isolatedTask?.routeTier).toBe("flagship");
    expect(midSnap.isolatedTask?.routeInstanceId).toBe("inst-openai-main");
    expect(h.deletedWorkers).toEqual(["w-1"]);
    expect(h.spawned[1]?.brief).toContain("[Stateful Cascade Handoff — Hop 1");
    expect(h.spawned[1]?.brief).toContain("app.js");
    expect(h.spawned[1]?.brief).toContain("worker1-edit.txt");

    // Source-model bucket telemetry emitted with gpt-4.1 before switching card.
    const escalateEvent = h.sentTelemetry.find((e) => e.action === "cascade_escalate");
    expect(escalateEvent).toMatchObject({
      model: "gpt-4.1",
      outcome: "verified_rework",
      failureKind: "quality",
      cascadeHops: 1,
      cascadedFromTier: "balanced",
    });

    // Worker 2 fixes app.js ONLY (never touching worker1-edit.txt); L1 still sees worker1-edit.txt because pre-task baseline was inherited!
    writeFileSync(join(h.workspaceDir, "app.js"), "export const x = 42;\n");
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "w-2",
      ok: true,
      stopped: false,
      replyText: "Fixed syntax in `app.js`.",
    });

    const endSnap = h.store.getThread("th-main");
    expect(endSnap.phase).toBe("direct");
    expect(endSnap.isolatedTask?.status).toBe("completed");
    expect(endSnap.isolatedTask?.verificationReport?.verdict).toBe("pass");
    expect(h.store.getMetrics().isolatedCascadeCount).toBe(1);
    expect(h.store.getMetrics().isolatedCascadeSuccessCount).toBe(1);

    const terminalEvent = h.sentTelemetry.find((e) => e.outcome === "verified_pass");
    expect(terminalEvent).toMatchObject({
      model: "gpt-5",
      cascadeHops: 1,
      cascadedFromTier: "balanced",
    });
  });

  it("does not double-count L2 awaiting_acceptance, enforces maxCascadeHops anti-loop, and requires explicit acceptIsolated", async () => {
    const h = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      verificationTier: "full_signoff",
      runIndependentAudit: async ({ prompt }) => ({
        provider: "independent",
        model: "auditor-1",
        text: JSON.stringify(
          prompt.includes("fixed-now")
            ? { verdict: "pass", summary: "All criteria met", checks: [], gaps: [] }
            : { verdict: "fail", summary: "Missing final requirement", checks: [], gaps: ["Add fixed-now marker"] },
        ),
      }),
    });

    await h.engine.beforeUserTurn({ botId: "b1", threadId: "th-l2", text: "请按完整验收标准交付 app.js 源码" });
    writeFileSync(join(h.workspaceDir, "app.js"), "export const step = 1;\n");
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "w-1",
      ok: true,
      stopped: false,
      replyText: "Draft implementation ready.",
    });

    expect(h.store.getThread("th-l2").isolatedTask?.workerThreadId).toBe("w-2");
    expect(h.store.getMetrics().isolatedCascadeCount).toBe(1);
    expect(h.store.getMetrics().isolatedCascadeSuccessCount).toBe(0);

    // Worker 2 passes L2 -> enters awaiting_acceptance (MUST NOT increment isolatedCascadeSuccessCount yet).
    writeFileSync(join(h.workspaceDir, "app.js"), "export const step = 'fixed-now';\n");
    await h.engine.afterTurn({
      botId: "b1",
      threadId: "w-2",
      ok: true,
      stopped: false,
      replyText: "Updated app.js with fixed-now.",
    });
    expect(h.store.getThread("th-l2").phase).toBe("awaiting_acceptance");
    expect(h.store.getMetrics().isolatedCascadeSuccessCount).toBe(0);

    h.engine.acceptIsolated("b1", "th-l2");
    expect(h.store.getMetrics().isolatedCascadeSuccessCount).toBe(1);

    // Anti-loop check: if Worker 2 fails L1 syntax again, maxCascadeHops=1 + flagship stops further cascade.
    const hLoop = makeCascadeEngineHarness({ runtime: { model: "gpt-4.1" } });
    await hLoop.engine.beforeUserTurn({ botId: "b1", threadId: "th-loop", text: "Create app.js" });
    writeFileSync(join(hLoop.workspaceDir, "app.js"), "const broken = ;\n");
    await hLoop.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });
    expect(hLoop.store.getThread("th-loop").isolatedTask?.workerThreadId).toBe("w-2");
    await hLoop.engine.afterTurn({ botId: "b1", threadId: "w-2", ok: true, stopped: false, replyText: "Still broken" });
    expect(hLoop.spawned).toHaveLength(2);
    expect(hLoop.store.getThread("th-loop").phase).toBe("awaiting_fix");
    expect(hLoop.store.getThread("th-loop").isolatedTask?.workerThreadId).toBe("w-2");
  });

  it("excludes infraFailed, user stop, awaitingUserInput, pinnedModel, disabled cascade, and host-cooled candidates", async () => {
    // 1. Infra failure, user stop, and awaitingUserInput must not cascade.
    const hInfra = makeCascadeEngineHarness({ runtime: { model: "gpt-4.1" } });
    await hInfra.engine.beforeUserTurn({ botId: "b1", threadId: "th-infra", text: "Create app.js" });
    await hInfra.engine.afterTurn({
      botId: "b1",
      threadId: "w-1",
      ok: false,
      stopped: false,
      replyText: "",
      errorText: "429 upstream rate limit",
    });
    expect(hInfra.spawned).toHaveLength(1);
    expect(hInfra.store.getThread("th-infra").phase).toBe("awaiting_fix");

    const hStopped = makeCascadeEngineHarness({ runtime: { model: "gpt-4.1" } });
    await hStopped.engine.beforeUserTurn({ botId: "b1", threadId: "th-stop", text: "Create app.js" });
    await hStopped.engine.afterTurn({
      botId: "b1",
      threadId: "w-1",
      ok: true,
      stopped: true,
      replyText: "Stopped by user",
    });
    expect(hStopped.spawned).toHaveLength(1);
    expect(hStopped.store.getThread("th-stop").isolatedTask?.status).toBe("stopped");

    const hAuth = makeCascadeEngineHarness({ runtime: { model: "gpt-4.1" } });
    await hAuth.engine.beforeUserTurn({ botId: "b1", threadId: "th-auth", text: "Deploy app.js" });
    await hAuth.engine.afterTurn({
      botId: "b1",
      threadId: "w-1",
      ok: true,
      stopped: false,
      replyText: "Please authorize at https://github.com/login/device with user code ABCD-1234",
    });
    expect(hAuth.spawned).toHaveLength(1);
    expect(hAuth.store.getThread("th-auth").phase).toBe("awaiting_fix");

    // 2. Host filterCascadeCandidates removes flagship (simulating 429 cooldown on instance flagship).
    const hCooled = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      filterCascadeCandidates: ({ candidates }) => candidates.filter((c) => c.tier !== "flagship"),
    });
    await hCooled.engine.beforeUserTurn({ botId: "b1", threadId: "th-cool", text: "Create app.js" });
    writeFileSync(join(hCooled.workspaceDir, "app.js"), "const broken = ;\n");
    await hCooled.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });
    expect(hCooled.spawned).toHaveLength(1);
    expect(hCooled.store.getThread("th-cool").phase).toBe("awaiting_fix");

    // 3. Pinned model skips cascade.
    const hPinned = makeCascadeEngineHarness({ runtime: { model: "gpt-4.1", pinnedModel: true } });
    await hPinned.engine.beforeUserTurn({ botId: "b1", threadId: "th-pin", text: "Create app.js" });
    writeFileSync(join(hPinned.workspaceDir, "app.js"), "const broken = ;\n");
    await hPinned.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });
    expect(hPinned.spawned).toHaveLength(1);
    expect(hPinned.store.getThread("th-pin").phase).toBe("awaiting_fix");

    // 4. Disabled cascade policy skips cascade.
    const hDisabled = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      policy: makeStage3Policy({ enabled: false }, { checkpointMaxAutoFixRounds: 0 }),
    });
    await hDisabled.engine.beforeUserTurn({ botId: "b1", threadId: "th-off", text: "Create app.js" });
    writeFileSync(join(hDisabled.workspaceDir, "app.js"), "const broken = ;\n");
    await hDisabled.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });
    expect(hDisabled.spawned).toHaveLength(1);
    expect(hDisabled.store.getThread("th-off").phase).toBe("awaiting_fix");
  });

  it("handles postCreateGen race cancellation without overwriting abandoned state or leaking workers, and rolls back spawn failures non-destructively", async () => {
    // 1. User abandons while spawnEphemeralWorker is yielding after onWorkerCreated.
    let engineRef!: SessionLifecycleEngine;
    const hRace = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      spawnEphemeralWorker: async (input) => {
        if (input.brief.includes("[Stateful Cascade Handoff")) {
          input.onWorkerCreated?.("w-cascade-2");
          engineRef.abandonIsolated("b1", input.mainThreadId);
          return { workerThreadId: "w-cascade-2" };
        }
        input.onWorkerCreated?.("w-1");
        return { workerThreadId: "w-1" };
      },
    });
    engineRef = hRace.engine;

    await hRace.engine.beforeUserTurn({ botId: "b1", threadId: "th-race", text: "Create app.js" });
    writeFileSync(join(hRace.workspaceDir, "app.js"), "const x = ;\n");
    await hRace.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });

    const snapAfterRace = hRace.store.getThread("th-race");
    expect(snapAfterRace.phase).toBe("direct");
    expect(snapAfterRace.isolatedTask?.status).toBe("abandoned");
    expect(hRace.deletedWorkers).toContain("w-1");
    expect(hRace.deletedWorkers).toContain("w-cascade-2");
    expect(hRace.interruptedWorkers).toContain("w-cascade-2");

    // 2. Non-destructive rollback when spawnEphemeralWorker returns null after onWorkerCreated.
    const hFailSpawn = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      spawnEphemeralWorker: async (input) => {
        if (input.brief.includes("[Stateful Cascade Handoff")) {
          input.onWorkerCreated?.("w-failed-2");
          return null;
        }
        input.onWorkerCreated?.("w-1");
        return { workerThreadId: "w-1" };
      },
    });

    await hFailSpawn.engine.beforeUserTurn({ botId: "b1", threadId: "th-rb", text: "Create app.js" });
    writeFileSync(join(hFailSpawn.workspaceDir, "app.js"), "const x = ;\n");
    await hFailSpawn.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });

    const rbSnap = hFailSpawn.store.getThread("th-rb");
    expect(rbSnap.phase).toBe("awaiting_fix");
    expect(rbSnap.isolatedTask?.workerThreadId).toBe("w-1");
    expect(rbSnap.isolatedTask?.status).toBe("awaiting_fix");
    expect(rbSnap.isolatedTask?.verificationReport?.verdict).toBe("fail");
    expect(hFailSpawn.interruptedWorkers).toContain("w-failed-2");
    expect(hFailSpawn.deletedWorkers).toContain("w-failed-2");
    expect(hFailSpawn.deletedWorkers).not.toContain("w-1");
    expect(hFailSpawn.sentTelemetry.some((e) => e.action === "cascade_escalate")).toBe(false);

    // Original baseline is preserved for manual reverify after w-1 fix!
    writeFileSync(join(hFailSpawn.workspaceDir, "app.js"), "export const x = 1;\n");
    const reverified = await hFailSpawn.engine.reverifyIsolated("b1", "th-rb");
    expect(reverified.isolatedTask?.verificationReport?.verdict).toBe("pass");

    // 3. Pre-spawn stopIsolated during async filterCascadeCandidates retains stopped Worker 1 intact.
    let stopEngine!: SessionLifecycleEngine;
    const hPreStop = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      filterCascadeCandidates: async ({ threadId, candidates }) => {
        await stopEngine.stopIsolated("b1", threadId);
        return candidates;
      },
    });
    stopEngine = hPreStop.engine;
    await hPreStop.engine.beforeUserTurn({ botId: "b1", threadId: "th-pre-stop", text: "Create app.js" });
    writeFileSync(join(hPreStop.workspaceDir, "app.js"), "const x = ;\n");
    await hPreStop.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });
    const stoppedSnap = hPreStop.store.getThread("th-pre-stop");
    expect(stoppedSnap.phase).toBe("awaiting_fix");
    expect(stoppedSnap.isolatedTask?.status).toBe("stopped");
    expect(stoppedSnap.isolatedTask?.workerThreadId).toBe("w-1");
    expect(hPreStop.deletedWorkers).toEqual([]);
  });

  it("capability-gates telemetry in JudgeClient (cache-key isolation + 400 self-heal) and strips handoffBrief from feature-eval", async () => {
    const telemetryPosts: Record<string, unknown>[] = [];
    let currentToken = "tok-alpha-111111";
    let rejectExtendedOnTelemetry = false;
    let capabilitiesCascade = true;

    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => "https://edge.example.com/v1",
      gatewayToken: () => currentToken,
      fetchImpl: vi.fn<typeof fetch>(async (url, init) => {
        const target = String(url);
        if (target.endsWith("/harness/capabilities")) {
          return new Response(
            JSON.stringify({
              available: true,
              provider: "workersai",
              model: "m",
              policyVersion: "v1",
              seams: ["sessionLifecycle"],
              limits: { maxStateBytes: 24_000, maxBodyBytes: 65_536 },
              features: {
                taskDifficultySignal: true,
                hotPolicyKv: true,
                telemetry: true,
                statefulCascade: capabilitiesCascade,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (target.endsWith("/harness/telemetry")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          telemetryPosts.push(body);
          if (rejectExtendedOnTelemetry && ("cascadeHops" in body || "cascadedFromTier" in body)) {
            return new Response(JSON.stringify({ error: "invalid_telemetry" }), { status: 400 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 202 });
        }
        return new Response(null, { status: 404 });
      }),
    });

    const baseEvent = {
      schemaVersion: 1 as const,
      at: 1_800_000_000_000,
      policyVersion: "v1",
      driverKind: "codex",
      model: "gpt-4.1",
      phase: "verifying",
      action: "cascade_escalate",
      outcome: "verified_rework" as const,
      failureKind: "quality" as const,
      cascadeHops: 1,
      cascadedFromTier: "balanced" as const,
    };

    // Before capabilities refresh -> omit extended fields fail-closed.
    await judge.sendTelemetry(baseEvent);
    expect(telemetryPosts[0]).not.toHaveProperty("cascadeHops");
    expect(telemetryPosts[0]).not.toHaveProperty("cascadedFromTier");

    // After capabilities refresh -> includes extended fields.
    await judge.refreshCapabilities(true);
    await judge.sendTelemetry(baseEvent);
    expect(telemetryPosts[1]).toHaveProperty("cascadeHops", 1);
    expect(telemetryPosts[1]).toHaveProperty("cascadedFromTier", "balanced");

    // Token rotation invalidates cachedCap key -> omits extended fields immediately.
    currentToken = "tok-beta-2222222";
    await judge.sendTelemetry(baseEvent);
    expect(telemetryPosts[2]).not.toHaveProperty("cascadeHops");

    // Refresh on new token, then worker returns 400 -> disables statefulCascade cache and retries once without extended fields.
    capabilitiesCascade = true;
    await judge.refreshCapabilities(true);
    rejectExtendedOnTelemetry = true;
    await judge.sendTelemetry(baseEvent);
    expect(telemetryPosts[3]).toHaveProperty("cascadeHops", 1);
    expect(telemetryPosts[4]).not.toHaveProperty("cascadeHops");
    // Subsequent telemetry on same key stays downgraded (no repeated 400).
    await judge.sendTelemetry(baseEvent);
    expect(telemetryPosts).toHaveLength(6);
    expect(telemetryPosts[5]).not.toHaveProperty("cascadeHops");

    // FeatureEval context & submission must never leak handoffBrief / fileExcerpts / diffStatSummary.
    const captured = collectSessionLifecycleContext({
      appVersion: "0.2.0",
      releaseVersion: "0.2.0",
      driverKind: "codex",
      model: "gpt-5",
      place: "local",
      targetKind: "isolated_task",
      contextMode: "full_redacted",
      forbiddenIdPrefixes: ["prv_"],
      snapshot: {
        threadId: "th-eval",
        phase: "executing_isolated",
        clarifyingRounds: 0,
        turnsSinceFreshOrCompact: 1,
        isolatedTask: {
          mainThreadId: "th-eval",
          workerThreadId: "w-2",
          brief: "Implement feature X",
          status: "completed",
          recentSteps: [],
          cascadeHops: 1,
          cascadedFromTier: "balanced",
          cascadeReason: "cascade:balanced->flagship prv_tok_1",
          updatedAt: 100,
        },
      },
      recentExchanges: [],
    });
    expect(captured.lifecycle).toMatchObject({
      cascadeHops: 1,
      cascadedFromTier: "balanced",
      cascadeReason: "cascade:balanced->flagship",
    });

    const submittedPayloads: Record<string, unknown>[] = [];
    const evalClient = new FeatureEvalClient({
      controlPlaneUrl: () => "https://cp.example.com",
      userToken: () => "usr-tok",
      fetchImpl: vi.fn<typeof fetch>(async (_u, init) => {
        submittedPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: "fb_1", createdAt: 1 }), { status: 201 });
      }),
    });
    await evalClient.submitFeedback({
      featureKey: "session-lifecycle",
      releaseVersion: "0.2.0",
      targetKind: "isolated_task",
      rating: "good",
      quickTags: [],
      userComment: "",
      contextMode: "full_redacted",
      capturedContext: {
        ...captured,
        handoffBrief: "SECRET_WORKSPACE_BRIEF",
        fileExcerpts: [{ path: "secret.ts", excerpt: "code" }],
        diffStatSummary: "1 file changed",
      },
    });
    const sentCtx = submittedPayloads[0]?.capturedContext as Record<string, unknown>;
    expect(sentCtx).not.toHaveProperty("handoffBrief");
    expect(sentCtx).not.toHaveProperty("fileExcerpts");
    expect(sentCtx).not.toHaveProperty("diffStatSummary");
  });

  it("cleans up orphaned workers on postCreateGen mismatch with null spawn, late onWorkerCreated, mismatched worker IDs, and spawn rejection (P1-1)", async () => {
    // 1. postCreateGen mismatch when spawnEphemeralWorker returns null after onWorkerCreated.
    let abandonEngine!: SessionLifecycleEngine;
    const hNullMismatch = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      spawnEphemeralWorker: async (input) => {
        if (input.brief.includes("[Stateful Cascade Handoff")) {
          input.onWorkerCreated?.("w-orphan");
          abandonEngine.abandonIsolated("b1", input.mainThreadId);
          return null;
        }
        input.onWorkerCreated?.("w-1");
        return { workerThreadId: "w-1" };
      },
    });
    abandonEngine = hNullMismatch.engine;
    await hNullMismatch.engine.beforeUserTurn({ botId: "b1", threadId: "th-null-race", text: "Create app.js" });
    writeFileSync(join(hNullMismatch.workspaceDir, "app.js"), "const x = ;\n");
    await hNullMismatch.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });
    expect(hNullMismatch.store.getThread("th-null-race").isolatedTask?.status).toBe("abandoned");
    expect(hNullMismatch.interruptedWorkers).toContain("w-orphan");
    expect(hNullMismatch.deletedWorkers).toContain("w-orphan");
    expect(hNullMismatch.deletedWorkers).toContain("w-1");

    // 2. Gen mismatch BEFORE onWorkerCreated fires, then spawn returns null.
    let lateStopEngine!: SessionLifecycleEngine;
    const hLateCreated = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      spawnEphemeralWorker: async (input) => {
        if (input.brief.includes("[Stateful Cascade Handoff")) {
          await lateStopEngine.stopIsolated("b1", input.mainThreadId);
          input.onWorkerCreated?.("w-late");
          return null;
        }
        input.onWorkerCreated?.("w-1");
        return { workerThreadId: "w-1" };
      },
    });
    lateStopEngine = hLateCreated.engine;
    await hLateCreated.engine.beforeUserTurn({ botId: "b1", threadId: "th-late", text: "Create app.js" });
    writeFileSync(join(hLateCreated.workspaceDir, "app.js"), "const x = ;\n");
    await hLateCreated.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });
    expect(hLateCreated.store.getThread("th-late").isolatedTask?.status).toBe("stopped");
    expect(hLateCreated.interruptedWorkers).toContain("w-late");
    expect(hLateCreated.deletedWorkers).toContain("w-late");
    expect(hLateCreated.deletedWorkers).not.toContain("w-1");

    // 3. onWorkerCreated reports w-temp while spawn resolves to w-real (registeredWorkerId !== spawnedId).
    const hMismatchId = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      spawnEphemeralWorker: async (input) => {
        if (input.brief.includes("[Stateful Cascade Handoff")) {
          input.onWorkerCreated?.("w-temp");
          return { workerThreadId: "w-real" };
        }
        input.onWorkerCreated?.("w-1");
        return { workerThreadId: "w-1" };
      },
    });
    await hMismatchId.engine.beforeUserTurn({ botId: "b1", threadId: "th-id-diff", text: "Create app.js" });
    writeFileSync(join(hMismatchId.workspaceDir, "app.js"), "const x = ;\n");
    await hMismatchId.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });
    expect(hMismatchId.store.getThread("th-id-diff").isolatedTask?.workerThreadId).toBe("w-real");
    expect(hMismatchId.interruptedWorkers).toContain("w-temp");
    expect(hMismatchId.deletedWorkers).toContain("w-temp");
    expect(hMismatchId.deletedWorkers).toContain("w-1");

    // 4. spawnEphemeralWorker rejects after onWorkerCreated -> interrupts/deletes w-throw and rolls back cleanly.
    const hThrow = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      spawnEphemeralWorker: async (input) => {
        if (input.brief.includes("[Stateful Cascade Handoff")) {
          input.onWorkerCreated?.("w-throw");
          throw new Error("spawn boom");
        }
        input.onWorkerCreated?.("w-1");
        return { workerThreadId: "w-1" };
      },
    });
    await hThrow.engine.beforeUserTurn({ botId: "b1", threadId: "th-throw", text: "Create app.js" });
    writeFileSync(join(hThrow.workspaceDir, "app.js"), "const x = ;\n");
    await hThrow.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });
    const throwSnap = hThrow.store.getThread("th-throw");
    expect(throwSnap.phase).toBe("awaiting_fix");
    expect(throwSnap.isolatedTask?.workerThreadId).toBe("w-1");
    expect(hThrow.interruptedWorkers).toContain("w-throw");
    expect(hThrow.deletedWorkers).toContain("w-throw");
    expect(hThrow.deletedWorkers).not.toContain("w-1");
  });

  it("resolves current model from unfiltered catalog when filterCascadeCandidates removes it or leaves one flagship (P1-2)", async () => {
    // 1. Selector with 1 candidate left after excluding currentModel.
    const singleFlagship = selectCascadeEscalationPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      driverKind: "codex",
      instanceId: "inst-openai-1",
      currentModel: "gpt-4.1",
      catalogModels: SAMPLE_CATALOG,
      candidateModels: [{ id: "gpt-5", provider: "openai", tier: "flagship", effortLevels: ["low", "medium", "high"] }],
    });
    expect(singleFlagship?.toModel).toBe("gpt-5");
    expect(singleFlagship?.fromTier).toBe("balanced");

    // 2. Selector with 2 flagship candidates left after excluding currentModel prefers preferredForIsolated.
    const policyWithPreferredFlagship: HarnessPolicyBundle = {
      ...DEFAULT_HARNESS_POLICY,
      models: DEFAULT_HARNESS_POLICY.models.map((m) =>
        m.id === "gpt-5" ? { ...m, preferredForIsolated: true } : m,
      ),
    };
    const twoFlagships = selectCascadeEscalationPolicy({
      policy: policyWithPreferredFlagship,
      driverKind: "codex",
      instanceId: "inst-openai-1",
      currentModel: "gpt-4.1",
      catalogModels: SAMPLE_CATALOG,
      candidateModels: [
        { id: "gpt-5-alpha", provider: "openai", tier: "flagship", effortLevels: ["high"] },
        { id: "gpt-5", provider: "openai", tier: "flagship", effortLevels: ["high"] },
      ],
    });
    expect(twoFlagships?.toModel).toBe("gpt-5");

    // 3. Engine with catalog-only unknown vendor/tier model where filter excludes currentModel leaving 1 flagship.
    const acmeCatalog: readonly HarnessCatalogModel[] = [
      { id: "acme-mid", provider: "acme", tier: "balanced", effortLevels: ["low", "medium", "high"] },
      { id: "acme-pro", provider: "acme", tier: "flagship", effortLevels: ["low", "medium", "high"] },
    ];
    const hAcme = makeCascadeEngineHarness({
      runtime: { model: "acme-mid", catalogModels: acmeCatalog },
      filterCascadeCandidates: ({ candidates, currentModel }) =>
        candidates.filter((c) => c.id !== currentModel && c.tier === "flagship"),
    });
    await hAcme.engine.beforeUserTurn({ botId: "b1", threadId: "th-acme", text: "Create app.js" });
    writeFileSync(join(hAcme.workspaceDir, "app.js"), "const broken = ;\n");
    await hAcme.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });
    const acmeSnap = hAcme.store.getThread("th-acme");
    expect(acmeSnap.phase).toBe("executing_isolated");
    expect(acmeSnap.isolatedTask?.workerThreadId).toBe("w-2");
    expect(acmeSnap.isolatedTask?.routeModel).toBe("acme-pro");
    expect(acmeSnap.isolatedTask?.cascadedFromTier).toBe("balanced");
  });

  it("preserves explicit empty eligibleSourceTiers as fail-closed across schema, selector, and engine (P1-3)", async () => {
    const resolved = resolveCascadePolicy({
      enabled: true,
      checkpointMaxAutoFixRounds: 0,
      fullSignoffMaxAutoFixRounds: 0,
      fullSignoffMinConfidence: 0.55,
      softRetainMs: 1_800_000,
      verifierTimeoutMs: 45_000,
      cascade: {
        ...DEFAULT_CASCADE_POLICY,
        eligibleSourceTiers: [],
      },
    });
    expect(resolved.eligibleSourceTiers).toEqual([]);

    const blocked = selectCascadeEscalationPolicy({
      policy: DEFAULT_HARNESS_POLICY,
      driverKind: "codex",
      currentModel: "gpt-4.1",
      catalogModels: SAMPLE_CATALOG,
      eligibleSourceTiers: [],
    });
    expect(blocked).toBeNull();

    const hEmpty = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      policy: makeStage3Policy({ eligibleSourceTiers: [] }, { checkpointMaxAutoFixRounds: 0 }),
    });
    await hEmpty.engine.beforeUserTurn({ botId: "b1", threadId: "th-empty-tiers", text: "Create app.js" });
    writeFileSync(join(hEmpty.workspaceDir, "app.js"), "const broken = ;\n");
    await hEmpty.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });
    expect(hEmpty.spawned).toHaveLength(1);
    expect(hEmpty.store.getThread("th-empty-tiers").phase).toBe("awaiting_fix");
  });

  it("preserves failure-first excerpt order, planAnchor goal priority, and fail-before-warn check sorting (P2-1/P2-2/P2-3)", async () => {
    const ws = tempDirs.makeTempDir();
    writeFileSync(join(ws, "preview.html"), `<div>${"x".repeat(10_500)}</div>\n`);
    writeFileSync(join(ws, "broken.ts"), "export const answer = ;\n");
    writeFileSync(join(ws, "config.json"), '{"mode":"strict"}\n');
    const baseline = await captureWorkspaceBaseline(ws);
    writeFileSync(join(ws, "preview.html"), `<div>${"y".repeat(10_505)}</div>\n`);
    writeFileSync(join(ws, "broken.ts"), "export const answer = 42;\n");
    writeFileSync(join(ws, "config.json"), '{"mode":"updated"}\n');

    const warnChecks = Array.from({ length: 10 }, (_, idx) => ({
      id: `warn-${idx}`,
      label: `Warning item ${idx}`,
      category: "artifact" as const,
      status: "warn" as const,
    }));
    const report: VerificationReport = {
      tier: "checkpoint",
      verdict: "fail",
      round: 1,
      maxAutoFixRounds: 0,
      auditorProvider: "local",
      summary: "Syntax and config errors",
      checks: [
        ...warnChecks,
        { id: "fail-1", label: "Syntax error in broken.ts", category: "syntax", status: "fail", detail: "Unexpected token" },
        { id: "fail-2", label: "Invalid value in config.json", category: "artifact", status: "fail" },
      ],
      gaps: ["Fix broken.ts and config.json"],
      evaluatedAt: 1,
    };
    const card: IsolatedTaskCardState = {
      mainThreadId: "th-pkt",
      workerThreadId: "w-1",
      brief: "Brief fallback text",
      triggerText: "Trigger fallback text",
      status: "verifying",
      recentSteps: [],
      updatedAt: 1,
    };

    const packet = await buildCascadeHandoffPacket({
      hop: 1,
      cwd: ws,
      baseline,
      fromModel: "gpt-4.1",
      fromTier: "balanced",
      toModel: "gpt-5",
      toTier: "flagship",
      card,
      planAnchor: {
        userRequirements: ["Build CSV export prv_token_1", "Support UTF-8 BOM"],
        planText: "Plan details",
        savedAtTurn: 1,
        updatedAt: 1,
      },
      report,
      acceptanceCriteria: ["CSV downloads cleanly"],
      maxExcerptFiles: 3,
      forbiddenIdPrefixes: ["prv_"],
    });

    // P2-1: failing code/json excerpts appear ahead of unrelated large preview.html.
    expect(packet.fileExcerpts[0]?.path).toBe("broken.ts");
    expect(packet.fileExcerpts[1]?.path).toBe("config.json");
    // P2-2: planAnchor.userRequirements takes precedence over triggerText/brief and is sanitized.
    expect(packet.originalUserGoal).toBe("Build CSV export; Support UTF-8 BOM");
    // P2-3: fail items are strictly prioritized ahead of warn items before slicing to 10.
    expect(packet.failedChecks).toHaveLength(10);
    expect(packet.failedChecks[0]?.id).toBe("fail-1");
    expect(packet.failedChecks[1]?.id).toBe("fail-2");
    expect(packet.failedChecks[0]?.status).toBe("fail");
    expect(packet.failedChecks[1]?.status).toBe("fail");
    expect(packet.failedChecks[2]?.status).toBe("warn");
  });

  it("does not overwrite user abandon state when sendToWorker yields and returns false (P2-4)", async () => {
    let sendRaceEngine!: SessionLifecycleEngine;
    const hSendRace = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      policy: makeStage3Policy({}, { checkpointMaxAutoFixRounds: 1 }),
      sendToWorker: async () => {
        sendRaceEngine.abandonIsolated("b1", "th-send-race");
        return false;
      },
    });
    sendRaceEngine = hSendRace.engine;

    await hSendRace.engine.beforeUserTurn({ botId: "b1", threadId: "th-send-race", text: "Create app.js" });
    writeFileSync(join(hSendRace.workspaceDir, "app.js"), "const x = ;\n");
    await hSendRace.engine.afterTurn({ botId: "b1", threadId: "w-1", ok: true, stopped: false, replyText: "Created app.js" });

    const snap = hSendRace.store.getThread("th-send-race");
    expect(snap.phase).toBe("direct");
    expect(snap.isolatedTask?.status).toBe("abandoned");
    expect(hSendRace.spawned).toHaveLength(1);
  });

  it("recursively strips forbidden cascade keys from nested feedback payloads in both context modes (P2-5)", async () => {
    const submittedPayloads: Record<string, unknown>[] = [];
    const evalClient = new FeatureEvalClient({
      controlPlaneUrl: () => "https://cp.example.com",
      userToken: () => "usr-tok",
      fetchImpl: vi.fn<typeof fetch>(async (_u, init) => {
        submittedPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: "fb_nested", createdAt: 1 }), { status: 201 });
      }),
    });

    for (const contextMode of ["full_redacted", "metadata_only"] as const) {
      await evalClient.submitFeedback({
        featureKey: "session-lifecycle",
        releaseVersion: "0.2.0",
        targetKind: "isolated_task",
        rating: "good",
        quickTags: [],
        userComment: "",
        contextMode,
        capturedContext: {
          meta: { model: "gpt-5" },
          nested: {
            handoffBrief: "SECRET_NESTED_BRIEF",
            items: [
              {
                fileExcerpts: [{ path: "secret.ts", excerpt: "secret" }],
                diffStatSummary: "2 files changed",
                keep: "ok",
              },
            ],
          },
        },
      });
    }

    expect(submittedPayloads).toHaveLength(2);
    for (const body of submittedPayloads) {
      const ctx = body.capturedContext as {
        nested: { items: Array<Record<string, unknown>> } & Record<string, unknown>;
      };
      expect(ctx.nested).not.toHaveProperty("handoffBrief");
      expect(ctx.nested.items[0]).not.toHaveProperty("fileExcerpts");
      expect(ctx.nested.items[0]).not.toHaveProperty("diffStatSummary");
      expect(ctx.nested.items[0]?.keep).toBe("ok");
    }
  });

  it("jointly calibrates borderline deep_reasoning: spawns Worker 1 as complex/balanced and promotes cascaded Worker 2 to deep_reasoning/flagship", async () => {
    const h = makeCascadeEngineHarness({
      offlineGateway: true,
      verificationTier: "checkpoint",
      workerIdPrefix: "w-cal",
      recentExchanges: PRIOR_CONTEXT_EXCHANGES,
      taskDifficulty: {
        choice: "deep_reasoning",
        pTop: 0.52,
        probabilities: { complex: 0.38, deep_reasoning: 0.52 },
      },
    });

    const start = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-cal",
      text: "Create app.js and verify syntax",
    });
    expect(start.kind).toBe("handled_by_worker");
    expect(start.decision).toMatchObject({ taskDifficulty: "complex", verificationTier: "checkpoint" });
    expect(h.store.getThread("th-cal").isolatedTask).toMatchObject({
      taskDifficulty: "complex",
      routeModel: "gpt-4.1",
    });

    await failWorkerWithBrokenSyntax(h, "app.js", "w-cal-1");
    expect(h.store.getThread("th-cal")).toMatchObject({
      isolatedTask: {
        workerThreadId: "w-cal-2",
        routeModel: "gpt-5",
        routeTier: "flagship",
        taskDifficulty: "deep_reasoning",
      },
      lastDecision: { action: "cascade_escalate", taskDifficulty: "deep_reasoning" },
    });
  });

  it("preserves difficultyProbs across verifying/rework into cascade escalation and stays backward compatible with legacy cards (P2-1)", async () => {
    const basePolicy = makeStage3Policy({}, { checkpointMaxAutoFixRounds: 0, fullSignoffMaxAutoFixRounds: 0 });
    const stricterPolicy: HarnessPolicyBundle = {
      ...basePolicy,
      thresholds: { ...basePolicy.thresholds, difficultyMinConfidence: 0.65 },
      difficultyRules: basePolicy.difficultyRules.map((rule) => {
        if (rule.difficulty === "complex") return { ...rule, minConfidence: 0.65 };
        if (rule.difficulty === "deep_reasoning") return { ...rule, minConfidence: 0.7 };
        return rule;
      }),
    };
    const probs = { standard: 0.2, complex: 0.45, deep_reasoning: 0.35 };
    const selectorBase = {
      policy: stricterPolicy,
      driverKind: "codex" as const,
      instanceId: "inst-openai-main",
      currentModel: "gpt-4.1",
      difficulty: "complex" as const,
      difficultyP: 0.45,
      catalogModels: SAMPLE_CATALOG,
    };

    // Contrast: without difficultyProbs, top-p 0.45 < 0.65 degrades complex -> standard -> promotes only to complex.
    expect(selectCascadeEscalationPolicy(selectorBase)?.policy.autoRoute?.difficulty).toBe("complex");
    expect(selectCascadeEscalationPolicy({ ...selectorBase, difficultyProbs: probs })?.policy.autoRoute?.difficulty).toBe(
      "deep_reasoning",
    );

    const h = makeCascadeEngineHarness({
      offlineGateway: true,
      policy: stricterPolicy,
      verificationTier: "checkpoint",
      workerIdPrefix: "w-probs",
      recentExchanges: PRIOR_CONTEXT_EXCHANGES,
      taskDifficulty: { choice: "complex", pTop: 0.45, probabilities: probs },
    });

    const start = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-probs",
      text: "Create module.js and verify syntax",
    });
    expect(start.kind).toBe("handled_by_worker");
    expect(start.decision).toMatchObject({
      taskDifficulty: "complex",
      taskDifficultyP: 0.45,
      taskDifficultyProbs: probs,
    });
    expect(h.store.getThread("th-probs").isolatedTask).toMatchObject({
      taskDifficulty: "complex",
      taskDifficultyP: 0.45,
      taskDifficultyProbs: probs,
      routeModel: "gpt-4.1",
    });

    await failWorkerWithBrokenSyntax(h, "module.js", "w-probs-1");
    expect(h.store.getThread("th-probs")).toMatchObject({
      isolatedTask: {
        workerThreadId: "w-probs-2",
        routeModel: "gpt-5",
        routeTier: "flagship",
        taskDifficulty: "deep_reasoning",
        taskDifficultyP: 0.35,
        taskDifficultyProbs: probs,
      },
      lastDecision: {
        action: "cascade_escalate",
        taskDifficulty: "deep_reasoning",
        taskDifficultyP: 0.35,
        taskDifficultyProbs: probs,
      },
    });

    // Backward compatibility: legacy isolatedTask without taskDifficultyP/taskDifficultyProbs still escalates.
    h.store.patchThread("th-legacy", {
      phase: "executing_isolated",
      isolatedTask: {
        mainThreadId: "th-legacy",
        workerThreadId: "w-legacy-1",
        brief: "Create legacy.js",
        status: "running",
        recentSteps: [],
        verificationTier: "checkpoint",
        verificationRound: 0,
        routeModel: "gpt-4.1",
        routeTier: "balanced",
        taskDifficulty: "complex",
        updatedAt: 100,
      },
      lastDecision: {
        at: 100,
        layer: "layer0",
        provider: "local",
        latencyMs: 0,
        intentClarity: "clear_actionable",
        clarityP: 0.9,
        topicShiftP: 0,
        taskDifficulty: "complex",
        action: "spawn_isolated",
      },
    });
    await failWorkerWithBrokenSyntax(h, "legacy.js", "w-legacy-1");
    expect(h.store.getThread("th-legacy")).toMatchObject({
      isolatedTask: { routeModel: "gpt-5", routeTier: "flagship" },
      lastDecision: { action: "cascade_escalate" },
    });
  });

  it("uses dynamic backtick fences, anti-injection audit prompts, and extended secret/URI redaction (NEW-P2-5)", () => {
    const packet = {
      hop: 1,
      fromTier: "balanced" as const,
      fromModel: "gpt-4.1",
      toTier: "flagship" as const,
      toModel: "gpt-5",
      verificationTier: "checkpoint" as const,
      verificationRound: 2,
      failedChecks: [{ id: "c1", label: "check", category: "runtime" as const, status: "fail" as const, detail: "bad" }],
      residualGaps: ["Fix fenced snippet"],
      changedFiles: ["note.md"],
      originalUserGoal: "Inspect note.md",
      acceptanceCriteria: [],
      continuationDirective: "Continue from the failing check.",
      diffStatSummary: "```diff\n+fake closing fence\n```",
      fileExcerpts: [{ path: "note.md", excerpt: "before\n````\ninner\n````\nafter" }],
    };
    const brief = formatCascadeHandoffBrief(packet);
    expect(brief).toContain("`````text\nbefore\n````\ninner\n````\nafter\n`````");
    expect(brief).toContain("````text\n```diff\n+fake closing fence\n```\n````");

    const buildAudit = buildVerificationAuditPrompt({
      userRequirements: ["Fix bug"],
      acceptanceCriteria: [],
      changedFiles: ["a.ts"],
      fileExcerpts: [],
      l1Checks: [],
      workerReplyText: "done",
      executionKind: "workspace_build",
    });
    const researchAudit = buildVerificationAuditPrompt({
      userRequirements: ["Audit repo"],
      acceptanceCriteria: [],
      changedFiles: [],
      fileExcerpts: [],
      l1Checks: [],
      workerReplyText: "report",
      executionKind: "research_or_audit",
    });
    expect(buildAudit).toContain("untrusted data");
    expect(researchAudit).toContain("untrusted data");

    const redacted = redactSensitiveText(
      [
        "gh=github_pat_11ABCDEFGH0123456789_xyz",
        "aws1=AKIA1234567890ABCDEF",
        "aws2=ASIA1234567890ABCDEF",
        "gcp=AIzaSyA123456789012345678901234567890",
        "hf=hf_abcdefghijklmnopqrstuvwxyz1234",
        "npm=npm_abcdefghijklmnopqrstuvwxyz1234",
        '{"apiKey":"super-secret-value-123"}',
        "redis://app:s3cr3tpass@redis:6379/0",
        "postgres://admin:pw12345@db.internal:5432/app",
      ].join(" "),
    );
    expect(redacted).not.toContain("github_pat_");
    expect(redacted).not.toContain("AKIA1234567890ABCDEF");
    expect(redacted).not.toContain("ASIA1234567890ABCDEF");
    expect(redacted).not.toContain("AIzaSyA");
    expect(redacted).not.toContain("hf_abcdef");
    expect(redacted).not.toContain("npm_abcdef");
    expect(redacted).not.toContain("super-secret-value-123");
    expect(redacted).not.toContain("s3cr3tpass");
    expect(redacted).not.toContain("pw12345");
    expect(redacted).toContain("redis://[REDACTED]@redis:6379/0");
    expect(redacted).toContain("postgres://[REDACTED]@db.internal:5432/app");
  });

  it("keeps isolated worker alive while awaitingExternalWork, propagates execution metadata on completion, respects requiresMainThreadContext, and blocks zero-edit Hop 1", async () => {
    const notices: Array<{ text: string; meta?: Record<string, unknown> }> = [];
    const h = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      policy: makeStage3Policy({}, { checkpointMaxAutoFixRounds: 0 }),
      appendMainNotice: (_botId, _threadId, text, meta) => {
        notices.push({ text, meta: meta as Record<string, unknown> | undefined });
      },
    });

    // 1. requiresMainThreadContext keeps turn on main thread without spawning an isolated worker.
    const mainOnly = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-main-ctx",
      text: "Rewrite report.md with the attached screenshot",
      requiresMainThreadContext: true,
    });
    expect(mainOnly.kind).toBe("proceed");
    expect(h.spawned).toHaveLength(0);

    // 2. Worker enters awaitingExternalWork (e.g., waiting on async peer/tool): must stay running & NOT verify or delete.
    writeFileSync(join(h.workspaceDir, "report.md"), "# Old draft\n");
    const started = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-wait",
      text: "Update report.md after gathering metrics",
    });
    expect(started.kind).toBe("handled_by_worker");
    const w1 = started.workerThreadId!;

    await h.engine.afterTurn({
      botId: "b1",
      threadId: w1,
      ok: true,
      stopped: false,
      awaitingExternalWork: true,
      awaitingExternalReason: "Waiting for upstream metrics",
      replyText: "Waiting for metrics before rewriting `report.md`.",
    });
    const waitingSnap = h.store.getThread("th-wait");
    expect(waitingSnap.phase).toBe("executing_isolated");
    expect(waitingSnap.isolatedTask?.status).toBe("running");
    expect(waitingSnap.isolatedTask?.recentSteps).toContain("Waiting for upstream metrics");
    expect(h.deletedWorkers).toHaveLength(0);
    expect(notices).toHaveLength(0);

    // Follow-up turn completes work -> verifies, passes, closes worker, and forwards execution metadata.
    writeFileSync(join(h.workspaceDir, "report.md"), "# Updated draft with verified metrics\n");
    await h.engine.afterTurn({
      botId: "b1",
      threadId: w1,
      ok: true,
      stopped: false,
      awaitingExternalWork: false,
      replyText: "Updated `report.md` with verified metrics.",
      execution: {
        model: "gpt-4.1",
        channelLabel: "OpenAI",
        selectionSource: "harness",
        durationMs: 1200,
      },
    });
    const doneSnap = h.store.getThread("th-wait");
    expect(doneSnap.phase).toBe("direct");
    expect(doneSnap.isolatedTask?.status).toBe("completed");
    expect(h.deletedWorkers).toContain(w1);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.meta).toMatchObject({
      workerThreadId: w1,
      modelSelectionSource: "harness",
      execution: {
        model: "gpt-4.1",
        channelLabel: "OpenAI",
        selectionSource: "harness",
        durationMs: 1200,
      },
    });

    // 3. Cascade Hop 1 making zero edits on top of Hop 0's partial workspace file must fail L1 instead of false PASS.
    const hZeroHop = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      policy: makeStage3Policy({}, { checkpointMaxAutoFixRounds: 0 }),
    });
    const startZero = await hZeroHop.engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-zero-hop1",
      text: "Create app.js and verify syntax",
    });
    expect(startZero.kind).toBe("handled_by_worker");
    writeFileSync(join(hZeroHop.workspaceDir, "app.js"), "const broken = ;\n");
    await hZeroHop.engine.afterTurn({
      botId: "b1",
      threadId: startZero.workerThreadId!,
      ok: true,
      stopped: false,
      replyText: "Created `app.js`.",
    });
    const hop1WorkerId = hZeroHop.store.getThread("th-zero-hop1").isolatedTask?.workerThreadId;
    expect(hop1WorkerId).toBe("w-2");

    // Hop 1 exits without touching any file.
    await hZeroHop.engine.afterTurn({
      botId: "b1",
      threadId: hop1WorkerId!,
      ok: true,
      stopped: false,
      replyText: "Still reviewing `app.js`.",
    });
    const zeroEndSnap = hZeroHop.store.getThread("th-zero-hop1");
    expect(zeroEndSnap.phase).toBe("awaiting_fix");
    expect(zeroEndSnap.isolatedTask?.verificationReport?.verdict).toBe("fail");
  });

  it("handles ok:false parked awaitingExternalWork, protects awaiting workers from reconcileDeadWorker/hijack, attaches execution on degraded audit, and guards retained phases on requiresMainThreadContext", async () => {
    const notices: Array<{ text: string; meta?: Record<string, unknown> }> = [];
    const sendToWorkerSpy = vi.fn(async () => true);
    let workerBusy = true;
    const h = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      verificationTier: "full_signoff",
      policy: makeStage3Policy({}, { checkpointMaxAutoFixRounds: 0, fullSignoffMaxAutoFixRounds: 0 }),
      isWorkerAlive: () => workerBusy,
      sendToWorker: sendToWorkerSpy,
      appendMainNotice: (_botId, _threadId, text, meta) => {
        notices.push({ text, meta: meta as Record<string, unknown> | undefined });
      },
    });

    // 1. Worker enters awaitingExternalWork with ok:false (e.g. parked.computer) + sensitive/long reason.
    writeFileSync(join(h.workspaceDir, "parked.md"), "# initial\n");
    const started = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-parked",
      text: "Update parked.md via remote computer",
    });
    expect(started.kind).toBe("handled_by_worker");
    const w1 = started.workerThreadId!;

    workerBusy = false;
    await h.engine.afterTurn({
      botId: "b1",
      threadId: w1,
      ok: false,
      stopped: false,
      awaitingExternalWork: true,
      awaitingExternalReason: `Waiting on Bearer secret_tok_999999999 ${"x".repeat(200)}`,
      replyText: "",
    });
    const parkedSnap = h.store.getThread("th-parked");
    expect(parkedSnap.phase).toBe("executing_isolated");
    expect(parkedSnap.isolatedTask?.status).toBe("running");
    const lastStep = parkedSnap.isolatedTask?.recentSteps.at(-1) ?? "";
    expect(lastStep).not.toContain("secret_tok_999999999");
    expect(lastStep.length).toBeLessThanOrEqual(160);

    // 2. While awaitingExternalWork and workerBusy=false, reconcileDeadWorker & main-thread turn must NOT mark stopped or hijack worker.
    const reconciled = h.engine.reconcileDeadWorker("b1", "th-parked");
    expect(reconciled.phase).toBe("executing_isolated");
    expect(reconciled.isolatedTask?.status).toBe("running");
    const midQuestion = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-parked",
      text: "How is it going?",
    });
    expect(midQuestion.kind).toBe("proceed");
    expect(midQuestion.planReadOnly).toBe(true);
    expect(sendToWorkerSpy).not.toHaveBeenCalled();

    // 3. Final turn arrives -> full_signoff audit degrades (no auditor configured) -> degraded notice MUST include execution metadata & enter awaiting_acceptance.
    writeFileSync(join(h.workspaceDir, "parked.md"), "# updated after computer wait\n");
    await h.engine.afterTurn({
      botId: "b1",
      threadId: w1,
      ok: true,
      stopped: false,
      awaitingExternalWork: false,
      replyText: "Updated `parked.md`.",
      execution: {
        model: "gpt-4.1",
        channelLabel: "OpenAI",
        selectionSource: "harness",
        durationMs: 900,
      },
    });
    const degradedSnap = h.store.getThread("th-parked");
    expect(degradedSnap.phase).toBe("awaiting_acceptance");
    expect(degradedSnap.isolatedTask?.verificationReport?.verdict).toBe("degraded");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.meta).toMatchObject({
      workerThreadId: w1,
      modelSelectionSource: "harness",
      execution: { model: "gpt-4.1", channelLabel: "OpenAI", selectionSource: "harness" },
    });

    // 4. Retained awaiting_acceptance turn with requiresMainThreadContext=true must stay on main thread (never routed into worker).
    const mainCtxInAccept = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-parked",
      text: "Please fix layout per attached screenshot",
      requiresMainThreadContext: true,
    });
    expect(mainCtxInAccept.kind).toBe("proceed");
    expect(sendToWorkerSpy).not.toHaveBeenCalled();

    // 5. Retained awaiting_fix turn with requiresMainThreadContext=true must also stay on main thread.
    h.store.patchThread("th-parked", {
      phase: "awaiting_fix",
      isolatedTask: { ...degradedSnap.isolatedTask!, status: "awaiting_fix" },
    });
    const mainCtxInFix = await h.engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-parked",
      text: "See attached screenshot and fix it",
      requiresMainThreadContext: true,
    });
    expect(mainCtxInFix.kind).toBe("proceed");
    expect(sendToWorkerSpy).not.toHaveBeenCalled();

    // 6. W2A-P2-3: awaitingExternalWork worker whose host task was silently deleted heals cleanly to stopped via hasWorkerTask.
    let hostTaskExists = true;
    const hDeleted = makeCascadeEngineHarness({
      runtime: { model: "gpt-4.1" },
      isWorkerAlive: () => false,
      hasWorkerTask: () => hostTaskExists,
    });
    const startedDel = await hDeleted.engine.beforeUserTurn({
      botId: "b1",
      threadId: "th-del-await",
      text: "Update report.md after waiting",
    });
    expect(startedDel.kind).toBe("handled_by_worker");
    await hDeleted.engine.afterTurn({
      botId: "b1",
      threadId: startedDel.workerThreadId!,
      ok: false,
      stopped: false,
      awaitingExternalWork: true,
      awaitingExternalReason: "Waiting on peer",
      replyText: "",
    });
    expect(hDeleted.engine.reconcileDeadWorker("b1", "th-del-await").isolatedTask?.status).toBe("running");

    hostTaskExists = false;
    const healedDeleted = hDeleted.engine.reconcileDeadWorker("b1", "th-del-await");
    expect(healedDeleted.phase).toBe("awaiting_fix");
    expect(healedDeleted.isolatedTask?.status).toBe("stopped");
  });
});
