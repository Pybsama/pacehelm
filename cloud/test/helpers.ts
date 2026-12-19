import { PaceGateStateDO } from "../src/telemetry.ts";

export const POLICIES_NONE: Record<string, string> = {};

export function mockKvStore(initial: Record<string, string>): KVNamespace & {
  getCalls: string[];
  putCalls: Array<{ key: string; value: string }>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  const getCalls: string[] = [];
  const putCalls: Array<{ key: string; value: string }> = [];
  return {
    getCalls,
    putCalls,
    get: async (key: string, type?: string) => {
      getCalls.push(key);
      const val = map.get(key) ?? null;
      if (val === null) return null;
      if (type === "json") return JSON.parse(val);
      return val;
    },
    put: async (key: string, value: string) => {
      const str = String(value);
      putCalls.push({ key, value: str });
      map.set(key, str);
    },
  } as unknown as KVNamespace & {
    getCalls: string[];
    putCalls: Array<{ key: string; value: string }>;
  };
}

function createFakeSqlStorage() {
  const telemetry = new Map<string, Record<string, SqlStorageValue>>();
  const rateLimits = new Map<string, { count: number; updated_at: number }>();

  const exec = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) => {
    const sql = query.replace(/\s+/g, " ").trim();
    let rows: T[] = [];

    if (sql.startsWith("CREATE TABLE IF NOT EXISTS")) {
      rows = [];
    } else if (sql.startsWith("INSERT INTO telemetry_buckets")) {
      const [
        bucketKey,
        completed,
        passed,
        accepted,
        rework,
        stopped,
        abandoned,
        failed,
        infraFailed,
        overthinking,
        underthinking,
        durationMs,
        cascaded,
        cascadeSucceeded,
        cascadeAwaitingAcceptance,
        updatedAt,
      ] = bindings as [string, ...number[]];
      const prev = telemetry.get(bucketKey);
      const next: Record<string, SqlStorageValue> = {
        total: Number(prev?.total ?? 0) + 1,
        completed: Number(prev?.completed ?? 0) + Number(completed ?? 0),
        passed: Number(prev?.passed ?? 0) + Number(passed ?? 0),
        accepted: Number(prev?.accepted ?? 0) + Number(accepted ?? 0),
        rework: Number(prev?.rework ?? 0) + Number(rework ?? 0),
        stopped: Number(prev?.stopped ?? 0) + Number(stopped ?? 0),
        abandoned: Number(prev?.abandoned ?? 0) + Number(abandoned ?? 0),
        failed: Number(prev?.failed ?? 0) + Number(failed ?? 0),
        infra_failed: Number(prev?.infra_failed ?? 0) + Number(infraFailed ?? 0),
        overthinking: Number(prev?.overthinking ?? 0) + Number(overthinking ?? 0),
        underthinking: Number(prev?.underthinking ?? 0) + Number(underthinking ?? 0),
        total_duration_ms: Number(prev?.total_duration_ms ?? 0) + Number(durationMs ?? 0),
        cascaded: Number(prev?.cascaded ?? 0) + Number(cascaded ?? 0),
        cascade_succeeded: Number(prev?.cascade_succeeded ?? 0) + Number(cascadeSucceeded ?? 0),
        cascade_awaiting_acceptance:
          Number(prev?.cascade_awaiting_acceptance ?? 0) + Number(cascadeAwaitingAcceptance ?? 0),
        updated_at: Number(updatedAt ?? 0),
      };
      telemetry.set(bucketKey, next);
    } else if (sql.includes("FROM telemetry_buckets WHERE bucket_key = ?")) {
      const row = telemetry.get(String(bindings[0]));
      if (row) rows = [{ ...row } as unknown as T];
    } else if (sql.startsWith("DELETE FROM telemetry_buckets WHERE updated_at <= ?")) {
      const cutoff = Number(bindings[0]);
      for (const [k, row] of telemetry.entries()) {
        if (Number(row.updated_at ?? 0) <= cutoff) telemetry.delete(k);
      }
    } else if (sql.startsWith("DELETE FROM daily_rate_limits WHERE updated_at <= ?")) {
      const cutoff = Number(bindings[0]);
      for (const [k, row] of rateLimits.entries()) {
        if (Number(row.updated_at ?? 0) <= cutoff) rateLimits.delete(k);
      }
    } else if (sql.startsWith("SELECT MIN(updated_at) AS min_at FROM telemetry_buckets")) {
      let minAt: number | null = null;
      for (const row of telemetry.values()) {
        const at = Number(row.updated_at);
        if (Number.isFinite(at) && (minAt === null || at < minAt)) minAt = at;
      }
      rows = [{ min_at: minAt } as unknown as T];
    } else if (sql.startsWith("SELECT MIN(updated_at) AS min_at FROM daily_rate_limits")) {
      let minAt: number | null = null;
      for (const row of rateLimits.values()) {
        const at = Number(row.updated_at);
        if (Number.isFinite(at) && (minAt === null || at < minAt)) minAt = at;
      }
      rows = [{ min_at: minAt } as unknown as T];
    } else if (sql.startsWith("SELECT count FROM daily_rate_limits WHERE rate_key = ?")) {
      const row = rateLimits.get(String(bindings[0]));
      if (row) rows = [{ count: row.count } as unknown as T];
    } else if (sql.startsWith("INSERT INTO daily_rate_limits")) {
      const [rateKey, count, updatedAt] = bindings as [string, number, number];
      rateLimits.set(rateKey, { count, updated_at: updatedAt });
    } else {
      throw new Error(`Unsupported mock SQL query: ${sql}`);
    }

    return {
      toArray: () => rows,
      one: () => rows[0],
    };
  };

  return { exec };
}

export function mockStateDoNamespace(): {
  namespace: DurableObjectNamespace;
  getTelemetryBucket: (day: string, bucketKey: string) => Promise<Record<string, unknown> | null>;
  getScheduledAlarm: (name: string) => number | null;
  triggerAlarm: (name: string) => Promise<void>;
} {
  const instances = new Map<string, PaceGateStateDO>();
  const alarms = new Map<string, number | null>();
  const getOrCreate = (name: string): PaceGateStateDO => {
    const existing = instances.get(name);
    if (existing) return existing;
    const sql = createFakeSqlStorage();
    const state = {
      storage: {
        sql,
        transactionSync: <T>(closure: () => T): T => closure(),
        getAlarm: async () => alarms.get(name) ?? null,
        setAlarm: async (scheduledTime: number | Date) => {
          alarms.set(name, scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime);
        },
      },
    } as unknown as DurableObjectState;
    const inst = new PaceGateStateDO(state);
    instances.set(name, inst);
    return inst;
  };

  const namespace = {
    idFromName: (name: string) => ({ toString: () => name, name }) as unknown as DurableObjectId,
    get: (id: DurableObjectId) => {
      const inst = getOrCreate(id.toString());
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => inst.fetch(new Request(input, init)),
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;

  return {
    namespace,
    getTelemetryBucket: async (day: string, bucketKey: string) => {
      const inst = getOrCreate(`telemetry:${day}`);
      const res = await inst.fetch(
        new Request(`https://pacegate-state-do/telemetry?key=${encodeURIComponent(bucketKey)}`),
      );
      if (!res.ok) return null;
      const body = (await res.json()) as { bucket?: Record<string, unknown> };
      return body.bucket ?? null;
    },
    getScheduledAlarm: (name: string) => alarms.get(name) ?? null,
    triggerAlarm: async (name: string) => {
      const inst = getOrCreate(name);
      alarms.delete(name);
      await inst.alarm();
    },
  };
}
