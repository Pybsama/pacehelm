import { z } from "zod";
import { redactSensitiveText } from "./contracts.ts";
import { ROUTING_STRATEGIES, type RoutingStrategy } from "./policy-schema.ts";
import { sanitizeChannelLabel } from "./route-scoring.ts";

export const ROUTE_SELECTION_SOURCES = ["user", "harness", "failover"] as const;
export type RouteSelectionSource = (typeof ROUTE_SELECTION_SOURCES)[number];

/** Sanitized execution metadata attached to a reply for transparent audit and evaluation. */
export const ExecutionTraceSummarySchema = z.strictObject({
  model: z.string().min(1).max(160),
  channelLabel: z.string().min(1).max(64).optional(),
  routeKey: z.string().min(1).max(256).optional(),
  decisionId: z.string().min(1).max(128).optional(),
  selectionSource: z.enum(ROUTE_SELECTION_SOURCES).optional(),
  strategy: z.enum(ROUTING_STRATEGIES).optional(),
  ttftMs: z.number().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  reason: z.string().max(160).optional(),
  readOnlyRetryable: z.boolean().optional(),
});
export type ExecutionTraceSummary = z.infer<typeof ExecutionTraceSummarySchema>;

export type ToolSideEffectClass = "read_only" | "write" | "external" | "unknown";

export interface ExecutedToolCallSummary {
  name: string;
  effect?: ToolSideEffectClass;
  mutated?: boolean;
}

export interface ReadOnlyRetryCheckInput {
  turnCompleted?: boolean;
  hasWorkspaceWrite?: boolean;
  hasWriteCommand?: boolean;
  hasExternalSideEffect?: boolean;
  toolCalls?: readonly ExecutedToolCallSummary[];
  readOnlyToolAllowlist?: readonly string[];
}

export const READ_ONLY_RETRY_BLOCK_REASONS = [
  "turn_not_completed",
  "workspace_write_detected",
  "write_command_detected",
  "external_side_effect_detected",
  "mutating_tool_call",
  "unknown_tool_side_effect",
] as const;
export type ReadOnlyRetryBlockReason = (typeof READ_ONLY_RETRY_BLOCK_REASONS)[number];

export interface ReadOnlyRetryEligibility {
  eligible: boolean;
  reasons: ReadOnlyRetryBlockReason[];
  blockingTools: string[];
}

export interface BuildExecutionTraceSummaryInput {
  model: string;
  channelLabel?: string;
  routeKey?: string;
  decisionId?: string;
  selectionSource?: RouteSelectionSource;
  strategy?: RoutingStrategy;
  ttftMs?: number;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reason?: string;
  readOnlyRetryable?: boolean;
  retryCheck?: ReadOnlyRetryCheckInput;
  forbiddenIdPrefixes?: readonly string[];
}

export const DEFAULT_FORBIDDEN_TRACE_ID_PREFIXES = [
  "sk-",
  "sk_",
  "rk_",
  "pg_",
  "tok_",
  "key_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "xoxb-",
  "xoxa-",
  "xoxp-",
  "xoxr-",
  "xoxs-",
  "bearer ",
] as const;

export interface SanitizeTraceIdOptions {
  maxLength?: number;
  forbiddenPrefixes?: readonly string[];
}

function hasControlCharsOrAt(text: string): boolean {
  if (text.includes("@")) return true;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || cp === 0x7f) return true;
  }
  return false;
}

function matchesForbiddenPrefix(lowerValue: string, prefixes?: readonly string[]): boolean {
  for (const prefix of DEFAULT_FORBIDDEN_TRACE_ID_PREFIXES) {
    if (lowerValue.startsWith(prefix)) return true;
  }
  if (!prefixes) return false;
  for (const prefix of prefixes) {
    const normalized = prefix.trim().toLowerCase();
    if (normalized && lowerValue.startsWith(normalized)) return true;
  }
  return false;
}

const TOKEN_BOUNDARY_CHARS = new Set([
  " ",
  "\t",
  "\n",
  "\r",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  "<",
  ">",
  "（",
  "）",
  "【",
  "】",
  "·",
  ",",
  ";",
  "=",
  ":",
  "/",
  "|",
  '"',
  "'",
]);

function normalizeTokenStripPrefixes(prefixes?: readonly string[]): string[] {
  const out: string[] = [];
  for (const prefix of DEFAULT_FORBIDDEN_TRACE_ID_PREFIXES) {
    const trimmed = prefix.trim().toLowerCase();
    if (trimmed && trimmed !== "bearer") out.push(trimmed);
  }
  for (const prefix of prefixes ?? []) {
    const trimmed = prefix.trim().toLowerCase();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function tokenHasForbiddenPrefix(lowerToken: string, prefixes: readonly string[]): boolean {
  for (const prefix of prefixes) {
    if (lowerToken.startsWith(prefix)) return true;
  }
  return false;
}

/** Removes tokens starting with reserved or secret-like prefixes in linear time. */
export function stripForbiddenPrefixTokens(text: string, prefixes?: readonly string[]): string {
  if (!text) return text;
  const activePrefixes = normalizeTokenStripPrefixes(prefixes);
  const chunks: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (TOKEN_BOUNDARY_CHARS.has(text[i]!)) {
      chunks.push(text[i]!);
      i += 1;
      continue;
    }
    const start = i;
    while (i < text.length && !TOKEN_BOUNDARY_CHARS.has(text[i]!)) {
      i += 1;
    }
    const token = text.slice(start, i);
    if (!tokenHasForbiddenPrefix(token.toLowerCase(), activePrefixes)) {
      chunks.push(token);
    }
  }
  return chunks.join("");
}

/** Rejects emails, control characters, redaction markers, and secret-like prefixes from trace identifiers. */
export function sanitizeTraceId(raw: string | undefined, options?: SanitizeTraceIdOptions): string | undefined {
  if (typeof raw !== "string" || hasControlCharsOrAt(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower.includes("[redacted") || matchesForbiddenPrefix(lower, options?.forbiddenPrefixes)) {
    return undefined;
  }
  if (lower.includes("::")) {
    for (const segment of lower.split("::")) {
      if (matchesForbiddenPrefix(segment.trim(), options?.forbiddenPrefixes)) {
        return undefined;
      }
    }
  }
  if (redactSensitiveText(trimmed) !== trimmed) {
    return undefined;
  }
  const rawMax = options?.maxLength;
  const maxLen = typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 128;
  return trimmed.slice(0, maxLen);
}

function normalizeNonNegNumber(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function normalizeNonNegInt(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

function classifyBlockingToolReason(
  call: ExecutedToolCallSummary,
  allowlist: ReadonlySet<string>,
): { reason: ReadOnlyRetryBlockReason; toolLabel: string } | null {
  const trimmedName = call.name.trim();
  const toolLabel = trimmedName || "unnamed_tool";
  if (call.mutated === true || call.effect === "write") {
    return { reason: "mutating_tool_call", toolLabel };
  }
  if (call.effect === "external") {
    return { reason: "external_side_effect_detected", toolLabel };
  }
  if (!trimmedName) {
    return { reason: "unknown_tool_side_effect", toolLabel };
  }
  if (call.effect === "read_only") {
    return null;
  }
  if (call.effect === undefined && allowlist.has(trimmedName.toLowerCase())) {
    return null;
  }
  return { reason: "unknown_tool_side_effect", toolLabel };
}

function recordBlockReason(
  reasons: ReadOnlyRetryBlockReason[],
  reasonSet: Set<ReadOnlyRetryBlockReason>,
  reason: ReadOnlyRetryBlockReason,
  blockingTools?: string[],
  toolSet?: Set<string>,
  toolName?: string,
): void {
  if (!reasonSet.has(reason)) {
    reasonSet.add(reason);
    reasons.push(reason);
  }
  const trimmedTool = toolName?.trim();
  if (trimmedTool && blockingTools && toolSet && !toolSet.has(trimmedTool)) {
    toolSet.add(trimmedTool);
    blockingTools.push(trimmedTool);
  }
}

/**
 * Pure server-side fail-closed guard determining whether a completed turn produced zero
 * workspace, command, or external side effects and can safely offer a branch retry.
 */
export function evaluateReadOnlyRetryEligibility(input: ReadOnlyRetryCheckInput): ReadOnlyRetryEligibility {
  const reasons: ReadOnlyRetryBlockReason[] = [];
  const blockingTools: string[] = [];
  const reasonSet = new Set<ReadOnlyRetryBlockReason>();
  const toolSet = new Set<string>();

  if (input.turnCompleted !== true) {
    recordBlockReason(reasons, reasonSet, "turn_not_completed");
  }
  if (input.hasWorkspaceWrite === true) {
    recordBlockReason(reasons, reasonSet, "workspace_write_detected");
  }
  if (input.hasWriteCommand === true) {
    recordBlockReason(reasons, reasonSet, "write_command_detected");
  }
  if (input.hasExternalSideEffect === true) {
    recordBlockReason(reasons, reasonSet, "external_side_effect_detected");
  }

  const allowlist = new Set(
    (input.readOnlyToolAllowlist ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean),
  );

  for (const call of input.toolCalls ?? []) {
    const blocked = classifyBlockingToolReason(call, allowlist);
    if (blocked) {
      recordBlockReason(reasons, reasonSet, blocked.reason, blockingTools, toolSet, blocked.toolLabel);
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    blockingTools,
  };
}

function resolveReadOnlyRetryable(input: BuildExecutionTraceSummaryInput): boolean | undefined {
  const checkEligible = input.retryCheck ? evaluateReadOnlyRetryEligibility(input.retryCheck).eligible : undefined;
  if (typeof input.readOnlyRetryable === "boolean" && checkEligible !== undefined) {
    return input.readOnlyRetryable && checkEligible;
  }
  if (checkEligible !== undefined) {
    return checkEligible;
  }
  return input.readOnlyRetryable;
}

/** Builds a redacted, schema-compliant ExecutionTraceSummary for message attachment and feedback. */
export function buildExecutionTraceSummary(input: BuildExecutionTraceSummaryInput): ExecutionTraceSummary {
  const model =
    redactSensitiveText(stripForbiddenPrefixTokens(input.model, input.forbiddenIdPrefixes)).trim().slice(0, 160) ||
    "unknown";
  const channelLabel = sanitizeChannelLabel(stripForbiddenPrefixTokens(input.channelLabel ?? "", input.forbiddenIdPrefixes), 64);
  const routeKey = sanitizeTraceId(input.routeKey, { maxLength: 256, forbiddenPrefixes: input.forbiddenIdPrefixes });
  const decisionId = sanitizeTraceId(input.decisionId, { maxLength: 128, forbiddenPrefixes: input.forbiddenIdPrefixes });
  const ttftMs = normalizeNonNegNumber(input.ttftMs);
  const durationMs = normalizeNonNegNumber(input.durationMs);
  const inputTokens = normalizeNonNegInt(input.inputTokens);
  const outputTokens = normalizeNonNegInt(input.outputTokens);
  const cachedInputTokens = normalizeNonNegInt(input.cachedInputTokens);
  const reason = sanitizeChannelLabel(stripForbiddenPrefixTokens(input.reason ?? "", input.forbiddenIdPrefixes), 160);
  const readOnlyRetryable = resolveReadOnlyRetryable(input);

  return {
    model,
    ...(channelLabel ? { channelLabel } : {}),
    ...(routeKey ? { routeKey } : {}),
    ...(decisionId ? { decisionId } : {}),
    ...(input.selectionSource ? { selectionSource: input.selectionSource } : {}),
    ...(input.strategy ? { strategy: input.strategy } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reason ? { reason } : {}),
    ...(readOnlyRetryable !== undefined ? { readOnlyRetryable } : {}),
  };
}

/** Shows the subtle execution trace footer only when managed routing, auto-routing, or failover applied. */
export function shouldShowExecutionTraceTag(input: {
  managedRoutingEnabled: boolean;
  selectionSource?: RouteSelectionSource;
  autoRouted?: boolean;
  failoverOccurred?: boolean;
}): boolean {
  return (
    input.managedRoutingEnabled ||
    input.autoRouted === true ||
    input.failoverOccurred === true ||
    input.selectionSource === "harness" ||
    input.selectionSource === "failover"
  );
}

/** Formats the reply execution pill label, appending sanitized channel only when duplicate model channels exist. */
export function formatExecutionTraceLabel(
  summary: Pick<ExecutionTraceSummary, "model" | "channelLabel">,
  options?: { hasDuplicateModelChannels?: boolean },
): string {
  const safeChannel =
    options?.hasDuplicateModelChannels === true ? sanitizeChannelLabel(summary.channelLabel, 40) : undefined;
  return safeChannel ? `${summary.model} · ${safeChannel}` : summary.model;
}
