import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { createSessionLifecycle, SessionLifecycleHostDeps } from "../../packages/core/index.ts";
import type { InstanceLocalUsageSnapshot } from "../../packages/shared/index.ts";

/** Tracks temporary directories created inside a test file and removes them during teardown. */
export function createTempDirTracker(prefix: string): {
  makeTempDir: () => string;
  cleanup: () => void;
} {
  const createdDirs: string[] = [];
  return {
    makeTempDir: () => {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      createdDirs.push(dir);
      return dir;
    },
    cleanup: () => {
      while (createdDirs.length > 0) {
        rmSync(createdDirs.pop()!, { recursive: true, force: true });
      }
    },
  };
}

const DEFAULT_TEST_AUTH = { allow: true } as const;

/** Invokes `lifecycle.handleRoute` with lightweight mock request/response objects. */
export async function invokeLifecycleRoute(
  lifecycle: ReturnType<typeof createSessionLifecycle>,
  method: string,
  pathWithQuery: string,
  auth: unknown = DEFAULT_TEST_AUTH,
): Promise<{ handled: boolean; status: number; body: Record<string, unknown> }> {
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

/** Builds minimal baseline `SessionLifecycleHostDeps` for unit/integration route tests. */
export function createBaseLifecycleDeps(
  dataDir: string,
  overrides: Partial<SessionLifecycleHostDeps> = {},
): SessionLifecycleHostDeps {
  return {
    dataDir,
    appVersion: () => "0.4.0",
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
    readBody: async () => ({}),
    mayChat: () => true,
    isOwnerOrAdmin: () => true,
    ...overrides,
  };
}

/** Creates an empty local-usage snapshot fixture with inactive cooldown. */
export function makeEmptyLocalUsageSnapshot(
  instanceId: string,
  collectedAt: number,
  turnCount = 0,
): InstanceLocalUsageSnapshot {
  const emptyBucket = {
    turnCount,
    inputTokens: null,
    outputTokens: null,
    cachedInputTokens: null,
    rateLimitHits: 0,
    lastCallAt: turnCount > 0 ? collectedAt : null,
  };
  return {
    instanceId,
    collectedAt,
    windows: {
      fiveHour: { ...emptyBucket },
      twentyFourHour: { ...emptyBucket },
    },
    cooldown: {
      active: false,
      status: "ok",
      limitedAt: null,
      retryAfterAt: null,
      remainingMs: null,
      confidence: "unknown",
      consecutiveHits: 0,
    },
  };
}
