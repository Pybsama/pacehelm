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
import { recordHarnessTelemetry, resolveStateDoNamespace } from "./telemetry.ts";

export { PaceHelmStateDO, PaceHelmStateDO as PaceGateStateDO } from "./telemetry.ts";

export const PACEHELM_HMAC_TS_HEADER = "x-pacehelm-ts";
export const PACEHELM_HMAC_SIG_HEADER = "x-pacehelm-sig";
export const PACEHELM_SEAM_HEADER = "x-pacehelm-seam";
export const PACEHELM_HMAC_WINDOW_SEC = 300;

export const LEGACY_PACEGATE_HMAC_TS_HEADER = "x-pacegate-ts";
export const LEGACY_PACEGATE_HMAC_SIG_HEADER = "x-pacegate-sig";
export const LEGACY_PACEGATE_SEAM_HEADER = "x-pacegate-seam";

export const PACEHELM_CORS_ALLOW_METHODS = "GET, POST, OPTIONS";
export const PACEHELM_CORS_ALLOW_HEADERS: readonly string[] = [
  "authorization",
  "content-type",
  "x-harness-user-id",
  "x-harness-plan",
  PACEHELM_HMAC_TS_HEADER,
  PACEHELM_HMAC_SIG_HEADER,
  PACEHELM_SEAM_HEADER,
  LEGACY_PACEGATE_HMAC_TS_HEADER,
  LEGACY_PACEGATE_HMAC_SIG_HEADER,
  LEGACY_PACEGATE_SEAM_HEADER,
] as const;

const HMAC_HEX_SIG_RE = /^[0-9a-f]{64}$/;
const EPOCH_SEC_RE = /^\d{1,12}$/;
const HEADER_NAME_RE = /^[a-z0-9-]+$/i;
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

export interface PaceHelmCloudWorkerOptions {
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
  /** Explicit allowlist of exact origins permitted for CORS responses (`"*"` is ignored). */
  corsAllowedOrigins?: readonly string[];
  now?: () => number;
}

/** Normalizes caller plan tier to `"free" | "pro" | "pro_plus"`. */
export function normalizePlanTier(raw: string | null | undefined, fallback: PlanTier = "free"): PlanTier {
  const value = raw?.trim();
  if (value === "pro" || value === "pro_plus" || value === "free") return value;
  return fallback;
}

/** Builds the canonical UTF-8 string signed with HMAC-SHA256 (`HARNESS_HMAC_SECRET`). */
export function buildPaceHelmHmacCanonical(params: {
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

/** Signs gateway-to-worker requests using the frozen PaceHelm HMAC-SHA256 contract. */
export async function signPaceHelmGatewayHeaders(params: {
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
  const canonical = buildPaceHelmHmacCanonical({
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
    [PACEHELM_HMAC_TS_HEADER]: ts,
    [PACEHELM_HMAC_SIG_HEADER]: sig,
  };
}

function parseTrustedUserId(raw: string | null | undefined): string | null {
  const userId = raw?.trim() ?? "";
  if (!userId || userId.length > 128 || /[\r\n]/.test(userId)) return null;
  return userId;
}

function resolveTrustServiceBindingHeaders(env: Env, options?: PaceHelmCloudWorkerOptions): boolean {
  const override = readEnvStr(env, "HARNESS_TRUST_SERVICE_BINDING_HEADERS").toLowerCase();
  if (override === "0" || override === "false") return false;
  if (override === "1" || override === "true") return true;
  return options?.trustServiceBindingHeaders === true;
}

function collectConfiguredApiTokens(env: Env): string[] {
  const tokens: string[] = [];
  const single = readEnvStr(env, "PACEHELM_API_KEY");
  if (single) tokens.push(single);
  const multi = readEnvStr(env, "PACEHELM_API_TOKENS");
  if (multi) {
    for (const part of multi.split(",")) {
      const trimmed = part.trim();
      if (trimmed) tokens.push(trimmed);
    }
  }
  return tokens;
}

function hasAnyHmacHeader(headers: Headers): boolean {
  return (
    headers.has(PACEHELM_HMAC_TS_HEADER) ||
    headers.has(PACEHELM_HMAC_SIG_HEADER) ||
    headers.has(LEGACY_PACEGATE_HMAC_TS_HEADER) ||
    headers.has(LEGACY_PACEGATE_HMAC_SIG_HEADER)
  );
}

/** Extracts a matched primary or legacy HMAC header pair; rejects mixed or dual sets fail-closed. */
function extractHmacHeaderPair(headers: Headers): { ts: string; sig: string } | null {
  const hasHelm = headers.has(PACEHELM_HMAC_TS_HEADER) || headers.has(PACEHELM_HMAC_SIG_HEADER);
  const hasLegacy =
    headers.has(LEGACY_PACEGATE_HMAC_TS_HEADER) || headers.has(LEGACY_PACEGATE_HMAC_SIG_HEADER);
  if (hasHelm && hasLegacy) return null;
  if (hasHelm) {
    return {
      ts: headers.get(PACEHELM_HMAC_TS_HEADER)?.trim() ?? "",
      sig: headers.get(PACEHELM_HMAC_SIG_HEADER)?.trim() ?? "",
    };
  }
  if (hasLegacy) {
    return {
      ts: headers.get(LEGACY_PACEGATE_HMAC_TS_HEADER)?.trim() ?? "",
      sig: headers.get(LEGACY_PACEGATE_HMAC_SIG_HEADER)?.trim() ?? "",
    };
  }
  return null;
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
  const pair = extractHmacHeaderPair(request.headers);
  if (!pair) return null;
  if (!EPOCH_SEC_RE.test(pair.ts) || !HMAC_HEX_SIG_RE.test(pair.sig)) return null;
  const tsSec = Number(pair.ts);
  if (!Number.isSafeInteger(tsSec)) return null;
  const nowSec = Math.floor(nowMs / 1_000);
  if (Math.abs(nowSec - tsSec) > PACEHELM_HMAC_WINDOW_SEC) return null;

  const plan = normalizePlanTier(request.headers.get("x-harness-plan"), "free");
  const canonical = buildPaceHelmHmacCanonical({
    ts: pair.ts,
    method: request.method,
    pathname: url.pathname,
    userId,
    plan,
  });
  const expectedSig = await computeHmacSha256Hex(secret, canonical);
  if (!timingSafeEqualBytes(TEXT_ENCODER.encode(pair.sig), TEXT_ENCODER.encode(expectedSig))) {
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
  const plan = normalizePlanTier(readEnvStr(env, "PACEHELM_DEFAULT_PLAN"), "pro");
  return { userId, plan };
}

async function authenticateCaller(
  request: Request,
  url: URL,
  env: Env,
  options: PaceHelmCloudWorkerOptions | undefined,
  nowMs: number,
): Promise<DeciderCallerContext | null> {
  if (hasAnyHmacHeader(request.headers)) {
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

function buildPaceHelmCorsAllowHeaders(legacySeamHeader?: string): string {
  const headers = [...PACEHELM_CORS_ALLOW_HEADERS];
  const extra = legacySeamHeader?.trim().toLowerCase() ?? "";
  if (extra && HEADER_NAME_RE.test(extra) && !headers.includes(extra)) {
    headers.push(extra);
  }
  return headers.join(", ");
}

function resolveMatchedCorsOrigin(
  request: Request,
  env: Env,
  options?: PaceHelmCloudWorkerOptions,
): string | null {
  const origin = request.headers.get("origin")?.trim() ?? "";
  if (!origin) return null;
  const allowed = new Set<string>();
  for (const item of options?.corsAllowedOrigins ?? []) {
    const trimmed = item.trim();
    if (trimmed && trimmed !== "*") allowed.add(trimmed);
  }
  const envOrigins = readEnvStr(env, "PACEHELM_CORS_ALLOWED_ORIGINS");
  if (envOrigins) {
    for (const part of envOrigins.split(",")) {
      const trimmed = part.trim();
      if (trimmed && trimmed !== "*") allowed.add(trimmed);
    }
  }
  return allowed.has(origin) ? origin : null;
}

function handlePreflight(matchedOrigin: string | null, allowHeaders: string): Response {
  const headers = new Headers({
    "access-control-allow-methods": PACEHELM_CORS_ALLOW_METHODS,
    "access-control-allow-headers": allowHeaders,
    "access-control-max-age": "86400",
    "cache-control": "no-store",
  });
  if (matchedOrigin) {
    headers.set("access-control-allow-origin", matchedOrigin);
    headers.append("vary", "Origin");
  }
  return new Response(null, { status: 204, headers });
}

function applyCorsHeaders(response: Response, matchedOrigin: string | null, allowHeaders: string): Response {
  if (!matchedOrigin) return response;
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", matchedOrigin);
  headers.set("access-control-allow-headers", allowHeaders);
  headers.set("access-control-allow-methods", PACEHELM_CORS_ALLOW_METHODS);
  headers.append("vary", "Origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function dispatchAuthenticatedRoute(params: {
  request: Request;
  url: URL;
  env: Env;
  caller: DeciderCallerContext;
  kv: KVNamespace | undefined;
  nowMs: number;
  upstreamFetch: typeof fetch;
  defaultPolicy: HarnessPolicyBundle;
  enableLegacySystemOne: boolean;
  resolution: DeciderResolutionOptions;
}): Promise<Response> {
  const { request, url, env, caller, kv, nowMs, upstreamFetch, defaultPolicy, enableLegacySystemOne, resolution } =
    params;

  switch (`${request.method} ${url.pathname}`) {
    case "GET /v1/decider/capabilities":
      return enableLegacySystemOne
        ? handleCapabilities(env, false, resolution, nowMs)
        : jsonResponse({ error: "not_found" }, 404);
    case "GET /v1/harness/capabilities":
      return handleCapabilities(env, true, resolution, nowMs);
    case "GET /v1/harness/policy": {
      const policy = await loadActivePolicy(kv, nowMs, defaultPolicy);
      return jsonResponse({ ok: true, policy }, 200);
    }
    case "POST /v1/systemone":
      return enableLegacySystemOne
        ? handleLegacySystemOne(request, env, caller, upstreamFetch, nowMs, resolution)
        : jsonResponse({ error: "not_found" }, 404);
    case "POST /v1/harness/decide":
      return handleHarnessDecide(request, env, caller, upstreamFetch, nowMs, resolution);
    case "POST /v1/harness/telemetry":
      return handleHarnessTelemetry(request, env, caller, kv, nowMs);
    default:
      return jsonResponse({ error: "not_found" }, 404);
  }
}

/** Creates the configurable PaceHelm edge Worker router for decisions, hot policies, and telemetry. */
export function createPaceHelmCloudWorker(options?: PaceHelmCloudWorkerOptions) {
  const upstreamFetch = options?.upstreamFetch ?? fetch;
  const serviceName = options?.serviceName ?? "pacehelm-cloud";
  const defaultPolicy = options?.defaultPolicy ?? DEFAULT_HARNESS_POLICY;
  const enableLegacySystemOne = options?.enableLegacySystemOne === true;
  const getNow = options?.now ?? Date.now;
  const allowHeaders = buildPaceHelmCorsAllowHeaders(options?.legacySeamHeader);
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
      const matchedOrigin = resolveMatchedCorsOrigin(request, env, options);
      if (request.method === "OPTIONS") {
        return handlePreflight(matchedOrigin, allowHeaders);
      }

      const url = new URL(request.url);
      const nowMs = getNow();
      const kv = (env as unknown as { HARNESS_POLICY_KV?: KVNamespace }).HARNESS_POLICY_KV;

      if (request.method === "GET" && url.pathname === "/healthz") {
        const policy = await loadActivePolicy(kv, nowMs, defaultPolicy);
        const primary = resolveDeciderBackends(env, resolution)[0];
        return applyCorsHeaders(
          jsonResponse({
            ok: true,
            service: serviceName,
            policyVersion: policy.version,
            provider: primary?.provider ?? null,
            model: primary?.model ?? null,
          }),
          matchedOrigin,
          allowHeaders,
        );
      }

      const caller = await authenticateCaller(request, url, env, options, nowMs);
      if (!caller) {
        return applyCorsHeaders(jsonResponse({ error: "unauthorized_service_caller" }, 401), matchedOrigin, allowHeaders);
      }

      const response = await dispatchAuthenticatedRoute({
        request,
        url,
        env,
        caller,
        kv,
        nowMs,
        upstreamFetch,
        defaultPolicy,
        enableLegacySystemOne,
        resolution,
      });
      return applyCorsHeaders(response, matchedOrigin, allowHeaders);
    },
  };
}
