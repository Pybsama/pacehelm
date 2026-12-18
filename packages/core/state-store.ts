import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_LIFECYCLE_TOGGLES,
  EMPTY_LIFECYCLE_METRICS,
  type AutoFreshBannerMeta,
  type IsolatedTaskCardState,
  type LifecyclePhase,
  type SessionLifecycleDecision,
  type SessionLifecycleMetrics,
  type SessionLifecycleToggles,
  type ThreadLifecycleSnapshot,
} from "../shared/contracts.ts";

interface PersistedLifecycleFile {
  toggles: SessionLifecycleToggles;
  botEnabled: Record<string, boolean>;
  metrics: SessionLifecycleMetrics;
  threads: Record<string, ThreadLifecycleSnapshot>;
}

const MAX_THREADS_STORED = 300;
const STALE_WORKER_MS = 24 * 60 * 60_000;

function defaultThread(threadId: string): ThreadLifecycleSnapshot {
  return {
    threadId,
    phase: "direct",
    clarifyingRounds: 0,
    turnsSinceFreshOrCompact: 0,
    isolatedTask: null,
    autoFresh: null,
  };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, filePath);
}

/** Persistent per-thread lifecycle state, toggles, and implicit health metrics. */
export class SessionLifecycleStore {
  private readonly filePath: string;
  private data: PersistedLifecycleFile;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, "session-lifecycle", "state.json");
    this.data = this.load();
  }

  private load(): PersistedLifecycleFile {
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedLifecycleFile>;
        const rawBotEnabled = parsed.botEnabled;
        const botEnabled: Record<string, boolean> = {};
        if (rawBotEnabled && typeof rawBotEnabled === "object") {
          for (const [key, val] of Object.entries(rawBotEnabled)) {
            if (typeof val === "boolean") botEnabled[key] = val;
          }
        }
        return {
          toggles: { ...DEFAULT_LIFECYCLE_TOGGLES, ...parsed.toggles },
          botEnabled,
          metrics: { ...EMPTY_LIFECYCLE_METRICS, ...parsed.metrics },
          threads: parsed.threads && typeof parsed.threads === "object" ? parsed.threads : {},
        };
      }
    } catch {}
    return {
      toggles: { ...DEFAULT_LIFECYCLE_TOGGLES },
      botEnabled: {},
      metrics: { ...EMPTY_LIFECYCLE_METRICS },
      threads: {},
    };
  }

  private persist(): void {
    const entries = Object.entries(this.data.threads);
    if (entries.length > MAX_THREADS_STORED) {
      const sorted = entries.sort((a, b) => (a[1].lastDecision?.at ?? 0) - (b[1].lastDecision?.at ?? 0));
      for (const [key] of sorted.slice(0, entries.length - MAX_THREADS_STORED)) {
        delete this.data.threads[key];
      }
    }
    try {
      atomicWriteJson(this.filePath, this.data);
    } catch {}
  }

  getToggles(): SessionLifecycleToggles {
    return { ...this.data.toggles };
  }

  isBotEnabled(botId?: string): boolean {
    if (!this.data.toggles.enabled) return false;
    if (botId && Object.hasOwn(this.data.botEnabled, botId) && typeof this.data.botEnabled[botId] === "boolean") {
      return this.data.botEnabled[botId];
    }
    return true;
  }

  setBotEnabled(botId: string, enabled: boolean): boolean {
    this.data.botEnabled[botId] = enabled;
    this.persist();
    return this.isBotEnabled(botId);
  }

  getBotOverride(botId?: string): boolean | undefined {
    if (!botId || !Object.hasOwn(this.data.botEnabled, botId)) return undefined;
    const val = this.data.botEnabled[botId];
    return typeof val === "boolean" ? val : undefined;
  }

  clearBotOverride(botId: string): boolean {
    if (Object.hasOwn(this.data.botEnabled, botId)) {
      delete this.data.botEnabled[botId];
      this.persist();
    }
    return this.isBotEnabled(botId);
  }

  getBotOverrides(): Record<string, boolean> {
    return { ...this.data.botEnabled };
  }

  updateToggles(patch: Partial<SessionLifecycleToggles>): SessionLifecycleToggles {
    this.data.toggles = { ...this.data.toggles, ...patch };
    this.persist();
    return this.getToggles();
  }

  getMetrics(): SessionLifecycleMetrics {
    return { ...this.data.metrics };
  }

  recordMetric(key: keyof SessionLifecycleMetrics, delta = 1): void {
    this.data.metrics[key] = (this.data.metrics[key] ?? 0) + delta;
    this.persist();
  }

  getThread(threadId: string): ThreadLifecycleSnapshot {
    return this.data.threads[threadId] ?? defaultThread(threadId);
  }

  findMainByWorker(workerThreadId: string): ThreadLifecycleSnapshot | undefined {
    if (!workerThreadId) return undefined;
    return Object.values(this.data.threads).find(
      (snap) =>
        snap.isolatedTask != null &&
        snap.isolatedTask.workerThreadId === workerThreadId &&
        snap.isolatedTask.status !== "abandoned" &&
        snap.isolatedTask.status !== "completed",
    );
  }

  patchThread(
    threadId: string,
    patch: Partial<Omit<ThreadLifecycleSnapshot, "threadId">>,
  ): ThreadLifecycleSnapshot {
    const next: ThreadLifecycleSnapshot = {
      ...this.getThread(threadId),
      ...patch,
      threadId,
    };
    this.data.threads[threadId] = next;
    this.persist();
    return next;
  }

  setPhase(threadId: string, phase: LifecyclePhase, decision?: SessionLifecycleDecision): ThreadLifecycleSnapshot {
    return this.patchThread(threadId, {
      phase,
      ...(phase !== "clarifying" ? { clarifyingRounds: 0 } : {}),
      ...(decision ? { lastDecision: decision } : {}),
    });
  }

  setIsolatedTask(threadId: string, card: IsolatedTaskCardState | null): ThreadLifecycleSnapshot {
    return this.patchThread(threadId, { isolatedTask: card });
  }

  setAutoFresh(threadId: string, banner: AutoFreshBannerMeta | null): ThreadLifecycleSnapshot {
    return this.patchThread(threadId, { autoFresh: banner });
  }

  listActiveRunningOrVerifyingThreadIds(): string[] {
    const out: string[] = [];
    for (const snap of Object.values(this.data.threads)) {
      const status = snap.isolatedTask?.status;
      if (snap.isolatedTask?.workerThreadId && (status === "running" || status === "verifying")) {
        out.push(snap.threadId);
      }
    }
    return out;
  }

  listStaleWorkers(now = Date.now(), maxAgeMs = STALE_WORKER_MS): Array<{ mainThreadId: string; workerThreadId: string }> {
    const stale: Array<{ mainThreadId: string; workerThreadId: string }> = [];
    for (const snap of Object.values(this.data.threads)) {
      const card = snap.isolatedTask;
      if (!card) continue;
      if (
        (card.status === "awaiting_fix" || card.status === "stopped" || card.status === "awaiting_acceptance") &&
        now - card.updatedAt > maxAgeMs
      ) {
        stale.push({ mainThreadId: snap.threadId, workerThreadId: card.workerThreadId });
      }
    }
    return stale;
  }
}
