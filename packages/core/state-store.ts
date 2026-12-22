import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DEFAULT_LIFECYCLE_TOGGLES,
  EMPTY_LIFECYCLE_METRICS,
  ROUTING_STRATEGIES,
  type AutoFreshBannerMeta,
  type IsolatedTaskCardState,
  type LifecyclePhase,
  type RoutingStrategy,
  type SessionLifecycleDecision,
  type SessionLifecycleMetrics,
  type SessionLifecycleToggles,
  type ThreadLifecycleSnapshot,
} from "../shared/contracts.ts";

const VALID_BOT_STRATEGIES: ReadonlySet<string> = new Set(ROUTING_STRATEGIES);

interface PersistedLifecycleFile {
  toggles: SessionLifecycleToggles;
  botEnabled: Record<string, boolean>;
  botStrategies: Record<string, RoutingStrategy>;
  metrics: SessionLifecycleMetrics;
  threads: Record<string, ThreadLifecycleSnapshot>;
}

const MAX_THREADS_STORED = 300;
const STALE_WORKER_MS = 24 * 60 * 60_000;
const DEFAULT_FLUSH_DEBOUNCE_MS = 25;
const DEFAULT_MAX_FLUSH_RETRIES = 3;
const DEFAULT_FLUSH_RETRY_BASE_MS = 100;

function isProtectedThread(snap: ThreadLifecycleSnapshot, nowMs = Date.now()): boolean {
  if (snap.phase === "clarifying") {
    const recent = threadRecencyMs(snap);
    return recent > 0 && nowMs - recent <= STALE_WORKER_MS;
  }
  const status = snap.isolatedTask?.status;
  return status !== undefined && status !== "completed" && status !== "abandoned";
}

function threadRecencyMs(snap: ThreadLifecycleSnapshot): number {
  return Math.max(
    snap.lastDecision?.at ?? 0,
    snap.isolatedTask?.updatedAt ?? 0,
    snap.planAnchor?.updatedAt ?? 0,
    snap.autoFresh?.createdAt ?? 0,
  );
}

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

function atomicWriteJsonSync(filePath: string, payload: string, seq: number): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${seq}.tmp`;
  try {
    writeFileSync(tmp, payload, { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

function parseBotEnabledMap(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "boolean") out[key] = val;
  }
  return out;
}

function parseBotStrategiesMap(raw: unknown): Record<string, RoutingStrategy> {
  const out: Record<string, RoutingStrategy> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "string" && VALID_BOT_STRATEGIES.has(val)) {
      out[key] = val as RoutingStrategy;
    }
  }
  return out;
}

export interface SessionLifecycleStoreOptions {
  flushDebounceMs?: number;
  maxFlushRetries?: number;
  flushRetryBaseMs?: number;
  onFlushError?: (err: unknown) => void;
  now?: () => number;
}

/** Persistent per-thread lifecycle state, toggles, and implicit health metrics. */
export class SessionLifecycleStore {
  private readonly filePath: string;
  private readonly flushDebounceMs: number;
  private readonly maxFlushRetries: number;
  private readonly flushRetryBaseMs: number;
  private readonly onFlushError?: (err: unknown) => void;
  private readonly now: () => number;
  private data: PersistedLifecycleFile;
  private stateVersion = 0;
  private persistedVersion = 0;
  private dirReady = false;
  private writeSeq = 0;
  private consecutiveFlushFailures = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;

  constructor(dataDir: string, options?: SessionLifecycleStoreOptions) {
    this.filePath = join(dataDir, "session-lifecycle", "state.json");
    const rawDebounce = options?.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS;
    this.flushDebounceMs = Number.isFinite(rawDebounce) && rawDebounce >= 0 ? Math.floor(rawDebounce) : DEFAULT_FLUSH_DEBOUNCE_MS;
    const rawRetries = options?.maxFlushRetries ?? DEFAULT_MAX_FLUSH_RETRIES;
    this.maxFlushRetries = Number.isFinite(rawRetries) && rawRetries >= 0 ? Math.floor(rawRetries) : DEFAULT_MAX_FLUSH_RETRIES;
    const rawBase = options?.flushRetryBaseMs ?? DEFAULT_FLUSH_RETRY_BASE_MS;
    this.flushRetryBaseMs = Number.isFinite(rawBase) && rawBase >= 0 ? Math.floor(rawBase) : DEFAULT_FLUSH_RETRY_BASE_MS;
    this.onFlushError = options?.onFlushError;
    this.now = options?.now ?? Date.now;
    this.data = this.load();
  }

  private load(): PersistedLifecycleFile {
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedLifecycleFile>;
        return {
          toggles: { ...DEFAULT_LIFECYCLE_TOGGLES, ...parsed.toggles },
          botEnabled: parseBotEnabledMap(parsed.botEnabled),
          botStrategies: parseBotStrategiesMap(parsed.botStrategies),
          metrics: { ...EMPTY_LIFECYCLE_METRICS, ...parsed.metrics },
          threads: parsed.threads && typeof parsed.threads === "object" ? parsed.threads : {},
        };
      }
    } catch {}
    return {
      toggles: { ...DEFAULT_LIFECYCLE_TOGGLES },
      botEnabled: {},
      botStrategies: {},
      metrics: { ...EMPTY_LIFECYCLE_METRICS },
      threads: {},
    };
  }

  private evictOverflowThreads(): void {
    const entries = Object.entries(this.data.threads);
    if (entries.length <= MAX_THREADS_STORED) return;
    const excess = entries.length - MAX_THREADS_STORED;
    const nowMs = this.now();
    const evictable = entries
      .filter(([, snap]) => !isProtectedThread(snap, nowMs))
      .sort((a, b) => threadRecencyMs(a[1]) - threadRecencyMs(b[1]));
    for (const [key] of evictable.slice(0, excess)) {
      delete this.data.threads[key];
    }
  }

  private async ensureParentDir(): Promise<void> {
    if (this.dirReady) return;
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    this.dirReady = true;
  }

  private async writeSnapshotAsync(payload: string, targetVersion: number): Promise<boolean> {
    const tmp = `${this.filePath}.${process.pid}.${++this.writeSeq}.tmp`;
    try {
      await this.ensureParentDir();
      await writeFile(tmp, payload, { mode: 0o600 });
      if (this.persistedVersion >= targetVersion) {
        await unlink(tmp).catch(() => {});
        return true;
      }
      await rename(tmp, this.filePath);
      if (this.persistedVersion > targetVersion) {
        const latestVersion = this.stateVersion;
        atomicWriteJsonSync(this.filePath, JSON.stringify(this.data, null, 2), ++this.writeSeq);
        this.dirReady = true;
        if (latestVersion > this.persistedVersion) {
          this.persistedVersion = latestVersion;
        }
        return true;
      }
      if (targetVersion > this.persistedVersion) {
        this.persistedVersion = targetVersion;
      }
      return true;
    } catch (err) {
      await unlink(tmp).catch(() => {});
      try {
        this.onFlushError?.(err);
      } catch {
        // Ignore callback errors so flush failure tracking and retry backoff stay intact.
      }
      return false;
    }
  }

  private scheduleRetryFlush(): void {
    if (this.retryTimer || this.flushTimer || this.flushing) return;
    const delayMs = this.flushRetryBaseMs * 2 ** (this.consecutiveFlushFailures - 1);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.drainFlush();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private clearPendingTimers(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private drainFlush(): Promise<void> {
    if (this.flushing) return this.flushing;
    let lastOk = true;
    const run = (async () => {
      while (this.persistedVersion < this.stateVersion) {
        const targetVersion = this.stateVersion;
        this.evictOverflowThreads();
        const payload = JSON.stringify(this.data, null, 2);
        lastOk = await this.writeSnapshotAsync(payload, targetVersion);
        if (!lastOk) break;
        this.consecutiveFlushFailures = 0;
      }
    })();
    this.flushing = run.finally(() => {
      this.flushing = null;
      if (this.persistedVersion >= this.stateVersion) return;
      if (lastOk) {
        if (!this.flushTimer) this.scheduleFlush();
        return;
      }
      this.consecutiveFlushFailures += 1;
      if (this.consecutiveFlushFailures <= this.maxFlushRetries) {
        this.scheduleRetryFlush();
      }
    });
    return this.flushing;
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.retryTimer || this.flushing) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.drainFlush();
    }, this.flushDebounceMs);
    this.flushTimer.unref?.();
  }

  private persist(): void {
    this.evictOverflowThreads();
    this.stateVersion += 1;
    this.consecutiveFlushFailures = 0;
    this.scheduleFlush();
  }

  /** Flushes all buffered mutations asynchronously to disk without blocking the event loop. */
  async flush(): Promise<void> {
    this.clearPendingTimers();
    if (this.flushing) {
      await this.flushing;
    }
    if (this.persistedVersion < this.stateVersion) {
      await this.drainFlush();
    }
  }

  /** Synchronously flushes dirty state during graceful shutdown so buffered mutations are never lost. */
  flushSync(): void {
    this.clearPendingTimers();
    if (this.persistedVersion >= this.stateVersion) return;
    const targetVersion = this.stateVersion;
    this.evictOverflowThreads();
    const payload = JSON.stringify(this.data, null, 2);
    try {
      atomicWriteJsonSync(this.filePath, payload, ++this.writeSeq);
      this.dirReady = true;
      if (targetVersion > this.persistedVersion) {
        this.persistedVersion = targetVersion;
      }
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
    let dirty = false;
    if (Object.hasOwn(this.data.botEnabled, botId)) {
      delete this.data.botEnabled[botId];
      dirty = true;
    }
    if (Object.hasOwn(this.data.botStrategies, botId)) {
      delete this.data.botStrategies[botId];
      dirty = true;
    }
    if (dirty) {
      this.persist();
    }
    return this.isBotEnabled(botId);
  }

  getBotStrategy(botId?: string): RoutingStrategy | undefined {
    if (!botId || !Object.hasOwn(this.data.botStrategies, botId)) return undefined;
    const val = this.data.botStrategies[botId];
    return typeof val === "string" && VALID_BOT_STRATEGIES.has(val) ? val : undefined;
  }

  setBotStrategy(botId: string, strategy: RoutingStrategy): RoutingStrategy {
    this.data.botStrategies[botId] = strategy;
    this.persist();
    return strategy;
  }

  clearBotStrategy(botId: string): void {
    if (Object.hasOwn(this.data.botStrategies, botId)) {
      delete this.data.botStrategies[botId];
      this.persist();
    }
  }

  getBotStrategies(): Record<string, RoutingStrategy> {
    return { ...this.data.botStrategies };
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

  listStaleWorkers(now = this.now(), maxAgeMs = STALE_WORKER_MS): Array<{ mainThreadId: string; workerThreadId: string }> {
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
