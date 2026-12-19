import { HarnessTelemetryEventSchema, type HarnessTelemetryEvent } from "../../packages/shared/policy-schema.ts";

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

interface TelemetryRow extends Record<string, SqlStorageValue> {
  total: number;
  completed: number;
  passed: number;
  accepted: number;
  rework: number;
  stopped: number;
  abandoned: number;
  failed: number;
  infra_failed: number;
  overthinking: number;
  underthinking: number;
  total_duration_ms: number;
  cascaded: number;
  cascade_succeeded: number;
  cascade_awaiting_acceptance: number;
}

interface RateLimitRow extends Record<string, SqlStorageValue> {
  count: number;
}

const DO_ORIGIN = "https://pacegate-state-do";

function doJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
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

function computeTelemetryDeltas(event: HarnessTelemetryEvent) {
  return {
    completed: isSuccessOutcome(event.outcome) ? 1 : 0,
    passed: event.outcome === "verified_pass" ? 1 : 0,
    accepted: event.outcome === "accepted" ? 1 : 0,
    rework: isReworkOutcome(event.outcome) ? 1 : 0,
    stopped: event.outcome === "stopped" ? 1 : 0,
    abandoned: event.outcome === "abandoned" ? 1 : 0,
    failed: event.outcome === "failed" ? 1 : 0,
    infraFailed: isInfraFailureEvent(event) ? 1 : 0,
    overthinking: event.thinkingBalance === "overthinking" ? 1 : 0,
    underthinking: event.thinkingBalance === "underthinking" ? 1 : 0,
    durationMs: Math.round(event.durationMs ?? 0),
    cascaded: event.action === "cascade_escalate" ? 1 : 0,
    cascadeSucceeded: isTerminalCascadeSuccessEvent(event) ? 1 : 0,
    cascadeAwaitingAcceptance: isCascadeAwaitingAcceptanceEvent(event) ? 1 : 0,
  };
}

function rowToTelemetrySummary(row: TelemetryRow): TelemetryBucketSummary {
  const out: TelemetryBucketSummary = {
    total: Number(row.total ?? 0),
    completed: Number(row.completed ?? 0),
    passed: Number(row.passed ?? 0),
    accepted: Number(row.accepted ?? 0),
    rework: Number(row.rework ?? 0),
    stopped: Number(row.stopped ?? 0),
    abandoned: Number(row.abandoned ?? 0),
    failed: Number(row.failed ?? 0),
    infraFailed: Number(row.infra_failed ?? 0),
    overthinking: Number(row.overthinking ?? 0),
    underthinking: Number(row.underthinking ?? 0),
    totalDurationMs: Number(row.total_duration_ms ?? 0),
  };
  const cascaded = Number(row.cascaded ?? 0);
  const cascadeSucceeded = Number(row.cascade_succeeded ?? 0);
  const cascadeAwaitingAcceptance = Number(row.cascade_awaiting_acceptance ?? 0);
  if (cascaded > 0) out.cascaded = cascaded;
  if (cascadeSucceeded > 0) out.cascadeSucceeded = cascadeSucceeded;
  if (cascadeAwaitingAcceptance > 0) out.cascadeAwaitingAcceptance = cascadeAwaitingAcceptance;
  return out;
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

/** SQLite-backed Durable Object for atomic telemetry aggregation and daily rate-limit enforcement. */
export class PaceGateStateDO {
  private readonly state: DurableObjectState;
  private schemaReady = false;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS telemetry_buckets (
        bucket_key TEXT PRIMARY KEY,
        total INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        passed INTEGER NOT NULL DEFAULT 0,
        accepted INTEGER NOT NULL DEFAULT 0,
        rework INTEGER NOT NULL DEFAULT 0,
        stopped INTEGER NOT NULL DEFAULT 0,
        abandoned INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        infra_failed INTEGER NOT NULL DEFAULT 0,
        overthinking INTEGER NOT NULL DEFAULT 0,
        underthinking INTEGER NOT NULL DEFAULT 0,
        total_duration_ms INTEGER NOT NULL DEFAULT 0,
        cascaded INTEGER NOT NULL DEFAULT 0,
        cascade_succeeded INTEGER NOT NULL DEFAULT 0,
        cascade_awaiting_acceptance INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS daily_rate_limits (
        rate_key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.schemaReady = true;
  }

  private handleTelemetryWrite(bucketKey: string, event: HarnessTelemetryEvent): Response {
    const d = computeTelemetryDeltas(event);
    const updatedAt = Math.trunc(event.at);
    const summary = this.state.storage.transactionSync(() => {
      this.state.storage.sql.exec(
        `INSERT INTO telemetry_buckets (
          bucket_key, total, completed, passed, accepted, rework, stopped, abandoned,
          failed, infra_failed, overthinking, underthinking, total_duration_ms,
          cascaded, cascade_succeeded, cascade_awaiting_acceptance, updated_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(bucket_key) DO UPDATE SET
          total = total + 1,
          completed = completed + excluded.completed,
          passed = passed + excluded.passed,
          accepted = accepted + excluded.accepted,
          rework = rework + excluded.rework,
          stopped = stopped + excluded.stopped,
          abandoned = abandoned + excluded.abandoned,
          failed = failed + excluded.failed,
          infra_failed = infra_failed + excluded.infra_failed,
          overthinking = overthinking + excluded.overthinking,
          underthinking = underthinking + excluded.underthinking,
          total_duration_ms = total_duration_ms + excluded.total_duration_ms,
          cascaded = cascaded + excluded.cascaded,
          cascade_succeeded = cascade_succeeded + excluded.cascade_succeeded,
          cascade_awaiting_acceptance = cascade_awaiting_acceptance + excluded.cascade_awaiting_acceptance,
          updated_at = excluded.updated_at`,
        bucketKey,
        d.completed,
        d.passed,
        d.accepted,
        d.rework,
        d.stopped,
        d.abandoned,
        d.failed,
        d.infraFailed,
        d.overthinking,
        d.underthinking,
        d.durationMs,
        d.cascaded,
        d.cascadeSucceeded,
        d.cascadeAwaitingAcceptance,
        updatedAt,
      );
      const rows = this.state.storage.sql
        .exec<TelemetryRow>(
          `SELECT total, completed, passed, accepted, rework, stopped, abandoned,
                  failed, infra_failed, overthinking, underthinking, total_duration_ms,
                  cascaded, cascade_succeeded, cascade_awaiting_acceptance
           FROM telemetry_buckets WHERE bucket_key = ?`,
          bucketKey,
        )
        .toArray();
      return rows[0] ? rowToTelemetrySummary(rows[0]) : null;
    });
    return doJson({ ok: true, bucket: summary }, 200);
  }

  private handleRateLimitConsume(rateKey: string, limit: number, nowMs: number): Response {
    if (limit <= 0) {
      return doJson({ allowed: false, count: 0, limit }, 200);
    }
    const result = this.state.storage.transactionSync(() => {
      const existingRows = this.state.storage.sql
        .exec<RateLimitRow>(`SELECT count FROM daily_rate_limits WHERE rate_key = ?`, rateKey)
        .toArray();
      const currentCount = Number(existingRows[0]?.count ?? 0);
      if (currentCount >= limit) {
        return { allowed: false, count: currentCount, limit };
      }
      const nextCount = currentCount + 1;
      this.state.storage.sql.exec(
        `INSERT INTO daily_rate_limits (rate_key, count, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(rate_key) DO UPDATE SET
           count = excluded.count,
           updated_at = excluded.updated_at`,
        rateKey,
        nextCount,
        Math.trunc(nowMs),
      );
      return { allowed: true, count: nextCount, limit };
    });
    return doJson(result, 200);
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/telemetry") {
      const key = url.searchParams.get("key")?.trim();
      if (!key) return doJson({ error: "missing_key" }, 400);
      const rows = this.state.storage.sql
        .exec<TelemetryRow>(
          `SELECT total, completed, passed, accepted, rework, stopped, abandoned,
                  failed, infra_failed, overthinking, underthinking, total_duration_ms,
                  cascaded, cascade_succeeded, cascade_awaiting_acceptance
           FROM telemetry_buckets WHERE bucket_key = ?`,
          key,
        )
        .toArray();
      if (!rows[0]) return doJson({ error: "not_found" }, 404);
      return doJson({ ok: true, bucket: rowToTelemetrySummary(rows[0]) }, 200);
    }

    if (request.method === "POST" && url.pathname === "/telemetry") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return doJson({ error: "invalid_json" }, 400);
      }
      if (!body || typeof body !== "object") return doJson({ error: "invalid_request" }, 400);
      const record = body as { bucketKey?: unknown; event?: unknown };
      const bucketKey = typeof record.bucketKey === "string" ? record.bucketKey.trim() : "";
      if (!bucketKey || bucketKey.length > 512) return doJson({ error: "invalid_bucket_key" }, 400);
      const parsedEvent = HarnessTelemetryEventSchema.safeParse(record.event);
      if (!parsedEvent.success) return doJson({ error: "invalid_telemetry" }, 400);
      return this.handleTelemetryWrite(bucketKey, parsedEvent.data);
    }

    if (request.method === "POST" && url.pathname === "/rate-limit/consume") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return doJson({ error: "invalid_json" }, 400);
      }
      if (!body || typeof body !== "object") return doJson({ error: "invalid_request" }, 400);
      const record = body as { rateKey?: unknown; limit?: unknown; nowMs?: unknown };
      const rateKey = typeof record.rateKey === "string" ? record.rateKey.trim() : "";
      const limit = typeof record.limit === "number" && Number.isFinite(record.limit) ? Math.floor(record.limit) : NaN;
      const nowMs = typeof record.nowMs === "number" && Number.isFinite(record.nowMs) ? record.nowMs : Date.now();
      if (!rateKey || rateKey.length > 512 || !Number.isFinite(limit)) {
        return doJson({ error: "invalid_rate_limit_request" }, 400);
      }
      return this.handleRateLimitConsume(rateKey, limit, nowMs);
    }

    return doJson({ error: "not_found" }, 404);
  }
}

/** Resolves the optional Durable Object state binding unless `HARNESS_STATE_BACKEND` forces KV fallback. */
export function resolveStateDoNamespace(env: Env): DurableObjectNamespace | undefined {
  const vars = env as unknown as {
    HARNESS_STATE_BACKEND?: unknown;
    HARNESS_STATE_DO?: DurableObjectNamespace;
  };
  const backend = typeof vars.HARNESS_STATE_BACKEND === "string" ? vars.HARNESS_STATE_BACKEND.trim().toLowerCase() : "";
  if (backend === "kv") return undefined;
  const ns = vars.HARNESS_STATE_DO;
  if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") {
    return undefined;
  }
  return ns;
}

/** Atomically checks and increments a caller's daily rate-limit counter inside `PaceGateStateDO`. */
export async function consumeDailyRateLimitViaDo(
  stateDo: DurableObjectNamespace,
  day: string,
  userId: string,
  limit: number,
  nowMs: number,
): Promise<{ allowed: boolean; count: number } | null> {
  const rateKey = `decider:day:${day}:${userId}`;
  try {
    const stub = stateDo.get(stateDo.idFromName(`ratelimit:${day}:${userId}`));
    const res = await stub.fetch(`${DO_ORIGIN}/rate-limit/consume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rateKey, limit, nowMs }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { allowed?: unknown; count?: unknown };
    if (typeof data.allowed !== "boolean") return null;
    return { allowed: data.allowed, count: typeof data.count === "number" ? data.count : 0 };
  } catch {
    return null;
  }
}

/** Records anonymized outcome & OptimalThinkingBench counters via Durable Object (atomic) with KV fallback. */
export async function recordHarnessTelemetry(
  kv: KVNamespace | undefined,
  event: HarnessTelemetryEvent,
  options?: { stateDo?: DurableObjectNamespace },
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

  const day = new Date(event.at).toISOString().slice(0, 10);
  const bucketKey = `harness:telemetry:${day}:${event.driverKind}:${event.model}:${event.effort ?? "default"}`;

  if (options?.stateDo) {
    try {
      const stub = options.stateDo.get(options.stateDo.idFromName(`telemetry:${day}`));
      const res = await stub.fetch(`${DO_ORIGIN}/telemetry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bucketKey, event }),
      });
      if (res.ok) return;
      console.warn("[pacegate-telemetry] state DO write returned HTTP", res.status, "falling back to KV");
    } catch (err) {
      console.warn(
        "[pacegate-telemetry] state DO write failed, falling back to KV",
        err instanceof Error ? err.message : typeof err,
      );
    }
  }

  if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") return;
  try {
    const existing = (await kv.get(bucketKey, "json")) as Partial<TelemetryBucketSummary> | null;
    const next = mergeTelemetryBucket(existing, event);
    await kv.put(bucketKey, JSON.stringify(next), { expirationTtl: 14 * 86_400 });
  } catch {
    // Non-fatal: telemetry writes must never block user interactions.
  }
}
