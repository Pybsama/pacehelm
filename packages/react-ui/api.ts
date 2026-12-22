import type {
  FeatureEvalAssignment,
  FeatureEvalContextMode,
  FeatureEvalRating,
  FeatureEvalTargetKind,
  RoutingStrategy,
  SessionLifecycleMetrics,
  SessionLifecycleToggles,
  ThreadLifecycleSnapshot,
} from "../shared/contracts";
import type { ExecutionTraceSummary } from "../shared/execution-trace";
import type { LocalUsageResponse } from "../shared/local-usage";
import type { ManagedRoutingStateView } from "../shared/managed-routing";
import { harnessApi } from "./transport";

export interface LifecycleStateResponse {
  toggles: SessionLifecycleToggles;
  metrics: SessionLifecycleMetrics;
  botId?: string;
  botEnabled?: boolean;
  botOverride?: boolean | null;
  botStrategy?: RoutingStrategy | null;
  managedRouting?: ManagedRoutingStateView;
  snapshot?: ThreadLifecycleSnapshot;
}

export interface BotLifecycleToggleResponse {
  toggles: SessionLifecycleToggles;
  botId: string;
  botEnabled: boolean;
  botOverride?: boolean | null;
  botStrategy?: RoutingStrategy | null;
  managedRouting?: ManagedRoutingStateView;
}

export async function fetchLifecycleState(
  threadId?: string,
  options?: { background?: boolean; botId?: string },
): Promise<LifecycleStateResponse> {
  const params = new URLSearchParams();
  if (threadId) params.set("threadId", threadId);
  if (options?.botId) params.set("botId", options.botId);
  const qs = params.size > 0 ? `?${params.toString()}` : "";
  return harnessApi<LifecycleStateResponse>(`/api/ext/session-lifecycle/state${qs}`, {
    background: options?.background,
  });
}

export async function updateLifecycleToggles(
  patch: Partial<SessionLifecycleToggles>,
): Promise<{ toggles: SessionLifecycleToggles }> {
  return harnessApi<{ toggles: SessionLifecycleToggles }>("/api/ext/session-lifecycle/toggle", {
    method: "POST",
    body: JSON.stringify(patch),
  });
}

export async function setBotLifecycleEnabled(
  botId: string,
  enabled: boolean,
  threadId?: string,
  strategy?: RoutingStrategy | null,
): Promise<BotLifecycleToggleResponse> {
  const params = new URLSearchParams({ botId });
  if (threadId) params.set("threadId", threadId);
  return harnessApi<BotLifecycleToggleResponse>(
    `/api/ext/session-lifecycle/toggle?${params.toString()}`,
    {
      method: "POST",
      body: JSON.stringify({
        botId,
        enabled,
        ...(strategy !== undefined ? { strategy } : {}),
        ...(threadId ? { threadId } : {}),
      }),
    },
  );
}

export async function setBotLifecycleStrategy(
  botId: string,
  strategy: RoutingStrategy | null,
  threadId?: string,
): Promise<BotLifecycleToggleResponse> {
  const params = new URLSearchParams({ botId });
  if (threadId) params.set("threadId", threadId);
  return harnessApi<BotLifecycleToggleResponse>(
    `/api/ext/session-lifecycle/toggle?${params.toString()}`,
    {
      method: "POST",
      body: JSON.stringify({
        botId,
        strategy,
        ...(threadId ? { threadId } : {}),
      }),
    },
  );
}

export async function clearBotLifecycleOverride(
  botId: string,
  threadId?: string,
): Promise<BotLifecycleToggleResponse> {
  const params = new URLSearchParams({ botId });
  if (threadId) params.set("threadId", threadId);
  return harnessApi<BotLifecycleToggleResponse>(
    `/api/ext/session-lifecycle/toggle?${params.toString()}`,
    {
      method: "POST",
      body: JSON.stringify({
        botId,
        clearOverride: true,
        ...(threadId ? { threadId } : {}),
      }),
    },
  );
}

export async function fetchLocalUsageSummary(options?: {
  instanceId?: string;
  background?: boolean;
}): Promise<LocalUsageResponse> {
  const params = new URLSearchParams();
  if (options?.instanceId) params.set("instanceId", options.instanceId);
  const qs = params.size > 0 ? `?${params.toString()}` : "";
  return harnessApi<LocalUsageResponse>(`/api/ext/session-lifecycle/local-usage${qs}`, {
    background: options?.background,
  });
}

export async function skipClarifyPhase(
  botId: string,
  threadId: string,
): Promise<{ snapshot: ThreadLifecycleSnapshot }> {
  return harnessApi<{ snapshot: ThreadLifecycleSnapshot }>(
    `/api/ext/session-lifecycle/skip-clarify?threadId=${encodeURIComponent(threadId)}`,
    {
      method: "POST",
      body: JSON.stringify({ botId, threadId }),
    },
  );
}

export async function stopIsolatedTask(
  botId: string,
  threadId: string,
): Promise<{ snapshot: ThreadLifecycleSnapshot }> {
  return harnessApi<{ snapshot: ThreadLifecycleSnapshot }>(
    `/api/ext/session-lifecycle/stop-isolated?threadId=${encodeURIComponent(threadId)}`,
    {
      method: "POST",
      body: JSON.stringify({ botId, threadId }),
    },
  );
}

export async function abandonIsolatedTask(
  botId: string,
  threadId: string,
): Promise<{ snapshot: ThreadLifecycleSnapshot }> {
  return harnessApi<{ snapshot: ThreadLifecycleSnapshot }>(
    `/api/ext/session-lifecycle/abandon-isolated?threadId=${encodeURIComponent(threadId)}`,
    {
      method: "POST",
      body: JSON.stringify({ botId, threadId }),
    },
  );
}

export async function acceptIsolatedTask(
  botId: string,
  threadId: string,
): Promise<{ snapshot: ThreadLifecycleSnapshot }> {
  return harnessApi<{ snapshot: ThreadLifecycleSnapshot }>(
    `/api/ext/session-lifecycle/accept-isolated?threadId=${encodeURIComponent(threadId)}`,
    {
      method: "POST",
      body: JSON.stringify({ botId, threadId }),
    },
  );
}

export async function reverifyIsolatedTask(
  botId: string,
  threadId: string,
): Promise<{ snapshot: ThreadLifecycleSnapshot }> {
  return harnessApi<{ snapshot: ThreadLifecycleSnapshot }>(
    `/api/ext/session-lifecycle/verify-isolated?threadId=${encodeURIComponent(threadId)}`,
    {
      method: "POST",
      body: JSON.stringify({ botId, threadId }),
    },
  );
}

export async function undoAutoFresh(
  botId: string,
  threadId: string,
): Promise<{ ok: boolean; snapshot: ThreadLifecycleSnapshot }> {
  return harnessApi<{ ok: boolean; snapshot: ThreadLifecycleSnapshot }>(
    `/api/ext/session-lifecycle/undo-fresh?threadId=${encodeURIComponent(threadId)}`,
    {
      method: "POST",
      body: JSON.stringify({ botId, threadId }),
    },
  );
}

export interface RetryModelSelectionInput {
  instanceId: string;
  model: string;
  variant?: string;
  effort?: string;
}

export interface RetryWithModelInput {
  botId: string;
  threadId: string;
  messageId: string;
  modelSelection: RetryModelSelectionInput;
  routeKey?: string;
}

export interface RetryWithModelResponse {
  ok: boolean;
  parentId?: string | null;
  messageId?: string;
  retryMessageId?: string;
  branchCreated?: boolean;
  error?: string;
  code?: string;
  reasons?: string[];
  blockingTools?: string[];
}

export async function retryWithModel(input: RetryWithModelInput): Promise<RetryWithModelResponse> {
  return harnessApi<RetryWithModelResponse>(
    `/api/ext/session-lifecycle/retry-with-model?threadId=${encodeURIComponent(input.threadId)}`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export async function fetchFeatureEvalAssignments(refresh = false): Promise<FeatureEvalAssignment[]> {
  const data = await harnessApi<{ assignments?: FeatureEvalAssignment[] }>(
    `/api/ext/feature-eval/assignments${refresh ? "?refresh=1" : ""}`,
    { background: !refresh },
  );
  return Array.isArray(data.assignments) ? data.assignments : [];
}

export async function submitFeatureEvalFeedback(input: {
  featureKey: string;
  releaseVersion: string;
  targetKind: FeatureEvalTargetKind;
  botId: string;
  threadId: string;
  contextMode: FeatureEvalContextMode;
  rating: FeatureEvalRating;
  quickTags: string[];
  userComment: string;
  previewOnly?: boolean;
  messageId?: string;
  decisionId?: string;
  execution?: ExecutionTraceSummary;
}): Promise<{ ok?: boolean; id?: string; createdAt?: number; preview?: Record<string, unknown> }> {
  return harnessApi<{ ok?: boolean; id?: string; createdAt?: number; preview?: Record<string, unknown> }>(
    `/api/ext/feature-eval/feedback?threadId=${encodeURIComponent(input.threadId)}`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}
