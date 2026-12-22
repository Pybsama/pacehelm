import { useEffect, useSyncExternalStore } from "react";
import type { RoutingStrategy, SessionLifecycleDecision, ThreadLifecycleSnapshot } from "../shared/contracts";
import { normalizeRoutingStrategy, type ManagedRoutingStateView } from "../shared/managed-routing";
import {
  clearBotLifecycleOverride,
  fetchLifecycleState,
  setBotLifecycleEnabled,
  setBotLifecycleStrategy,
} from "./api";

const snapshots = new Map<string, ThreadLifecycleSnapshot>();
const lastHydrateAttempt = new Map<string, number>();
const inFlight = new Map<string, Promise<void>>();
const botEnabledMap = new Map<string, boolean>();
const botOverrideMap = new Map<string, boolean | null>();
const botStrategyMap = new Map<string, RoutingStrategy | null>();
const botManagedRoutingMap = new Map<string, ManagedRoutingStateView>();
const botHydrateAttempt = new Map<string, number>();
const botHydrateUnavailableSet = new Set<string>();
const botInFlight = new Map<string, Promise<void>>();
const botSavingSet = new Set<string>();
const listeners = new Set<() => void>();
let nextBotCacheEpoch = 0;
let globalBotCacheEpoch = 0;
const botCacheEpochMap = new Map<string, number>();

function getBotCacheEpoch(botId?: string): number {
  if (!botId) return globalBotCacheEpoch;
  return Math.max(globalBotCacheEpoch, botCacheEpochMap.get(botId) ?? 0);
}

const HYDRATE_TTL_MS = 30_000;

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function parseManagedRoutingView(raw: unknown): ManagedRoutingStateView | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Partial<ManagedRoutingStateView>;
  if (
    typeof candidate.managed !== "boolean" ||
    typeof candidate.strategy !== "string" ||
    typeof candidate.source !== "string" ||
    typeof candidate.overridden !== "boolean"
  ) {
    return undefined;
  }
  return candidate as ManagedRoutingStateView;
}

function parseBotStrategy(raw: unknown): RoutingStrategy | null | undefined {
  if (raw === null) return null;
  if (raw === "balanced" || raw === "quality" || raw === "speed") return raw;
  return undefined;
}

function applyBotStateFields(
  botId: string,
  payload: {
    botEnabled?: unknown;
    botOverride?: unknown;
    botStrategy?: unknown;
    managedRouting?: unknown;
  },
): boolean {
  let changed = false;
  if (typeof payload.botEnabled === "boolean") {
    botEnabledMap.set(botId, payload.botEnabled);
    botHydrateUnavailableSet.delete(botId);
    changed = true;
  }
  if (typeof payload.botOverride === "boolean" || payload.botOverride === null) {
    botOverrideMap.set(botId, payload.botOverride);
    changed = true;
  }
  const parsedStrategy = parseBotStrategy(payload.botStrategy);
  if (parsedStrategy !== undefined) {
    botStrategyMap.set(botId, parsedStrategy);
    changed = true;
  }
  const view = parseManagedRoutingView(payload.managedRouting);
  if (view) {
    botManagedRoutingMap.set(botId, view);
    changed = true;
  }
  if (changed) {
    botHydrateAttempt.set(botId, Date.now());
  }
  return changed;
}

function restoreBotStateFields(
  botId: string,
  snapshot: {
    enabled: boolean;
    override: boolean | null | undefined;
    strategy: RoutingStrategy | null | undefined;
    managedRouting: ManagedRoutingStateView | undefined;
  },
): void {
  botEnabledMap.set(botId, snapshot.enabled);
  if (snapshot.override === undefined) {
    botOverrideMap.delete(botId);
  } else {
    botOverrideMap.set(botId, snapshot.override);
  }
  if (snapshot.strategy === undefined) {
    botStrategyMap.delete(botId);
  } else {
    botStrategyMap.set(botId, snapshot.strategy);
  }
  if (snapshot.managedRouting === undefined) {
    botManagedRoutingMap.delete(botId);
  } else {
    botManagedRoutingMap.set(botId, snapshot.managedRouting);
  }
  notify();
}

export function getThreadLifecycleSnapshot(threadId: string | undefined): ThreadLifecycleSnapshot | null {
  if (!threadId) return null;
  return snapshots.get(threadId) ?? null;
}

export function setThreadLifecycleSnapshot(snapshot: ThreadLifecycleSnapshot): void {
  snapshots.set(snapshot.threadId, snapshot);
  lastHydrateAttempt.set(snapshot.threadId, Date.now());
  notify();
}

/** Applies SSE `lifecycle.state`, `lifecycle.decision`, and `lifecycle.bot_toggle` runtime events into client state. */
export function applyLifecycleRuntimeEvent(event: {
  type?: string;
  threadId?: string;
  snapshot?: unknown;
  decision?: unknown;
  botId?: unknown;
  botEnabled?: unknown;
  botOverride?: unknown;
  botStrategy?: unknown;
  managedRouting?: unknown;
}): boolean {
  if (!event || typeof event !== "object") return false;
  if (event.type === "lifecycle.state" && event.snapshot && typeof event.snapshot === "object") {
    const snap = event.snapshot as ThreadLifecycleSnapshot;
    if (typeof snap.threadId === "string" && typeof snap.phase === "string") {
      setThreadLifecycleSnapshot(snap);
      return true;
    }
    return false;
  }
  if (
    event.type === "lifecycle.decision" &&
    typeof event.threadId === "string" &&
    event.decision &&
    typeof event.decision === "object"
  ) {
    const prev = snapshots.get(event.threadId);
    if (prev) {
      snapshots.set(event.threadId, {
        ...prev,
        lastDecision: event.decision as SessionLifecycleDecision,
      });
      notify();
    }
    return true;
  }
  if (event.type === "lifecycle.bot_toggle" && typeof event.botId === "string" && typeof event.botEnabled === "boolean") {
    applyBotStateFields(event.botId, {
      botEnabled: event.botEnabled,
      botOverride: event.botOverride,
      botStrategy: event.botStrategy,
      managedRouting: event.managedRouting,
    });
    notify();
    return true;
  }
  return false;
}

export function getBotLifecycleEnabled(botId?: string): boolean {
  if (!botId) return true;
  const cached = botEnabledMap.get(botId);
  if (cached !== undefined) return cached;
  return !botHydrateUnavailableSet.has(botId);
}

export function getBotLifecycleOverride(botId?: string): boolean | null {
  if (!botId) return null;
  return botOverrideMap.get(botId) ?? null;
}

export function getBotLifecycleStrategy(botId?: string): RoutingStrategy | null {
  if (!botId) return null;
  return botStrategyMap.get(botId) ?? null;
}

export function getEffectiveBotStrategy(botId?: string): RoutingStrategy {
  if (!botId) return "balanced";
  const view = botManagedRoutingMap.get(botId);
  if (view?.strategy) return normalizeRoutingStrategy(view.strategy, "balanced");
  const stored = botStrategyMap.get(botId);
  if (stored) return normalizeRoutingStrategy(stored, "balanced");
  return "balanced";
}

export function getBotManagedRouting(botId?: string): ManagedRoutingStateView | null {
  if (!botId) return null;
  return botManagedRoutingMap.get(botId) ?? null;
}

export function isBotLifecycleSaving(botId?: string): boolean {
  if (!botId) return false;
  return botSavingSet.has(botId);
}

export function setBotLifecycleEnabledLocal(botId: string, enabled: boolean): void {
  if (!botId) return;
  botHydrateUnavailableSet.delete(botId);
  botEnabledMap.set(botId, enabled);
  botHydrateAttempt.set(botId, Date.now());
  notify();
}

/**
 * Invalidates the 30s client hydration cache for one bot or all bots and notifies active
 * subscribers so mounted menus re-hydrate immediately (e.g. after department policy updates).
 */
export function invalidateLifecycleBotCache(botId?: string): void {
  nextBotCacheEpoch += 1;
  if (botId) {
    botHydrateAttempt.delete(botId);
    botHydrateUnavailableSet.delete(botId);
    botInFlight.delete(botId);
    botOverrideMap.delete(botId);
    botStrategyMap.delete(botId);
    botManagedRoutingMap.delete(botId);
    botEnabledMap.delete(botId);
    botCacheEpochMap.set(botId, nextBotCacheEpoch);
  } else {
    botHydrateAttempt.clear();
    botHydrateUnavailableSet.clear();
    botInFlight.clear();
    botOverrideMap.clear();
    botStrategyMap.clear();
    botManagedRoutingMap.clear();
    botEnabledMap.clear();
    globalBotCacheEpoch = nextBotCacheEpoch;
    botCacheEpochMap.clear();
  }
  notify();
}

export async function hydrateBotLifecycleEnabled(
  botId: string,
  threadId?: string,
  force = false,
): Promise<void> {
  if (!botId) return;
  const now = Date.now();
  if (!force && now - (botHydrateAttempt.get(botId) ?? 0) < HYDRATE_TTL_MS) {
    return;
  }
  const existing = botInFlight.get(botId);
  if (existing) return existing;

  const hydrateEpoch = getBotCacheEpoch(botId);
  botHydrateAttempt.set(botId, now);
  const task = fetchLifecycleState(threadId, { background: true, botId })
    .then((res) => {
      if (hydrateEpoch !== getBotCacheEpoch(botId)) return;
      let changed = botHydrateUnavailableSet.delete(botId);
      if (
        applyBotStateFields(botId, {
          botEnabled: res?.botEnabled,
          botOverride: res?.botOverride,
          botStrategy: res?.botStrategy,
          managedRouting: res?.managedRouting,
        })
      ) {
        changed = true;
      }
      if (res?.snapshot && threadId) {
        snapshots.set(threadId, res.snapshot);
        changed = true;
      }
      if (changed) notify();
    })
    .catch(() => {
      if (hydrateEpoch !== getBotCacheEpoch(botId)) return;
      if (!botEnabledMap.has(botId) && !botHydrateUnavailableSet.has(botId)) {
        botHydrateUnavailableSet.add(botId);
        notify();
      }
    })
    .finally(() => {
      if (botInFlight.get(botId) === task) {
        botInFlight.delete(botId);
      }
    });
  botInFlight.set(botId, task);
  return task;
}

export async function toggleBotLifecycleEnabled(
  botId: string,
  nextEnabled: boolean,
  threadId?: string,
): Promise<boolean> {
  if (!botId || botSavingSet.has(botId)) return getBotLifecycleEnabled(botId);
  const prevState = {
    enabled: getBotLifecycleEnabled(botId),
    override: botOverrideMap.get(botId),
    strategy: botStrategyMap.get(botId),
    managedRouting: botManagedRoutingMap.get(botId),
  };
  botSavingSet.add(botId);
  botHydrateUnavailableSet.delete(botId);
  botEnabledMap.set(botId, nextEnabled);
  botOverrideMap.set(botId, nextEnabled);
  if (prevState.managedRouting) {
    botManagedRoutingMap.set(botId, {
      ...prevState.managedRouting,
      managed: nextEnabled,
      source: nextEnabled ? "bot" : "off",
      overridden: nextEnabled
        ? prevState.managedRouting.groupManaged !== true
        : prevState.managedRouting.groupManaged === true,
    });
  }
  botHydrateAttempt.set(botId, Date.now());
  notify();
  try {
    const res = await setBotLifecycleEnabled(botId, nextEnabled, threadId);
    const resolved = typeof res?.botEnabled === "boolean" ? res.botEnabled : nextEnabled;
    applyBotStateFields(botId, {
      botEnabled: resolved,
      botOverride: res?.botOverride !== undefined ? res.botOverride : nextEnabled,
      botStrategy: res?.botStrategy,
      managedRouting: res?.managedRouting,
    });
    notify();
    return resolved;
  } catch {
    restoreBotStateFields(botId, prevState);
    return prevState.enabled;
  } finally {
    botSavingSet.delete(botId);
    notify();
  }
}

function resolveOptimisticStrategySource(
  prev: ManagedRoutingStateView,
  hasGroupManaged: boolean,
  differsFromGroup: boolean,
): ManagedRoutingStateView["source"] {
  if (!prev.managed) return "off";
  if (differsFromGroup) return "bot";
  if (!hasGroupManaged) return "bot";
  return prev.source === "group" ? "group" : "department";
}

function buildOptimisticStrategyRouting(
  prev: ManagedRoutingStateView,
  nextStrategy: RoutingStrategy | null,
): ManagedRoutingStateView {
  const resolvedStrategy = nextStrategy ?? prev.groupStrategy ?? "balanced";
  const hasGroupManaged = prev.groupManaged === true;
  const differsFromGroup =
    hasGroupManaged && prev.groupStrategy !== undefined && prev.groupStrategy !== resolvedStrategy;
  const nextOverridden =
    differsFromGroup ||
    (prev.managed && prev.groupManaged === false) ||
    (!prev.managed && hasGroupManaged);
  return {
    ...prev,
    strategy: resolvedStrategy,
    source: resolveOptimisticStrategySource(prev, hasGroupManaged, differsFromGroup),
    overridden: nextOverridden,
  };
}

export async function updateBotLifecycleStrategy(
  botId: string,
  nextStrategy: RoutingStrategy | null,
  threadId?: string,
): Promise<RoutingStrategy> {
  if (!botId || botSavingSet.has(botId)) return getEffectiveBotStrategy(botId);
  const prevState = {
    enabled: getBotLifecycleEnabled(botId),
    override: botOverrideMap.get(botId),
    strategy: botStrategyMap.get(botId),
    managedRouting: botManagedRoutingMap.get(botId),
  };
  botSavingSet.add(botId);
  nextBotCacheEpoch += 1;
  botCacheEpochMap.set(botId, nextBotCacheEpoch);
  botStrategyMap.set(botId, nextStrategy);
  if (prevState.managedRouting) {
    botManagedRoutingMap.set(botId, buildOptimisticStrategyRouting(prevState.managedRouting, nextStrategy));
  }
  botHydrateAttempt.set(botId, Date.now());
  notify();
  try {
    const res = await setBotLifecycleStrategy(botId, nextStrategy, threadId);
    applyBotStateFields(botId, {
      botEnabled: res?.botEnabled,
      botOverride: res?.botOverride,
      botStrategy: res?.botStrategy !== undefined ? res.botStrategy : nextStrategy,
      managedRouting: res?.managedRouting,
    });
    notify();
    return getEffectiveBotStrategy(botId);
  } catch {
    restoreBotStateFields(botId, prevState);
    return getEffectiveBotStrategy(botId);
  } finally {
    botSavingSet.delete(botId);
    notify();
  }
}

export async function resetBotLifecycleToGroup(botId: string, threadId?: string): Promise<boolean> {
  if (!botId || botSavingSet.has(botId)) return getBotLifecycleEnabled(botId);
  const prevState = {
    enabled: getBotLifecycleEnabled(botId),
    override: botOverrideMap.get(botId),
    strategy: botStrategyMap.get(botId),
    managedRouting: botManagedRoutingMap.get(botId),
  };
  botSavingSet.add(botId);
  notify();
  try {
    const res = await clearBotLifecycleOverride(botId, threadId);
    applyBotStateFields(botId, {
      botEnabled: res?.botEnabled,
      botOverride: res?.botOverride !== undefined ? res.botOverride : null,
      botStrategy: res?.botStrategy !== undefined ? res.botStrategy : null,
      managedRouting: res?.managedRouting,
    });
    notify();
    return typeof res?.botEnabled === "boolean" ? res.botEnabled : getBotLifecycleEnabled(botId);
  } catch {
    restoreBotStateFields(botId, prevState);
    return prevState.enabled;
  } finally {
    botSavingSet.delete(botId);
    notify();
  }
}

export function useBotLifecycleEnabled(
  botId: string | undefined,
  threadId?: string,
  options?: { hydrate?: boolean },
): {
  enabled: boolean;
  saving: boolean;
  botOverride: boolean | null;
  botStrategy: RoutingStrategy | null;
  strategy: RoutingStrategy;
  managedRouting: ManagedRoutingStateView | null;
} {
  const enabled = useSyncExternalStore(
    subscribe,
    () => getBotLifecycleEnabled(botId),
    () => getBotLifecycleEnabled(botId),
  );
  const saving = useSyncExternalStore(
    subscribe,
    () => isBotLifecycleSaving(botId),
    () => isBotLifecycleSaving(botId),
  );
  const botOverride = useSyncExternalStore(
    subscribe,
    () => getBotLifecycleOverride(botId),
    () => getBotLifecycleOverride(botId),
  );
  const botStrategy = useSyncExternalStore(
    subscribe,
    () => getBotLifecycleStrategy(botId),
    () => getBotLifecycleStrategy(botId),
  );
  const strategy = useSyncExternalStore(
    subscribe,
    () => getEffectiveBotStrategy(botId),
    () => getEffectiveBotStrategy(botId),
  );
  const managedRouting = useSyncExternalStore(
    subscribe,
    () => getBotManagedRouting(botId),
    () => getBotManagedRouting(botId),
  );
  const cacheEpoch = useSyncExternalStore(
    subscribe,
    () => getBotCacheEpoch(botId),
    () => getBotCacheEpoch(botId),
  );
  const hydrate = options?.hydrate !== false;
  useEffect(() => {
    if (!hydrate || !botId) return;
    void hydrateBotLifecycleEnabled(botId, threadId);
  }, [hydrate, botId, threadId, cacheEpoch]);
  return { enabled, saving, botOverride, botStrategy, strategy, managedRouting };
}

export async function hydrateThreadLifecycle(threadId: string, force = false): Promise<void> {
  if (!threadId) return;
  const now = Date.now();
  if (!force && now - (lastHydrateAttempt.get(threadId) ?? 0) < HYDRATE_TTL_MS) {
    return;
  }
  const existing = inFlight.get(threadId);
  if (existing) return existing;

  const startGlobalEpoch = globalBotCacheEpoch;
  const startBotEpochs = new Map(botCacheEpochMap);
  lastHydrateAttempt.set(threadId, now);
  const task = fetchLifecycleState(threadId, { background: true })
    .then((res) => {
      let changed = false;
      if (res?.botId) {
        const startBotEpoch = startBotEpochs.get(res.botId) ?? 0;
        const botCacheFresh =
          globalBotCacheEpoch === startGlobalEpoch &&
          (botCacheEpochMap.get(res.botId) ?? 0) === startBotEpoch;
        if (
          botCacheFresh &&
          applyBotStateFields(res.botId, {
            botEnabled: res.botEnabled,
            botOverride: res.botOverride,
            botStrategy: res.botStrategy,
            managedRouting: res.managedRouting,
          })
        ) {
          changed = true;
        }
      }
      if (res?.snapshot) {
        snapshots.set(threadId, res.snapshot);
        changed = true;
      }
      if (changed) notify();
    })
    .catch(() => {})
    .finally(() => {
      if (inFlight.get(threadId) === task) {
        inFlight.delete(threadId);
      }
    });
  inFlight.set(threadId, task);
  return task;
}

export function useThreadLifecycle(
  threadId: string | undefined,
  options?: { hydrate?: boolean },
): ThreadLifecycleSnapshot | null {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => getThreadLifecycleSnapshot(threadId),
    () => null,
  );
  const hydrate = options?.hydrate !== false;
  useEffect(() => {
    if (!hydrate || !threadId) return;
    void hydrateThreadLifecycle(threadId);
  }, [hydrate, threadId]);
  return snapshot;
}

export function resetLifecycleClientStateForTest(): void {
  snapshots.clear();
  lastHydrateAttempt.clear();
  inFlight.clear();
  botEnabledMap.clear();
  botOverrideMap.clear();
  botStrategyMap.clear();
  botManagedRoutingMap.clear();
  botHydrateAttempt.clear();
  botHydrateUnavailableSet.clear();
  botInFlight.clear();
  botSavingSet.clear();
  nextBotCacheEpoch = 0;
  globalBotCacheEpoch = 0;
  botCacheEpochMap.clear();
  notify();
}
