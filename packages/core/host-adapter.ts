import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  HarnessHostAdapter,
  HarnessPolicyBundle,
  TurnExecutionPolicy,
} from "../shared/contracts.ts";
import type { LegacySystemOneConfig } from "./judge-client.ts";
import { createSessionLifecycle } from "./session-lifecycle.ts";

export interface HostMessageLike {
  id: string;
  at: number;
  role: string;
  kind: string;
  text?: string;
}

/** Minimal host factory driven directly by HarnessHostAdapter (PaceHelmHostAdapter). */
export function createPaceHelmHost<TPass extends symbol>(input: {
  dataDir: string;
  adapter: HarnessHostAdapter;
  defaultPolicy?: HarnessPolicyBundle;
  legacySystemOne?: LegacySystemOneConfig;
  ownEngineJudge?: (botId: string, threadId: string) => {
    lightweight: boolean;
    generateText(prompt: string, options?: { signal?: AbortSignal; timeoutMs?: number; maxOutputTokens?: number }): Promise<string>;
  } | null;
  botIdForMainThread: (threadId: string) => string | undefined;
  runTurn: (botId: string, threadId: string, text: string, policy?: TurnExecutionPolicy) => Promise<HostMessageLike>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;
  json: (res: ServerResponse, status: number, body: unknown) => void;
  pass: TPass;
  mayChat: (auth: unknown, botId: string) => boolean;
  isOwnerOrAdmin: (auth: unknown) => boolean;
}) {
  const { adapter } = input;
  const lifecycle = createSessionLifecycle({
    dataDir: input.dataDir,
    appVersion: () => adapter.getAuthContext().appVersion,
    controlPlaneUrl: () => adapter.getAuthContext().controlPlaneUrl,
    gatewayBaseUrl: () => adapter.getAuthContext().gatewayBaseUrl,
    userToken: () => adapter.getAuthContext().userToken,
    defaultPolicy: input.defaultPolicy,
    legacySystemOne: input.legacySystemOne,
    ownEngineJudge: input.ownEngineJudge,
    getRecentExchanges: adapter.getRecentExchanges,
    getMessageExecution: adapter.getMessageExecution,
    retryReadOnlyReply: adapter.retryReadOnlyReply,
    getManagedRoutingConfig: adapter.getManagedRoutingConfig,
    getLocalUsageSnapshots: adapter.getLocalUsageSnapshots,
    canReadLocalUsage: adapter.canReadLocalUsage,
    forbiddenEvalIdPrefixes: adapter.forbiddenEvalIdPrefixes,
    getThreadMeta: (botId, threadId) => adapter.getThreadContext(botId, threadId),
    getThreadRuntime: (botId, threadId) => adapter.getThreadContext(botId, threadId),
    hasWorkspaceDiff: adapter.hasWorkspaceDiff,
    getWorkspaceDir: adapter.getWorkspaceDir,
    isWorkerAlive: adapter.isWorkerAlive,
    hasWorkerTask: adapter.hasWorkerTask,
    runIndependentAudit: adapter.runIndependentAudit,
    filterCascadeCandidates: adapter.filterCascadeCandidates,
    startFresh: adapter.startFresh,
    spawnEphemeralWorker: (w) =>
      adapter.spawnIsolatedWorker({
        ...w,
        policy: w.policy ?? { planReadOnly: false },
      }),
    sendToWorker: adapter.sendToWorker,
    deleteWorkerTask: adapter.deleteWorkerTask,
    appendMainNotice: adapter.appendMainNotice,
    scheduleWarmCompact: adapter.scheduleWarmCompact,
    interruptWorker: adapter.interruptWorker,
    replayWithPriorContext: async ({ botId, threadId, text }) => {
      await input.runTurn(botId, threadId, text);
    },
    broadcastLifecycle: adapter.broadcastLifecycle,
    botIdForMainThread: input.botIdForMainThread,
    readBody: input.readBody,
    mayChat: input.mayChat,
    isOwnerOrAdmin: input.isOwnerOrAdmin,
  });

  const routeHandler = async (ctx: {
    req: IncomingMessage;
    res: ServerResponse;
    path: string;
    url: URL;
    method: string;
    auth: unknown;
  }): Promise<TPass | undefined> => {
    const handled = await lifecycle.handleRoute({
      req: ctx.req,
      res: ctx.res,
      path: ctx.path,
      url: ctx.url,
      method: ctx.method,
      auth: ctx.auth,
      json: (r, s, b) => {
        input.json(r, s, b);
        return true;
      },
      pass: input.pass,
    });
    return handled ? undefined : input.pass;
  };

  return { lifecycle, routeHandler };
}

export const createHarnessHost = createPaceHelmHost;
