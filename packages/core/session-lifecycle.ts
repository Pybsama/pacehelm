import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  ROUTING_STRATEGIES,
  type FeatureEvalContextMode,
  type FeatureEvalTargetKind,
  type HarnessCatalogModel,
  type HarnessPolicyBundle,
  type HarnessThreadRuntimeContext,
  type RetryReadOnlyReplyErrorStatus,
  type RetryReadOnlyReplyInput,
  type RetryReadOnlyReplyResult,
  type RoutingStrategy,
  type SessionLifecycleDecision,
  type SessionLifecycleToggles,
  type ThreadLifecycleSnapshot,
  type TurnExecutionPolicy,
} from "../shared/contracts.ts";
import {
  buildExecutionTraceSummary,
  ExecutionTraceSummarySchema,
  sanitizeTraceId,
  type ExecutionTraceSummary,
  type RouteSelectionSource,
} from "../shared/execution-trace.ts";
import {
  InstanceLocalUsageSnapshotSchema,
  type InstanceLocalUsageSnapshot,
} from "../shared/local-usage.ts";
import {
  ManagedRoutingStateViewSchema,
  resolveManagedRoutingPolicy,
  type ManagedRoutingStateView,
} from "../shared/managed-routing.ts";
import { collectSessionLifecycleContext, FeatureEvalClient } from "./eval-client.ts";
import {
  SessionLifecycleJudgeClient,
  type LegacySystemOneConfig,
  type LocalDeciderAnswer,
  type OwnEngineJudgeTarget,
} from "./judge-client.ts";
import {
  SessionLifecycleEngine,
  type ActiveIsolatedWorkerInfo,
  type BeforeTurnOutcome,
  type ParentInterruptResult,
} from "./lifecycle-engine.ts";
import type { BriefExchange } from "./readonly-policy.ts";
import { SessionLifecycleStore } from "./state-store.ts";

export interface SessionLifecycleHostDeps {
  dataDir: string;
  appVersion: () => string | undefined;
  controlPlaneUrl: () => string | null;
  gatewayBaseUrl: () => string | null;
  userToken: () => string | null;
  defaultPolicy?: HarnessPolicyBundle;
  legacySystemOne?: LegacySystemOneConfig;
  localDecide?: (input: {
    kind: "pre" | "post";
    state: Record<string, unknown>;
    phase: ThreadLifecycleSnapshot["phase"];
    signal: AbortSignal;
  }) => Promise<LocalDeciderAnswer | null>;
  ownEngineJudge?: (botId: string, threadId: string) => OwnEngineJudgeTarget | null;
  getRecentExchanges: (threadId: string) => BriefExchange[];
  getMessageExecution?: (botId: string, threadId: string, messageId: string) => ExecutionTraceSummary | undefined;
  retryReadOnlyReply?: (input: RetryReadOnlyReplyInput) => Promise<RetryReadOnlyReplyResult>;
  getManagedRoutingConfig?: (botId: string, threadId?: string) => ManagedRoutingStateView | null | undefined;
  getLocalUsageSnapshots?: (
    instanceId?: string,
  ) => readonly InstanceLocalUsageSnapshot[] | Promise<readonly InstanceLocalUsageSnapshot[]>;
  canReadLocalUsage?: (auth: unknown) => boolean;
  forbiddenEvalIdPrefixes?: readonly string[];
  getThreadMeta: (botId: string, threadId: string) => {
    driverKind: string;
    model: string;
    place: string;
    contextTokens?: number;
    windowTokens?: number;
    contextPct: number | null;
    instanceId?: string;
    cacheStats?: { input?: number; cachedInput?: number; output?: number };
  };
  getThreadRuntime?: (botId: string, threadId: string) => HarnessThreadRuntimeContext | undefined;
  hasWorkspaceDiff: (botId: string, threadId: string) => boolean;
  getWorkspaceDir?: (botId: string, threadId: string) => string | undefined;
  isWorkerAlive?: (botId: string, workerThreadId: string) => boolean;
  hasWorkerTask?: (botId: string, workerThreadId: string) => boolean;
  runIndependentAudit?: (input: {
    botId: string;
    threadId: string;
    prompt: string;
    timeoutMs: number;
  }) => Promise<{ text: string; provider: string; model?: string } | null>;
  filterCascadeCandidates?: (input: {
    botId: string;
    threadId: string;
    instanceId?: string;
    currentModel: string;
    candidates: readonly HarnessCatalogModel[];
  }) => readonly HarnessCatalogModel[] | Promise<readonly HarnessCatalogModel[]>;
  startFresh: (botId: string, threadId: string) => { id: string } | null;
  spawnEphemeralWorker: (input: {
    botId: string;
    mainThreadId: string;
    brief: string;
    policy?: TurnExecutionPolicy;
    onWorkerCreated?: (workerThreadId: string) => void;
  }) => Promise<{ workerThreadId: string } | null>;
  sendToWorker: (input: { botId: string; workerThreadId: string; text: string; policy?: TurnExecutionPolicy }) => Promise<boolean>;
  deleteWorkerTask: (botId: string, workerThreadId: string) => void;
  appendMainNotice: (
    botId: string,
    threadId: string,
    text: string,
    meta?: {
      kind?: "activity" | "text";
      turnSucceeded?: boolean;
      workerThreadId?: string;
      execution?: ExecutionTraceSummary;
      modelSelectionSource?: RouteSelectionSource;
    },
  ) => void;
  scheduleWarmCompact: (target: { botId: string; threadId: string; instanceId: string }, contextTokens?: number) => void;
  interruptWorker: (botId: string, workerThreadId: string) => Promise<void>;
  replayWithPriorContext: (input: { botId: string; threadId: string; text: string }) => Promise<void>;
  broadcastLifecycle: (event: {
    type: "lifecycle.state" | "lifecycle.decision" | "lifecycle.bot_toggle";
    threadId: string;
    snapshot?: ThreadLifecycleSnapshot;
    decision?: SessionLifecycleDecision;
    botId?: string;
    botEnabled?: boolean;
    botOverride?: boolean | null;
    botStrategy?: RoutingStrategy | null;
    managedRouting?: ManagedRoutingStateView;
  }) => void;
  onDecisionLog?: (row: {
    seam: string;
    provider: string;
    model?: string;
    ok: boolean;
    reason?: string;
    status?: number;
    choice?: string;
    pTop: number | null;
    margin: number | null;
    latencyMs: number;
    state: unknown;
  }) => void;
  botIdForMainThread: (threadId: string) => string | undefined;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;
  mayChat: (auth: unknown, botId: string) => boolean;
  isOwnerOrAdmin: (auth: unknown) => boolean;
  fetchImpl?: typeof fetch;
}

export type ExtensionRouteArgs = {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  url: URL;
  method: string;
  auth: unknown;
  json: (res: ServerResponse, status: number, body: unknown) => boolean;
  pass: symbol;
};

const ToggleBodySchema = z.strictObject({
  botId: z.string().trim().min(1).max(200).optional(),
  threadId: z.string().trim().min(1).max(200).optional(),
  enabled: z.boolean().optional(),
  strategy: z.enum(ROUTING_STRATEGIES).nullable().optional(),
  clearOverride: z.boolean().optional(),
  clarify: z.boolean().optional(),
  isolatedExec: z.boolean().optional(),
  verify: z.boolean().optional(),
  warmCompact: z.boolean().optional(),
  autoFresh: z.boolean().optional(),
  autoRoute: z.boolean().optional(),
});

const ThreadActionBodySchema = z.strictObject({
  botId: z.string().trim().min(1).max(200),
  threadId: z.string().trim().min(1).max(200),
});

export const SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH = "/api/ext/session-lifecycle/retry-with-model" as const;
export const SESSION_LIFECYCLE_LOCAL_USAGE_PATH = "/api/ext/session-lifecycle/local-usage" as const;
export const FEATURE_EVAL_ASSIGNMENTS_PATH = "/api/ext/feature-eval/assignments" as const;

/** Read-only PaceHelm lifecycle extension route paths exposed for proxy allowlists. */
export const PACEHELM_LIFECYCLE_READ_EXT_ROUTES: readonly string[] = [
  "/api/ext/session-lifecycle/state",
  SESSION_LIFECYCLE_LOCAL_USAGE_PATH,
  FEATURE_EVAL_ASSIGNMENTS_PATH,
] as const;

/** Canonical stateless PaceHelm lifecycle & evaluation extension route paths. */
export const PACEHELM_LIFECYCLE_EXT_ROUTES: readonly string[] = [
  "/api/ext/session-lifecycle/state",
  "/api/ext/session-lifecycle/toggle",
  "/api/ext/session-lifecycle/skip-clarify",
  "/api/ext/session-lifecycle/stop-isolated",
  "/api/ext/session-lifecycle/abandon-isolated",
  "/api/ext/session-lifecycle/accept-isolated",
  "/api/ext/session-lifecycle/verify-isolated",
  "/api/ext/session-lifecycle/undo-fresh",
  SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH,
  SESSION_LIFECYCLE_LOCAL_USAGE_PATH,
  FEATURE_EVAL_ASSIGNMENTS_PATH,
  "/api/ext/feature-eval/feedback",
] as const;

export const RetryModelSelectionSchema = z.strictObject({
  instanceId: z.string().trim().min(1).max(128),
  model: z.string().trim().min(1).max(160),
  variant: z.string().trim().min(1).max(64).optional(),
  effort: z.string().trim().min(1).max(64).optional(),
});

export const RetryWithModelBodySchema = z.strictObject({
  botId: z.string().trim().min(1).max(200),
  threadId: z.string().trim().min(1).max(200),
  messageId: z.string().trim().min(1).max(200),
  modelSelection: RetryModelSelectionSchema,
  routeKey: z.string().trim().min(1).max(256).optional(),
});

const EvalCollectBodySchema = z.strictObject({
  featureKey: z.string().min(2).max(64),
  releaseVersion: z.string().min(1).max(64),
  targetKind: z.enum(["message", "isolated_task", "auto_fresh", "warm_compact", "other"]),
  botId: z.string().trim().min(1).max(200),
  threadId: z.string().trim().min(1).max(200),
  contextMode: z.enum(["full_redacted", "metadata_only"]),
  rating: z.enum(["good", "bad", "suggestion"]),
  quickTags: z.array(z.string().max(48)).max(12).default([]),
  userComment: z.string().max(2_000).default(""),
  previewOnly: z.boolean().optional(),
  messageId: z.string().trim().min(1).max(200).optional(),
  decisionId: z.string().trim().min(1).max(128).optional(),
  execution: ExecutionTraceSummarySchema.optional(),
});

type RetryWithModelBody = z.infer<typeof RetryWithModelBodySchema>;
type ToggleBody = z.infer<typeof ToggleBodySchema>;
type ThreadActionBody = z.infer<typeof ThreadActionBodySchema>;
type EvalCollectBody = z.infer<typeof EvalCollectBodySchema>;
type RetryCatchStatus = RetryReadOnlyReplyErrorStatus | 500;

interface RouteQueryCtx {
  res: ServerResponse;
  url: URL;
  auth: unknown;
  json: ExtensionRouteArgs["json"];
}

interface RouteAuthResponseCtx {
  res: ServerResponse;
  auth: unknown;
  json: ExtensionRouteArgs["json"];
}

interface RouteRequestCtx extends RouteAuthResponseCtx {
  req: IncomingMessage;
}

interface RouteRequestWithUrlCtx extends RouteRequestCtx {
  url: URL;
}

const THREAD_ACTION_PATHS = new Set([
  "/api/ext/session-lifecycle/skip-clarify",
  "/api/ext/session-lifecycle/stop-isolated",
  "/api/ext/session-lifecycle/abandon-isolated",
  "/api/ext/session-lifecycle/accept-isolated",
  "/api/ext/session-lifecycle/verify-isolated",
  "/api/ext/session-lifecycle/undo-fresh",
]);

function normalizeRetryErrorStatus(rawStatus: unknown): RetryReadOnlyReplyErrorStatus | null {
  if (rawStatus === 400 || rawStatus === 404 || rawStatus === 409) {
    return rawStatus;
  }
  return null;
}

function verifyThreadOwnershipAndAuth(
  deps: SessionLifecycleHostDeps,
  ctx: RouteAuthResponseCtx,
  target: { botId: string; threadId: string; url: URL },
): boolean {
  if (ctx.auth === null || ctx.auth === undefined) {
    ctx.json(ctx.res, 403, { error: "Forbidden." });
    return false;
  }
  const queryBotId = target.url.searchParams.get("botId")?.trim() || undefined;
  if (queryBotId && queryBotId !== target.botId) {
    ctx.json(ctx.res, 400, { error: "Mismatched botId." });
    return false;
  }
  const queryThreadId = target.url.searchParams.get("threadId")?.trim() || undefined;
  if (queryThreadId && queryThreadId !== target.threadId) {
    ctx.json(ctx.res, 400, { error: "Mismatched threadId." });
    return false;
  }
  const ownerBotId = deps.botIdForMainThread(target.threadId);
  if (ownerBotId && ownerBotId !== target.botId) {
    ctx.json(ctx.res, 400, { error: "Mismatched botId." });
    return false;
  }
  if (!ownerBotId && !deps.isOwnerOrAdmin(ctx.auth)) {
    ctx.json(ctx.res, 403, { error: "Forbidden." });
    return false;
  }
  if (!deps.mayChat(ctx.auth, target.botId)) {
    ctx.json(ctx.res, 403, { error: "Forbidden." });
    return false;
  }
  return true;
}

async function parseAuthorizedRetryBody(
  deps: SessionLifecycleHostDeps,
  ctx: RouteRequestWithUrlCtx,
): Promise<RetryWithModelBody | null> {
  const body = RetryWithModelBodySchema.safeParse(await deps.readBody(ctx.req, 8_192).catch(() => null));
  if (!body.success) {
    ctx.json(ctx.res, 400, { error: "Invalid retry payload." });
    return null;
  }
  if (!verifyThreadOwnershipAndAuth(deps, ctx, { botId: body.data.botId, threadId: body.data.threadId, url: ctx.url })) {
    return null;
  }
  return body.data;
}

function serializeRetryFailure(result: Extract<RetryReadOnlyReplyResult, { ok: false }>): {
  status: RetryReadOnlyReplyErrorStatus;
  payload: Record<string, unknown>;
} {
  return {
    status: normalizeRetryErrorStatus(result.status) ?? 409,
    payload: {
      ok: false,
      error: result.error,
      ...(result.code ? { code: result.code } : {}),
      ...(result.reasons ? { reasons: result.reasons } : {}),
      ...(result.blockingTools ? { blockingTools: result.blockingTools } : {}),
    },
  };
}

function resolveRetryCatchError(err: unknown): { status: RetryCatchStatus; message: string } {
  const rawStatus = err && typeof err === "object" && "status" in err ? err.status : undefined;
  const status: RetryCatchStatus = normalizeRetryErrorStatus(rawStatus) ?? 500;
  const hasMessage = err instanceof Error && Boolean(err.message);
  const message = status !== 500 && hasMessage ? err.message : "Failed to retry reply with selected model.";
  return { status, message };
}

async function handleRetryWithModelRoute(
  deps: SessionLifecycleHostDeps,
  ctx: RouteRequestWithUrlCtx,
): Promise<boolean> {
  const payload = await parseAuthorizedRetryBody(deps, ctx);
  if (!payload) return true;
  if (!deps.retryReadOnlyReply) {
    return ctx.json(ctx.res, 501, { error: "Read-only retry with model is not supported by this host." });
  }
  try {
    const result = await deps.retryReadOnlyReply({
      botId: payload.botId,
      threadId: payload.threadId,
      messageId: payload.messageId,
      modelSelection: payload.modelSelection,
      ...(payload.routeKey ? { routeKey: payload.routeKey } : {}),
      auth: ctx.auth,
    });
    if (result.ok) {
      return ctx.json(ctx.res, 200, {
        ok: true,
        parentId: result.parentId,
        messageId: result.messageId,
        ...(result.retryMessageId ? { retryMessageId: result.retryMessageId } : {}),
        branchCreated: true,
      });
    }
    const failure = serializeRetryFailure(result);
    return ctx.json(ctx.res, failure.status, failure.payload);
  } catch (err) {
    const { status, message } = resolveRetryCatchError(err);
    return ctx.json(ctx.res, status, { ok: false, error: message });
  }
}

function readHostManagedRoutingConfig(
  deps: SessionLifecycleHostDeps,
  botId: string,
  threadId?: string,
): ManagedRoutingStateView | undefined {
  if (!deps.getManagedRoutingConfig) return undefined;
  try {
    const raw = deps.getManagedRoutingConfig(botId, threadId);
    if (!raw) return undefined;
    const parsed = ManagedRoutingStateViewSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function resolveEffectiveBotState(
  deps: SessionLifecycleHostDeps,
  store: SessionLifecycleStore,
  botId: string,
  threadId?: string,
): {
  botEnabled: boolean;
  botOverride: boolean | null;
  botStrategy: RoutingStrategy | null;
  managedRouting?: ManagedRoutingStateView;
} {
  const rawOverride = store.getBotOverride(botId);
  const botOverride = typeof rawOverride === "boolean" ? rawOverride : null;
  const botStrategy = store.getBotStrategy(botId) ?? null;
  let managedRouting = readHostManagedRoutingConfig(deps, botId, threadId);
  const globalEnabled = store.getToggles().enabled;
  if (!globalEnabled && managedRouting?.managed) {
    managedRouting = { ...managedRouting, managed: false, source: "off" };
  }
  if (managedRouting?.managed && botStrategy !== null) {
    const strategyDiffersFromGroup =
      managedRouting.groupManaged === true &&
      managedRouting.groupStrategy !== undefined &&
      managedRouting.groupStrategy !== botStrategy;
    managedRouting = {
      ...managedRouting,
      strategy: botStrategy,
      ...(strategyDiffersFromGroup ? { source: "bot" as const, overridden: true } : {}),
    };
  }
  let botEnabled = false;
  if (globalEnabled) {
    botEnabled = managedRouting ? managedRouting.managed : store.isBotEnabled(botId);
  }
  return {
    botEnabled,
    botOverride,
    botStrategy,
    ...(managedRouting ? { managedRouting } : {}),
  };
}

function resolveEffectiveLifecycleEnabled(
  deps: SessionLifecycleHostDeps,
  store: SessionLifecycleStore,
  botId: string,
  threadId?: string,
): boolean {
  const toggles = store.getToggles();
  if (!toggles.enabled) return false;
  const managedRouting = readHostManagedRoutingConfig(deps, botId, threadId);
  if (!managedRouting) return store.isBotEnabled(botId);
  if (toggles.autoRoute) return managedRouting.managed;
  if (managedRouting.groupManaged !== undefined) {
    return resolveManagedRoutingPolicy({
      globalEnabled: true,
      groupConfig: {
        managed: managedRouting.groupManaged,
        ...(managedRouting.groupStrategy ? { strategy: managedRouting.groupStrategy } : {}),
      },
      botOverride: store.getBotOverride(botId),
    }).managed;
  }
  return store.isBotEnabled(botId);
}

function handleStateRoute(
  deps: SessionLifecycleHostDeps,
  store: SessionLifecycleStore,
  ctx: RouteQueryCtx,
): boolean {
  if (ctx.auth === null || ctx.auth === undefined) {
    return ctx.json(ctx.res, 403, { error: "Forbidden." });
  }
  const threadId = ctx.url.searchParams.get("threadId")?.trim() || undefined;
  const queryBotId = ctx.url.searchParams.get("botId")?.trim() || undefined;
  const threadBotId = threadId ? deps.botIdForMainThread(threadId) : undefined;
  if (queryBotId && threadBotId && queryBotId !== threadBotId) {
    return ctx.json(ctx.res, 400, { error: "Mismatched botId." });
  }
  if (threadId) {
    if (threadBotId) {
      if (!deps.mayChat(ctx.auth, threadBotId)) {
        return ctx.json(ctx.res, 403, { error: "Forbidden." });
      }
    } else if (!deps.isOwnerOrAdmin(ctx.auth) || (queryBotId && !deps.mayChat(ctx.auth, queryBotId))) {
      return ctx.json(ctx.res, 403, { error: "Forbidden." });
    }
  } else if (queryBotId) {
    if (!deps.mayChat(ctx.auth, queryBotId)) {
      return ctx.json(ctx.res, 403, { error: "Forbidden." });
    }
  } else if (!deps.isOwnerOrAdmin(ctx.auth)) {
    return ctx.json(ctx.res, 403, { error: "Forbidden." });
  }
  const botId = threadBotId ?? queryBotId;
  const snapshot: ThreadLifecycleSnapshot | undefined = threadId ? store.getThread(threadId) : undefined;
  const effective = botId ? resolveEffectiveBotState(deps, store, botId, threadId) : null;
  return ctx.json(ctx.res, 200, {
    toggles: store.getToggles(),
    metrics: store.getMetrics(),
    ...(botId && effective
      ? {
          botId,
          botEnabled: effective.botEnabled,
          botOverride: effective.botOverride,
          botStrategy: effective.botStrategy,
          ...(effective.managedRouting ? { managedRouting: effective.managedRouting } : {}),
        }
      : {}),
    ...(snapshot ? { snapshot } : {}),
  });
}

function isAuthorizedForLocalUsage(
  deps: SessionLifecycleHostDeps,
  auth: unknown,
  queryBotId?: string,
): boolean {
  if (auth === null || auth === undefined) return false;
  if (deps.canReadLocalUsage && !deps.canReadLocalUsage(auth)) return false;
  if (queryBotId && !deps.mayChat(auth, queryBotId)) return false;
  return true;
}

async function loadSanitizedLocalUsageSnapshots(
  deps: SessionLifecycleHostDeps,
  requestedInstanceId?: string,
): Promise<InstanceLocalUsageSnapshot[]> {
  if (!deps.getLocalUsageSnapshots) return [];
  let rawSnapshots: readonly InstanceLocalUsageSnapshot[] = [];
  try {
    rawSnapshots = (await deps.getLocalUsageSnapshots(requestedInstanceId)) ?? [];
  } catch {
    return [];
  }
  const instances: InstanceLocalUsageSnapshot[] = [];
  for (const item of rawSnapshots) {
    const parsed = InstanceLocalUsageSnapshotSchema.safeParse(item);
    if (!parsed.success) continue;
    const safeInstanceId = sanitizeTraceId(parsed.data.instanceId, {
      maxLength: 128,
      forbiddenPrefixes: deps.forbiddenEvalIdPrefixes,
    });
    if (!safeInstanceId) continue;
    if (requestedInstanceId && safeInstanceId !== requestedInstanceId) continue;
    instances.push({ ...parsed.data, instanceId: safeInstanceId });
  }
  return instances;
}

async function handleLocalUsageRoute(
  deps: SessionLifecycleHostDeps,
  ctx: RouteAuthResponseCtx & { url: URL },
): Promise<boolean> {
  const queryBotId = ctx.url.searchParams.get("botId")?.trim() || undefined;
  if (!isAuthorizedForLocalUsage(deps, ctx.auth, queryBotId)) {
    return ctx.json(ctx.res, 403, { error: "Forbidden." });
  }
  const requestedInstanceId = ctx.url.searchParams.get("instanceId")?.trim() || undefined;
  const instances = await loadSanitizedLocalUsageSnapshots(deps, requestedInstanceId);
  return ctx.json(ctx.res, 200, {
    collectedAt: Date.now(),
    instances,
  });
}

function resolveToggleTarget(
  deps: SessionLifecycleHostDeps,
  body: ToggleBody,
  url: URL,
): { botId?: string; threadId?: string; ownerResolved?: boolean; error?: string } {
  const queryBotId = url.searchParams.get("botId")?.trim() || undefined;
  if (queryBotId && body.botId && queryBotId !== body.botId) {
    return { error: "Mismatched botId." };
  }
  const queryThreadId = url.searchParams.get("threadId")?.trim() || undefined;
  if (queryThreadId && body.threadId && queryThreadId !== body.threadId) {
    return { error: "Mismatched threadId." };
  }
  const threadId = body.threadId ?? queryThreadId;
  const botId = body.botId ?? queryBotId;
  if (threadId) {
    const ownerBotId = deps.botIdForMainThread(threadId);
    if (botId && ownerBotId && botId !== ownerBotId) {
      return { error: "Mismatched botId." };
    }
    if (!botId && !ownerBotId) {
      return { error: "Unknown threadId for bot toggle." };
    }
    return { botId: botId ?? ownerBotId, threadId, ownerResolved: Boolean(ownerBotId) };
  }
  return { botId, threadId };
}

function applyBotToggleMutation(
  store: SessionLifecycleStore,
  botId: string,
  body: { enabled?: boolean; strategy?: RoutingStrategy | null; clearOverride?: boolean },
): string | null {
  if (body.clearOverride === true) {
    store.clearBotOverride(botId);
    return null;
  }
  const hasEnabled = typeof body.enabled === "boolean";
  const hasStrategy = body.strategy !== undefined;
  if (!hasEnabled && !hasStrategy) {
    return "Missing boolean enabled flag or strategy for bot toggle.";
  }
  if (hasEnabled) {
    store.setBotEnabled(botId, body.enabled as boolean);
  }
  if (body.strategy === null) {
    store.clearBotStrategy(botId);
  } else if (body.strategy !== undefined) {
    store.setBotStrategy(botId, body.strategy);
  }
  return null;
}

function handleBotToggle(
  deps: SessionLifecycleHostDeps,
  store: SessionLifecycleStore,
  engine: SessionLifecycleEngine,
  target: { botId: string; threadId?: string; ownerResolved?: boolean },
  body: { enabled?: boolean; strategy?: RoutingStrategy | null; clearOverride?: boolean },
  ctx: RouteAuthResponseCtx,
): boolean {
  if (target.threadId && !target.ownerResolved && !deps.isOwnerOrAdmin(ctx.auth)) {
    return ctx.json(ctx.res, 403, { error: "Forbidden." });
  }
  if (!deps.mayChat(ctx.auth, target.botId)) return ctx.json(ctx.res, 403, { error: "Forbidden." });
  const mutationError = applyBotToggleMutation(store, target.botId, body);
  if (mutationError) {
    return ctx.json(ctx.res, 400, { error: mutationError });
  }
  const effective = resolveEffectiveBotState(deps, store, target.botId, target.threadId);
  if (!effective.botEnabled && target.threadId && store.getThread(target.threadId).phase === "clarifying") {
    engine.skipClarify(target.threadId);
  }
  if (target.threadId) {
    deps.broadcastLifecycle({
      type: "lifecycle.bot_toggle",
      threadId: target.threadId,
      botId: target.botId,
      botEnabled: effective.botEnabled,
      botOverride: effective.botOverride,
      botStrategy: effective.botStrategy,
      ...(effective.managedRouting ? { managedRouting: effective.managedRouting } : {}),
    });
  }
  return ctx.json(ctx.res, 200, {
    toggles: store.getToggles(),
    botId: target.botId,
    botEnabled: effective.botEnabled,
    botOverride: effective.botOverride,
    botStrategy: effective.botStrategy,
    ...(effective.managedRouting ? { managedRouting: effective.managedRouting } : {}),
  });
}

async function handleToggleRoute(
  deps: SessionLifecycleHostDeps,
  store: SessionLifecycleStore,
  engine: SessionLifecycleEngine,
  ctx: RouteRequestWithUrlCtx,
): Promise<boolean> {
  if (ctx.auth === null || ctx.auth === undefined) return ctx.json(ctx.res, 403, { error: "Forbidden." });
  const body = ToggleBodySchema.safeParse(await deps.readBody(ctx.req, 4_096).catch(() => null));
  if (!body.success) return ctx.json(ctx.res, 400, { error: "Invalid toggle payload." });

  const target = resolveToggleTarget(deps, body.data, ctx.url);
  if (target.error) return ctx.json(ctx.res, 400, { error: target.error });
  if (target.botId) {
    return handleBotToggle(
      deps,
      store,
      engine,
      { botId: target.botId, threadId: target.threadId, ownerResolved: target.ownerResolved },
      { enabled: body.data.enabled, strategy: body.data.strategy, clearOverride: body.data.clearOverride },
      ctx,
    );
  }
  if (body.data.clearOverride !== undefined) {
    return ctx.json(ctx.res, 400, { error: "clearOverride requires botId or threadId." });
  }
  if (body.data.strategy !== undefined) {
    return ctx.json(ctx.res, 400, { error: "strategy requires botId or threadId." });
  }
  if (!deps.isOwnerOrAdmin(ctx.auth)) return ctx.json(ctx.res, 403, { error: "Forbidden." });
  const { botId: _botId, threadId: _threadId, clearOverride: _clearOverride, strategy: _strategy, ...globalPatch } = body.data;
  const toggles: SessionLifecycleToggles = store.updateToggles(globalPatch);
  return ctx.json(ctx.res, 200, { toggles });
}

async function parseAuthorizedThreadAction(
  deps: SessionLifecycleHostDeps,
  ctx: RouteRequestWithUrlCtx,
): Promise<ThreadActionBody | null> {
  const body = ThreadActionBodySchema.safeParse(await deps.readBody(ctx.req, 4_096).catch(() => null));
  if (!body.success) {
    ctx.json(ctx.res, 400, { error: "Invalid thread payload." });
    return null;
  }
  if (!verifyThreadOwnershipAndAuth(deps, ctx, { botId: body.data.botId, threadId: body.data.threadId, url: ctx.url })) {
    return null;
  }
  return body.data;
}

async function handleThreadActionRoute(
  deps: SessionLifecycleHostDeps,
  engine: SessionLifecycleEngine,
  path: string,
  ctx: RouteRequestWithUrlCtx,
): Promise<boolean> {
  const payload = await parseAuthorizedThreadAction(deps, ctx);
  if (!payload) return true;
  switch (path) {
    case "/api/ext/session-lifecycle/skip-clarify":
      return ctx.json(ctx.res, 200, { snapshot: engine.skipClarify(payload.threadId) });
    case "/api/ext/session-lifecycle/stop-isolated":
      return ctx.json(ctx.res, 200, { snapshot: await engine.stopIsolated(payload.botId, payload.threadId) });
    case "/api/ext/session-lifecycle/abandon-isolated":
      return ctx.json(ctx.res, 200, { snapshot: engine.abandonIsolated(payload.botId, payload.threadId) });
    case "/api/ext/session-lifecycle/accept-isolated":
      return ctx.json(ctx.res, 200, { snapshot: engine.acceptIsolated(payload.botId, payload.threadId) });
    case "/api/ext/session-lifecycle/verify-isolated":
      return ctx.json(ctx.res, 200, { snapshot: await engine.reverifyIsolated(payload.botId, payload.threadId) });
    case "/api/ext/session-lifecycle/undo-fresh": {
      const result = await engine.undoAutoFresh(payload.botId, payload.threadId);
      return ctx.json(ctx.res, result.ok ? 200 : 409, result);
    }
    default:
      return false;
  }
}

function resolveEvalExecutionAttribution(
  deps: SessionLifecycleHostDeps,
  data: EvalCollectBody,
): { execution?: ExecutionTraceSummary; decisionId?: string } {
  const hostRawExecution = data.messageId
    ? deps.getMessageExecution?.(data.botId, data.threadId, data.messageId)
    : undefined;
  if (hostRawExecution !== undefined) {
    const normalized = buildExecutionTraceSummary({
      ...hostRawExecution,
      forbiddenIdPrefixes: deps.forbiddenEvalIdPrefixes,
    });
    const parsed = ExecutionTraceSummarySchema.safeParse(normalized);
    const execution = parsed.success ? parsed.data : undefined;
    return {
      execution,
      decisionId: execution?.decisionId,
    };
  }
  const sanitizedClientExec = data.execution
    ? ExecutionTraceSummarySchema.safeParse(
        buildExecutionTraceSummary({
          ...data.execution,
          forbiddenIdPrefixes: deps.forbiddenEvalIdPrefixes,
        }),
      )
    : undefined;
  const execution = sanitizedClientExec?.success ? sanitizedClientExec.data : undefined;
  const safeInputDecisionId = sanitizeTraceId(data.decisionId, {
    maxLength: 128,
    forbiddenPrefixes: deps.forbiddenEvalIdPrefixes,
  });
  return {
    execution,
    decisionId: execution?.decisionId ?? safeInputDecisionId,
  };
}

async function handleFeatureEvalFeedbackRoute(
  deps: SessionLifecycleHostDeps,
  store: SessionLifecycleStore,
  evalClient: FeatureEvalClient,
  ctx: RouteRequestWithUrlCtx,
): Promise<boolean> {
  const body = EvalCollectBodySchema.safeParse(await deps.readBody(ctx.req, 64 * 1024).catch(() => null));
  if (!body.success) return ctx.json(ctx.res, 400, { error: "Invalid evaluation payload." });
  if (!verifyThreadOwnershipAndAuth(deps, ctx, { botId: body.data.botId, threadId: body.data.threadId, url: ctx.url })) {
    return true;
  }

  const meta = deps.getThreadMeta(body.data.botId, body.data.threadId);
  const { execution: resolvedExecution, decisionId: resolvedDecisionId } = resolveEvalExecutionAttribution(
    deps,
    body.data,
  );

  const capturedContext = collectSessionLifecycleContext({
    appVersion: deps.appVersion(),
    releaseVersion: body.data.releaseVersion,
    driverKind: meta.driverKind,
    model: meta.model,
    place: meta.place,
    targetKind: body.data.targetKind as FeatureEvalTargetKind,
    contextMode: body.data.contextMode as FeatureEvalContextMode,
    snapshot: store.getThread(body.data.threadId),
    contextTokens: meta.contextTokens,
    windowTokens: meta.windowTokens,
    cacheStats: meta.cacheStats,
    recentExchanges: deps.getRecentExchanges(body.data.threadId),
    messageId: body.data.messageId,
    decisionId: resolvedDecisionId,
    execution: resolvedExecution,
    forbiddenIdPrefixes: deps.forbiddenEvalIdPrefixes,
  });
  if (body.data.previewOnly) {
    return ctx.json(ctx.res, 200, { preview: capturedContext });
  }
  const submitted = await evalClient.submitFeedback({
    featureKey: body.data.featureKey,
    releaseVersion: body.data.releaseVersion,
    targetKind: body.data.targetKind,
    rating: body.data.rating,
    quickTags: body.data.quickTags,
    userComment: body.data.userComment,
    contextMode: body.data.contextMode,
    capturedContext,
  });
  if (!submitted.ok) return ctx.json(ctx.res, submitted.status, { error: submitted.error });
  return ctx.json(ctx.res, 201, submitted);
}

export function createSessionLifecycle(deps: SessionLifecycleHostDeps) {
  const store = new SessionLifecycleStore(deps.dataDir);
  const judge = new SessionLifecycleJudgeClient({
    gatewayBaseUrl: deps.gatewayBaseUrl,
    gatewayToken: deps.userToken,
    defaultPolicy: deps.defaultPolicy,
    legacySystemOne: deps.legacySystemOne,
    localDecide: deps.localDecide,
    ownEngineJudge: deps.ownEngineJudge,
    fetchImpl: deps.fetchImpl,
    onDecisionLog: deps.onDecisionLog,
    onInspector: (threadId, decision) => {
      deps.broadcastLifecycle({ type: "lifecycle.decision", threadId, decision });
    },
  });
  const engine = new SessionLifecycleEngine({
    store,
    judge,
    isBotEnabled: (botId, threadId) => resolveEffectiveLifecycleEnabled(deps, store, botId, threadId),
    getRecentExchanges: deps.getRecentExchanges,
    getContextUsagePct: (botId, threadId) => {
      const m = deps.getThreadMeta(botId, threadId);
      return { pct: m.contextPct, tokens: m.contextTokens, instanceId: m.instanceId };
    },
    getThreadRuntime: deps.getThreadRuntime,
    hasWorkspaceDiff: deps.hasWorkspaceDiff,
    getWorkspaceDir: deps.getWorkspaceDir,
    isWorkerAlive: deps.isWorkerAlive,
    hasWorkerTask: deps.hasWorkerTask,
    runIndependentAudit: deps.runIndependentAudit,
    filterCascadeCandidates: deps.filterCascadeCandidates,
    forbiddenEvalIdPrefixes: deps.forbiddenEvalIdPrefixes,
    startFresh: deps.startFresh,
    spawnEphemeralWorker: deps.spawnEphemeralWorker,
    sendToWorker: deps.sendToWorker,
    deleteWorkerTask: deps.deleteWorkerTask,
    appendMainNotice: deps.appendMainNotice,
    scheduleWarmCompact: deps.scheduleWarmCompact,
    interruptWorker: deps.interruptWorker,
    replayWithPriorContext: deps.replayWithPriorContext,
    broadcastState: (threadId, snapshot) => {
      deps.broadcastLifecycle({ type: "lifecycle.state", threadId, snapshot });
    },
  });
  const evalClient = new FeatureEvalClient({
    controlPlaneUrl: deps.controlPlaneUrl,
    userToken: deps.userToken,
    fetchImpl: deps.fetchImpl,
  });

  let sweepTimer: ReturnType<typeof setInterval> | null = null;

  return {
    store,
    judge,
    engine,
    evalClient,

    start(): void {
      engine.reconcileAllDeadWorkers(deps.botIdForMainThread);
      void judge.refreshCapabilities().catch(() => {});
      void evalClient.getAssignments().catch(() => {});
      sweepTimer = setInterval(() => {
        engine.reconcileAllDeadWorkers(deps.botIdForMainThread);
        engine.sweepStaleWorkers(deps.botIdForMainThread);
      }, 30 * 60_000);
      sweepTimer.unref?.();
    },

    close(): void {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      store.flushSync();
    },

    async beforeUserTurn(input: {
      botId: string;
      threadId: string;
      text: string;
      isAutomatedOrInternal?: boolean;
      requiresMainThreadContext?: boolean;
    }): Promise<BeforeTurnOutcome> {
      return engine.beforeUserTurn(input);
    },

    async afterTurn(input: {
      botId: string;
      threadId: string;
      ok: boolean;
      stopped: boolean;
      replyText: string;
      errorText?: string;
      isAutomatedOrInternal?: boolean;
      awaitingExternalWork?: boolean;
      awaitingExternalReason?: string;
      execution?: ExecutionTraceSummary;
    }): Promise<void> {
      return engine.afterTurn(input);
    },

    onChildProgress(input: { workerThreadId: string; checklist?: string | null; stepLine?: string }): void {
      engine.onChildProgress(input);
    },

    isEphemeralWorker(workerThreadId: string): boolean {
      return Boolean(store.findMainByWorker(workerThreadId));
    },

    getMainThreadForWorker(workerThreadId: string): string | null {
      return store.findMainByWorker(workerThreadId)?.threadId ?? null;
    },

    getActiveWorker(mainThreadId: string): ActiveIsolatedWorkerInfo | null {
      return engine.getActiveWorker(mainThreadId);
    },

    async onParentInterrupted(botId: string, mainThreadId: string): Promise<ParentInterruptResult> {
      return engine.onParentInterrupted(botId, mainThreadId);
    },

    onManualFreshStart(threadId: string) {
      return engine.onManualFreshStart(threadId, deps.botIdForMainThread(threadId));
    },

    handleRoute: async ({ req, res, path, url, method, auth, json }: ExtensionRouteArgs): Promise<boolean> => {
      if (!path.startsWith("/api/ext/session-lifecycle/") && !path.startsWith("/api/ext/feature-eval/")) {
        return false;
      }
      if (method === "GET") {
        if (path === "/api/ext/session-lifecycle/state") {
          return handleStateRoute(deps, store, { res, url, auth, json });
        }
        if (path === SESSION_LIFECYCLE_LOCAL_USAGE_PATH) {
          return handleLocalUsageRoute(deps, { res, url, auth, json });
        }
        if (path === FEATURE_EVAL_ASSIGNMENTS_PATH) {
          if (auth === null || auth === undefined) {
            return json(res, 403, { error: "Forbidden." });
          }
          const force = url.searchParams.get("refresh") === "1" && deps.isOwnerOrAdmin(auth);
          return json(res, 200, { assignments: await evalClient.getAssignments(force) });
        }
        return false;
      }
      if (method !== "POST") return false;
      if (path === "/api/ext/session-lifecycle/toggle") {
        return handleToggleRoute(deps, store, engine, { req, res, url, auth, json });
      }
      if (THREAD_ACTION_PATHS.has(path)) {
        return handleThreadActionRoute(deps, engine, path, { req, res, url, auth, json });
      }
      if (path === SESSION_LIFECYCLE_RETRY_WITH_MODEL_PATH) {
        return handleRetryWithModelRoute(deps, { req, res, url, auth, json });
      }
      if (path === "/api/ext/feature-eval/feedback") {
        return handleFeatureEvalFeedbackRoute(deps, store, evalClient, { req, res, url, auth, json });
      }
      return false;
    },
  };
}
