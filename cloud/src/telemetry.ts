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
      outcome: event.outcome,
      failureKind: event.failureKind ?? null,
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
    const next: TelemetryBucketSummary = {
      total: (existing?.total ?? 0) + 1,
      completed: (existing?.completed ?? 0) + (isSuccessOutcome(event.outcome) ? 1 : 0),
      passed: (existing?.passed ?? 0) + (event.outcome === "verified_pass" ? 1 : 0),
      accepted: (existing?.accepted ?? 0) + (event.outcome === "accepted" ? 1 : 0),
      rework: (existing?.rework ?? 0) + (isReworkOutcome(event.outcome) ? 1 : 0),
      stopped: (existing?.stopped ?? 0) + (event.outcome === "stopped" ? 1 : 0),
      abandoned: (existing?.abandoned ?? 0) + (event.outcome === "abandoned" ? 1 : 0),
      failed: (existing?.failed ?? 0) + (event.outcome === "failed" ? 1 : 0),
      infraFailed: (existing?.infraFailed ?? 0) + (isInfraFailureEvent(event) ? 1 : 0),
      overthinking: (existing?.overthinking ?? 0) + (event.thinkingBalance === "overthinking" ? 1 : 0),
      underthinking: (existing?.underthinking ?? 0) + (event.thinkingBalance === "underthinking" ? 1 : 0),
      totalDurationMs: (existing?.totalDurationMs ?? 0) + Math.round(event.durationMs ?? 0),
    };
    await kv.put(key, JSON.stringify(next), { expirationTtl: 14 * 86_400 });
  } catch {
    // Non-fatal: telemetry writes must never block user interactions.
  }
}
