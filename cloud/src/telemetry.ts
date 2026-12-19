import type { HarnessTelemetryEvent } from "../../packages/shared/policy-schema.ts";

export interface TelemetryBucketSummary {
  total: number;
  completed: number;
  passed?: number;
  accepted?: number;
  rework?: number;
  stopped: number;
  abandoned: number;
  failed: number;
  infraFailed?: number;
  overthinking: number;
  underthinking: number;
  totalDurationMs: number;
  cascaded?: number;
  cascadeSucceeded?: number;
  cascadeAwaitingAcceptance?: number;
}

function isSuccessOutcome(outcome: HarnessTelemetryEvent["outcome"]): boolean {
  return outcome === "completed" || outcome === "verified_pass" || outcome === "accepted";
}

function isReworkOutcome(outcome: HarnessTelemetryEvent["outcome"]): boolean {
  return outcome === "verified_rework" || outcome === "rejected_rework";
}

function isInfraFailureEvent(event: HarnessTelemetryEvent): boolean {
  return event.outcome === "failed" && event.failureKind === "infra";
}

function isTerminalCascadeSuccessEvent(event: HarnessTelemetryEvent): boolean {
  if ((event.cascadeHops ?? 0) <= 0) return false;
  return (
    event.outcome === "completed" ||
    event.outcome === "accepted" ||
    (event.outcome === "verified_pass" && event.action !== "await_acceptance")
  );
}

function isCascadeAwaitingAcceptanceEvent(event: HarnessTelemetryEvent): boolean {
  return (
    (event.cascadeHops ?? 0) > 0 &&
    event.outcome === "verified_pass" &&
    event.action === "await_acceptance"
  );
}

function addCounter(existing: number | undefined, condition: boolean): number {
  return (existing ?? 0) + (condition ? 1 : 0);
}

function mergeTelemetryBucket(
  existing: Partial<TelemetryBucketSummary> | null,
  event: HarnessTelemetryEvent,
): TelemetryBucketSummary {
  const next: TelemetryBucketSummary = {
    total: (existing?.total ?? 0) + 1,
    completed: addCounter(existing?.completed, isSuccessOutcome(event.outcome)),
    passed: addCounter(existing?.passed, event.outcome === "verified_pass"),
    accepted: addCounter(existing?.accepted, event.outcome === "accepted"),
    rework: addCounter(existing?.rework, isReworkOutcome(event.outcome)),
    stopped: addCounter(existing?.stopped, event.outcome === "stopped"),
    abandoned: addCounter(existing?.abandoned, event.outcome === "abandoned"),
    failed: addCounter(existing?.failed, event.outcome === "failed"),
    infraFailed: addCounter(existing?.infraFailed, isInfraFailureEvent(event)),
    overthinking: addCounter(existing?.overthinking, event.thinkingBalance === "overthinking"),
    underthinking: addCounter(existing?.underthinking, event.thinkingBalance === "underthinking"),
    totalDurationMs: (existing?.totalDurationMs ?? 0) + Math.round(event.durationMs ?? 0),
  };
  const cascaded = addCounter(existing?.cascaded, event.action === "cascade_escalate");
  const cascadeSucceeded = addCounter(existing?.cascadeSucceeded, isTerminalCascadeSuccessEvent(event));
  const cascadeAwaitingAcceptance = addCounter(
    existing?.cascadeAwaitingAcceptance,
    isCascadeAwaitingAcceptanceEvent(event),
  );
  if (cascaded > 0) next.cascaded = cascaded;
  if (cascadeSucceeded > 0) next.cascadeSucceeded = cascadeSucceeded;
  if (cascadeAwaitingAcceptance > 0) next.cascadeAwaitingAcceptance = cascadeAwaitingAcceptance;
  return next;
}

/** Records anonymized outcome & OptimalThinkingBench counters in KV (zero user prompt data). */
export async function recordHarnessTelemetry(
  kv: KVNamespace | undefined,
  event: HarnessTelemetryEvent,
): Promise<void> {
  console.log(
    "[pacegate-telemetry]",
    JSON.stringify({
      v: event.policyVersion,
      driver: event.driverKind,
      model: event.model,
      effort: event.effort ?? null,
      difficulty: event.difficulty ?? null,
      action: event.action,
      outcome: event.outcome,
      failureKind: event.failureKind ?? null,
      cascadeHops: event.cascadeHops ?? 0,
      cascadedFromTier: event.cascadedFromTier ?? null,
      thinkingBalance: event.thinkingBalance ?? null,
      durationMs: event.durationMs ?? null,
      cacheHitRatio: event.cacheHitRatio ?? null,
    }),
  );

  if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") return;
  const day = new Date(event.at).toISOString().slice(0, 10);
  const key = `harness:telemetry:${day}:${event.driverKind}:${event.model}:${event.effort ?? "default"}`;
  try {
    const existing = (await kv.get(key, "json")) as Partial<TelemetryBucketSummary> | null;
    const next = mergeTelemetryBucket(existing, event);
    await kv.put(key, JSON.stringify(next), { expirationTtl: 14 * 86_400 });
  } catch {
    // Non-fatal: telemetry writes must never block user interactions.
  }
}
