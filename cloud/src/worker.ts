import { DEFAULT_HARNESS_POLICY } from "../../packages/shared/default-policy.ts";
import { HarnessTelemetryEventSchema, type HarnessPolicyBundle } from "../../packages/shared/policy-schema.ts";
import {
  handleCapabilities,
  handleHarnessDecide,
  handleLegacySystemOne,
  jsonResponse,
  MAX_DECIDER_BODY_BYTES,
  readBoundedText,
  readEnvStr,
  resolveDeciderBackends,
  type DeciderBackend,
  type DeciderCallerContext,
  type DeciderResolutionOptions,
  type PlanTier,
} from "./decider.ts";
import { loadActivePolicy } from "./policy.ts";
import { PaceGateStateDO, recordHarnessTelemetry, resolveStateDoNamespace } from "./telemetry.ts";

export { PaceGateStateDO };

export const PACEGATE_HMAC_TS_HEADER = "x-pacegate-ts";
export const PACEGATE_HMAC_SIG_HEADER = "x-pacegate-sig";
export const PACEGATE_HMAC_WINDOW_SEC = 300;

const HMAC_HEX_SIG_RE = /^[0-9a-f]{64}$/;
const EPOCH_SEC_RE = /^\d{1,12}$/;
const TEXT_ENCODER = new TextEncoder();

const TELEMETRY_PER_MINUTE_LIMITS: Record<PlanTier, number> = {
  free: 60,
  pro: 180,
  pro_plus: 360,
};
const telemetryMinuteCounters = new Map<string, { bucket: number; count: number }>();

export function resetTelemetryRateLimitsForTests(): void {
  telemetryMinuteCounters.clear();
}

function checkTelemetryRateLimit(
  caller: DeciderCallerContext,
  nowMs: number,
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const limit = TELEMETRY_PER_MINUTE_LIMITS[caller.plan] ?? TELEMETRY_PER_MINUTE_LIMITS.free;
  const bucket = Math.floor(nowMs / 60_000);
  if (telemetryMinuteCounters.size > 1_000) {
    for (const [key, entry] of telemetryMinuteCounters.entries()) {
      if (entry.bucket !== bucket) telemetryMinuteCounters.delete(key);
    }
  }
  const existing = telemetryMinuteCounters.get(caller.userId);
  const count = existing?.bucket === bucket ? existing.count : 0;
  if (count >= limit) {
    const retryAfterSec = Math.max(1, Math.ceil(((bucket + 1) * 60_000 - nowMs) / 1_000));
    return { allowed: false, retryAfterSec };
  }
  telemetryMinuteCounters.set(caller.userId, { bucket, count: count + 1 });
  return { allowed: true };
}

async function handleHarnessTelemetry(
  request: Request,
  env: Env,
  caller: DeciderCallerContext,
  kv: KVNamespace | undefined,
  nowMs: number,
): Promise<Response> {
  const rl = checkTelemetryRateLimit(caller, nowMs);
  if (!rl.allowed) {
    return jsonResponse(
      { error: "telemetry_rate_limited", retryAfterSec: rl.retryAfterSec },
      429,
      { "retry-after": String(rl.retryAfterSec) },
    );
  }
  const bodyText = await readBoundedText(request, MAX_DECIDER_BODY_BYTES).catch(() => null);
  if (bodyText === null) return jsonResponse({ error: "request_too_large" }, 413);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(bodyText);
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }
  const parsed = HarnessTelemetryEventSchema.safeParse(parsedJson);
  if (!parsed.success) return jsonResponse({ error: "invalid_telemetry" }, 400);
  await recordHarnessTelemetry(kv, parsed.data, { stateDo: resolveStateDoNamespace(env), nowMs });
  return jsonResponse({ ok: true }, 202);
}

export interface PaceGateCloudWorkerOptions {
  upstreamFetch?: typeof fetch;
  serviceName?: string;
  defaultPolicy?: HarnessPolicyBundle;
  defaultWorkersAiModel?: string;
  enableLegacySystemOne?: boolean;
  legacySeamHeader?: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  extraBackends?: (env: Env) => DeciderBackend[];
  /** Explicit opt-in for private Service Binding deployments during HMAC rollout. Default is `false` (fail-closed). */
  trustServiceBindingHeaders?: boolean;
  now?: () => number;
}

/** Normalizes caller plan tier to `"free" | "pro" | "pro_plus"`. */
export function normalizePlanTier(raw: string | null | undefined, fallback: PlanTier = "free"): PlanTier {
  const value = raw?.trim();
  if (value === "pro" || value === "pro_plus" || value === "free") return value;
  return fallback;
}

/** Builds the canonical UTF-8 string signed with HMAC-SHA256 (`HARNESS_HMAC_SECRET`). */
export function buildPaceGateHmacCanonical(params: {
  ts: string;
  method: string;
  pathname: string;
  userId: string;
  plan: PlanTier;
}): string {
  return `${params.ts}\n${params.method.toUpperCase()}\n${params.pathname}\n${params.userId}\n${params.plan}`;
}

function bytesToLowerHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(value));
  return new Uint8Array(digest);
}

/** Computes lowercase 64-char hex HMAC-SHA256 using Web Crypto (Workers & Node compatible). */
export async function computeHmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, TEXT_ENCODER.encode(message));
  return bytesToLowerHex(new Uint8Array(sig));
}

/** Signs gateway-to-worker requests using the frozen PaceGate HMAC-SHA256 contract. */
export async function signPaceGateGatewayHeaders(params: {
  secret: string;
  method: string;
  pathname: string;
  userId: string;
  plan?: PlanTier;
  nowMs?: number;
}): Promise<Record<string, string>> {
  const userId = params.userId.trim();
  const plan = normalizePlanTier(params.plan, "free");
  const ts = String(Math.floor((params.nowMs ?? Date.now()) / 1_000));
  const canonical = buildPaceGateHmacCanonical({
    ts,
    method: params.method,
    pathname: params.pathname,
    userId,
    plan,
  });
  const sig = await computeHmacSha256Hex(params.secret, canonical);
  return {
    "x-harness-user-id": userId,
    "x-harness-plan": plan,
    [PACEGATE_HMAC_TS_HEADER]: ts,
    [PACEGATE_HMAC_SIG_HEADER]: sig,
  };
}

function parseTrustedUserId(raw: string | null | undefined): string | null {
  const userId = raw?.trim() ?? "";
  if (!userId || userId.length > 128 || /[\r\n]/.test(userId)) return null;
  return userId;
}

function resolveTrustServiceBindingHeaders(env: Env, options?: PaceGateCloudWorkerOptions): boolean {
  const override = readEnvStr(env, "HARNESS_TRUST_SERVICE_BINDING_HEADERS").toLowerCase();
  if (override === "0" || override === "false") return false;
  if (override === "1" || override === "true") return true;
  return options?.trustServiceBindingHeaders === true;
}

function collectConfiguredApiTokens(env: Env): string[] {
  const tokens: string[] = [];
  const single = readEnvStr(env, "PACEGATE_API_KEY");
  if (single) tokens.push(single);
  const multi = readEnvStr(env, "PACEGATE_API_TOKENS");
  if (multi) {
    for (const part of multi.split(",")) {
      const trimmed = part.trim();
      if (trimmed) tokens.push(trimmed);
    }
  }
  return tokens;
}

async function verifyHmacCaller(
  request: Request,
  url: URL,
  env: Env,
  nowMs: number,
): Promise<DeciderCallerContext | null> {
  const secret = readEnvStr(env, "HARNESS_HMAC_SECRET");
  if (!secret) return null;
  const userId = parseTrustedUserId(request.headers.get("x-harness-user-id"));
  if (!userId) return null;
  const ts = request.headers.get(PACEGATE_HMAC_TS_HEADER)?.trim() ?? "";
  const sig = request.headers.get(PACEGATE_HMAC_SIG_HEADER)?.trim() ?? "";
  if (!EPOCH_SEC_RE.test(ts) || !HMAC_HEX_SIG_RE.test(sig)) return null;
  const tsSec = Number(ts);
  if (!Number.isSafeInteger(tsSec)) return null;
  const nowSec = Math.floor(nowMs / 1_000);
  if (Math.abs(nowSec - tsSec) > PACEGATE_HMAC_WINDOW_SEC) return null;

  const plan = normalizePlanTier(request.headers.get("x-harness-plan"), "free");
  const canonical = buildPaceGateHmacCanonical({
    ts,
    method: request.method,
    pathname: url.pathname,
    userId,
    plan,
  });
  const expectedSig = await computeHmacSha256Hex(secret, canonical);
  if (!timingSafeEqualBytes(TEXT_ENCODER.encode(sig), TEXT_ENCODER.encode(expectedSig))) {
    return null;
  }
  return { userId, plan };
}

async function verifyBearerCaller(
  authorizationHeader: string,
  env: Env,
): Promise<DeciderCallerContext | null> {
  const token = authorizationHeader.slice(7).trim();
  if (!token) return null;
  const configuredTokens = collectConfiguredApiTokens(env);
  if (configuredTokens.length === 0) return null;
  const tokenDigest = await sha256Bytes(token);
  let matched = false;
  for (const configured of configuredTokens) {
    const candidateDigest = await sha256Bytes(configured);
    if (timingSafeEqualBytes(tokenDigest, candidateDigest)) {
      matched = true;
    }
  }
  if (!matched) return null;
  const userId = `tok_${bytesToLowerHex(tokenDigest).slice(0, 16)}`;
  const plan = normalizePlanTier(readEnvStr(env, "PACEGATE_DEFAULT_PLAN"), "pro");
  return { userId, plan };
}

async function authenticateCaller(
  request: Request,
  url: URL,
  env: Env,
  options: PaceGateCloudWorkerOptions | undefined,
  nowMs: number,
): Promise<DeciderCallerContext | null> {
  const hasHmacHeaders =
    request.headers.has(PACEGATE_HMAC_SIG_HEADER) || request.headers.has(PACEGATE_HMAC_TS_HEADER);
  if (hasHmacHeaders) {
    return verifyHmacCaller(request, url, env, nowMs);
  }

  const authHeader = request.headers.get("authorization");
  if (authHeader && /^bearer\s+/i.test(authHeader)) {
    return verifyBearerCaller(authHeader, env);
  }

  if (resolveTrustServiceBindingHeaders(env, options)) {
    const userId = parseTrustedUserId(request.headers.get("x-harness-user-id"));
    if (!userId) return null;
    const plan = normalizePlanTier(request.headers.get("x-harness-plan"), "free");
    return { userId, plan };
  }

  return null;
}

/** Creates the configurable PaceGate edge Worker router for decisions, hot policies, and telemetry. */
export function createPaceGateCloudWorker(options?: PaceGateCloudWorkerOptions) {
  const upstreamFetch = options?.upstreamFetch ?? fetch;
  const serviceName = options?.serviceName ?? "pacegate-cloud";
  const defaultPolicy = options?.defaultPolicy ?? DEFAULT_HARNESS_POLICY;
  const getNow = options?.now ?? Date.now;
  const resolution: DeciderResolutionOptions = {
    defaultPolicy,
    defaultWorkersAiModel: options?.defaultWorkersAiModel,
    extraBackends: options?.extraBackends,
    fallbackProvider: options?.fallbackProvider,
    fallbackModel: options?.fallbackModel,
    legacySeamHeader: options?.legacySeamHeader,
  };

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const nowMs = getNow();
      const kv = (env as unknown as { HARNESS_POLICY_KV?: KVNamespace }).HARNESS_POLICY_KV;

      if (request.method === "GET" && url.pathname === "/healthz") {
        const policy = await loadActivePolicy(kv, nowMs, defaultPolicy);
        const primary = resolveDeciderBackends(env, resolution)[0];
        return jsonResponse({
          ok: true,
          service: serviceName,
          policyVersion: policy.version,
          provider: primary?.provider ?? null,
          model: primary?.model ?? null,
        });
      }

      const caller = await authenticateCaller(request, url, env, options, nowMs);
      if (!caller) {
        return jsonResponse({ error: "unauthorized_service_caller" }, 401);
      }

      if (request.method === "GET" && url.pathname === "/v1/decider/capabilities") {
        if (!options?.enableLegacySystemOne) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        return handleCapabilities(env, false, resolution, nowMs);
      }

      if (request.method === "GET" && url.pathname === "/v1/harness/capabilities") {
        return handleCapabilities(env, true, resolution, nowMs);
      }

      if (request.method === "GET" && url.pathname === "/v1/harness/policy") {
        const policy = await loadActivePolicy(kv, nowMs, defaultPolicy);
        return jsonResponse({ ok: true, policy }, 200);
      }

      if (request.method === "POST" && url.pathname === "/v1/systemone") {
        if (!options?.enableLegacySystemOne) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        return handleLegacySystemOne(request, env, caller, upstreamFetch, nowMs, resolution);
      }

      if (request.method === "POST" && url.pathname === "/v1/harness/decide") {
        return handleHarnessDecide(request, env, caller, upstreamFetch, nowMs, resolution);
      }

      if (request.method === "POST" && url.pathname === "/v1/harness/telemetry") {
        return handleHarnessTelemetry(request, env, caller, kv, nowMs);
      }

      return jsonResponse({ error: "not_found" }, 404);
    },
  };
}
