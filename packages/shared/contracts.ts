import { z } from "zod";
import type { ExecutionTraceSummary, RouteSelectionSource } from "./execution-trace.ts";
import type { InstanceLocalUsageSnapshot } from "./local-usage.ts";
import type { ManagedRoutingStateView } from "./managed-routing.ts";
import type {
  AutoRouteDecision,
  ExecutionKind,
  ModelTier,
  RoutingStrategy,
  TaskDifficulty,
  TaskDifficultyProbs,
  TurnExecutionPolicy,
  VerificationTier,
} from "./policy-schema.ts";

export {
  AutoRouteDecisionSchema,
  CASCADE_SOURCE_TIERS,
  CascadePolicySchema,
  DEFAULT_CASCADE_POLICY,
  DifficultyEffortRuleSchema,
  EFFORT_LEVELS,
  EXECUTION_KINDS,
  EngineGuardrailSchema,
  FAILURE_KINDS,
  HarnessPolicyBundleSchema,
  HarnessTelemetryEventSchema,
  MODEL_TIERS,
  ModelTierProfileSchema,
  ROUTING_STRATEGIES,
  TASK_DIFFICULTIES,
  THINKING_BALANCES,
  TurnExecutionPolicySchema,
  VERIFICATION_TIERS,
  VerificationPolicySchema,
  resolveCascadePolicy,
} from "./policy-schema.ts";
export type {
  AutoRouteDecision,
  CascadePolicy,
  CascadeSourceTier,
  DifficultyEffortRule,
  EngineGuardrail,
  ExecutionKind,
  FailureKind,
  HarnessEffortLevel,
  HarnessPolicyBundle,
  HarnessTelemetryEvent,
  ModelTier,
  ModelTierProfile,
  RoutingStrategy,
  TaskDifficulty,
  TaskDifficultyProbs,
  ThinkingBalance,
  TurnExecutionPolicy,
  VerificationPolicy,
  VerificationTier,
} from "./policy-schema.ts";

export type PaceHelmPolicyBundle = import("./policy-schema.ts").HarnessPolicyBundle;
export type PaceHelmTurnExecutionPolicy = TurnExecutionPolicy;
export type PaceHelmTelemetryEvent = import("./policy-schema.ts").HarnessTelemetryEvent;

export const LIFECYCLE_PHASES = [
  "direct",
  "clarifying",
  "executing_isolated",
  "verifying",
  "awaiting_fix",
  "awaiting_acceptance",
] as const;
export type LifecyclePhase = (typeof LIFECYCLE_PHASES)[number];

export const INTENT_CLARITIES = ["clear_small", "clear_actionable", "ambiguous_needs_plan"] as const;
export type IntentClarity = (typeof INTENT_CLARITIES)[number];

export const JUDGE_LAYERS = ["layer0", "layer1a_edge", "layer1b_local", "layer2_harness"] as const;
export type JudgeLayer = (typeof JUDGE_LAYERS)[number];

export interface SessionLifecycleToggles {
  enabled: boolean;
  clarify: boolean;
  isolatedExec: boolean;
  verify: boolean;
  warmCompact: boolean;
  autoFresh: boolean;
  autoRoute: boolean;
}

export const DEFAULT_LIFECYCLE_TOGGLES: SessionLifecycleToggles = {
  enabled: true,
  clarify: true,
  isolatedExec: true,
  verify: true,
  warmCompact: true,
  autoFresh: true,
  autoRoute: true,
};

export interface LifecycleThresholds {
  clarifyMinConfidence: number;
  planConfirmMinConfidence: number;
  topicShiftMinConfidence: number;
  warmCompactMinPct: number;
  warmCompactMinTurns: number;
  isolatedMinClarifyingRounds: number;
  isolatedMinTurns: number;
  isolatedMinContextPct: number;
  phaseCompleteMinConfidence: number;
  difficultyMinConfidence: number;
}

export const DEFAULT_LIFECYCLE_THRESHOLDS: LifecycleThresholds = {
  clarifyMinConfidence: 0.65,
  planConfirmMinConfidence: 0.65,
  topicShiftMinConfidence: 0.85,
  warmCompactMinPct: 35,
  warmCompactMinTurns: 6,
  isolatedMinClarifyingRounds: 2,
  isolatedMinTurns: 2,
  isolatedMinContextPct: 15,
  phaseCompleteMinConfidence: 0.75,
  difficultyMinConfidence: 0.5,
};

export interface SessionLifecycleDecision {
  at: number;
  layer: JudgeLayer;
  provider: string;
  model?: string;
  latencyMs: number;
  intentClarity: IntentClarity;
  clarityP: number;
  topicShiftP: number;
  planConfirmedP?: number;
  needsIsolatedExecP?: number;
  taskDifficulty?: TaskDifficulty;
  taskDifficultyP?: number;
  taskDifficultyProbs?: TaskDifficultyProbs;
  executionKind?: ExecutionKind;
  executionKindP?: number;
  verificationTier?: VerificationTier;
  verificationTierP?: number;
  policyVersion?: string;
  autoRoute?: AutoRouteDecision;
  clarifyAction?: "continue_clarifying" | "confirm_and_execute" | "exit_to_direct";
  clarifyContinueP?: number;
  clarifyExitP?: number;
  phaseCompletedP?: number;
  action:
    | "passthrough"
    | "enter_clarifying"
    | "stay_clarifying"
    | "spawn_isolated"
    | "resume_isolated"
    | "enter_verifying"
    | "verify_rework"
    | "cascade_escalate"
    | "audit_degraded"
    | "await_acceptance"
    | "accept_and_close"
    | "manual_verify"
    | "exit_clarifying_direct"
    | "auto_fresh"
    | "warm_compact";
  circuitBroken?: boolean;
}

export type IsolatedTaskStatus =
  | "running"
  | "verifying"
  | "awaiting_acceptance"
  | "awaiting_fix"
  | "completed"
  | "stopped"
  | "abandoned";

export interface VerificationCheckItem {
  id: string;
  label: string;
  category: "artifact" | "syntax" | "runtime" | "requirement" | "role_flow" | "viewport";
  status: "pass" | "fail" | "warn" | "skipped";
  detail?: string;
}

export type VerificationVerdict = "pass" | "fail" | "degraded";

export type VerificationDegradedReason =
  | "auditor_unavailable"
  | "auditor_timeout"
  | "auditor_error"
  | "auditor_malformed";

export interface VerificationReport {
  tier: VerificationTier;
  verdict: VerificationVerdict;
  degradedReason?: VerificationDegradedReason;
  round: number;
  maxAutoFixRounds: number;
  auditorProvider: string;
  auditorModel?: string;
  summary: string;
  checks: VerificationCheckItem[];
  gaps: string[];
  evaluatedAt: number;
}

export interface ClarifyingPlanAnchor {
  userRequirements: string[];
  planText: string;
  acceptanceCriteria?: string[];
  savedAtTurn: number;
  updatedAt: number;
}

export interface CascadeHopRecord {
  hop: number;
  fromModel: string;
  fromTier: ModelTier;
  toModel: string;
  toTier: ModelTier;
  reason: string;
  failedChecks: number;
  at: number;
}

export interface IsolatedTaskCardState {
  mainThreadId: string;
  workerThreadId: string;
  brief: string;
  triggerText?: string;
  executionKind?: ExecutionKind;
  startedAt?: number;
  status: IsolatedTaskStatus;
  checklist?: string | null;
  recentSteps: string[];
  blockerSummary?: string;
  summary?: string;
  verificationTier?: VerificationTier;
  verificationRound?: number;
  verificationReport?: VerificationReport | null;
  acceptanceCriteria?: string[];
  routeModel?: string;
  routeEffort?: string;
  routeTier?: string;
  routeInstanceId?: string;
  cascadeHops?: number;
  cascadedFromModel?: string;
  cascadedFromTier?: ModelTier;
  cascadeReason?: string;
  cascadeHistory?: ReadonlyArray<CascadeHopRecord>;
  taskDifficulty?: TaskDifficulty;
  taskDifficultyP?: number;
  taskDifficultyProbs?: TaskDifficultyProbs;
  updatedAt: number;
}

export interface AutoFreshBannerMeta {
  threadId: string;
  dividerMessageId: string;
  originalUserText: string;
  priorSummary: string;
  createdAt: number;
  undone?: boolean;
}

export interface ThreadLifecycleSnapshot {
  threadId: string;
  phase: LifecyclePhase;
  clarifyingRounds: number;
  turnsSinceFreshOrCompact: number;
  lastDecision?: SessionLifecycleDecision;
  isolatedTask?: IsolatedTaskCardState | null;
  autoFresh?: AutoFreshBannerMeta | null;
  planAnchor?: ClarifyingPlanAnchor | null;
  abandonedTriggerTexts?: string[];
  lastTurnPolicy?: TurnExecutionPolicy;
}

export interface SessionLifecycleMetrics {
  clarifySkippedCount: number;
  clarifyTotalCount: number;
  autoFreshUndoneCount: number;
  autoFreshTotalCount: number;
  isolatedSuccessCount: number;
  isolatedResumedCount: number;
  isolatedTotalCount: number;
  isolatedCascadeCount?: number;
  isolatedCascadeSuccessCount?: number;
  verifyCheckpointPassCount?: number;
  verifyFullSignoffPassCount?: number;
  verifyAuditDegradedCount?: number;
  verifyAutoReworkCount?: number;
  verifyUserAcceptedCount?: number;
  verifyUserReworkCount?: number;
}

export const EMPTY_LIFECYCLE_METRICS: SessionLifecycleMetrics = {
  clarifySkippedCount: 0,
  clarifyTotalCount: 0,
  autoFreshUndoneCount: 0,
  autoFreshTotalCount: 0,
  isolatedSuccessCount: 0,
  isolatedResumedCount: 0,
  isolatedTotalCount: 0,
  isolatedCascadeCount: 0,
  isolatedCascadeSuccessCount: 0,
  verifyCheckpointPassCount: 0,
  verifyFullSignoffPassCount: 0,
  verifyAuditDegradedCount: 0,
  verifyAutoReworkCount: 0,
  verifyUserAcceptedCount: 0,
  verifyUserReworkCount: 0,
};

export interface HarnessCatalogModel {
  id: string;
  label?: string;
  provider?: string;
  tier?: ModelTier;
  custom?: boolean;
  contextWindow?: number;
  effortLevels?: readonly string[];
  variants?: ReadonlyArray<{ id: string; label?: string }>;
}

export type PaceHelmCatalogModel = HarnessCatalogModel;

export interface HarnessThreadRuntimeContext {
  driverKind: string;
  instanceId?: string;
  model: string;
  tierHint?: ModelTier;
  effort?: string;
  variant?: string;
  pinnedEffort?: boolean;
  pinnedModel?: boolean;
  threadPinnedModel?: boolean;
  approvalMode?: string;
  place: string;
  contextTokens?: number;
  windowTokens?: number;
  contextPct: number | null;
  cacheStats?: { input?: number; cachedInput?: number; output?: number };
  offeredEffortLevels?: readonly string[];
  offeredVariants?: readonly string[];
  supportsModelVariants?: boolean;
  catalogModels?: readonly HarnessCatalogModel[];
}

export type PaceHelmThreadRuntimeContext = HarnessThreadRuntimeContext;

export interface RetryModelSelection {
  instanceId: string;
  model: string;
  variant?: string;
  effort?: string;
}

export interface RetryReadOnlyReplyInput {
  botId: string;
  threadId: string;
  messageId: string;
  modelSelection: RetryModelSelection;
  routeKey?: string;
  auth: unknown;
}

export type RetryReadOnlyReplyErrorStatus = 400 | 404 | 409;

export type RetryReadOnlyReplyResult =
  | { ok: true; parentId: string | null; messageId: string; retryMessageId?: string; branchCreated: true }
  | {
      ok: false;
      status: RetryReadOnlyReplyErrorStatus;
      error: string;
      code?: string;
      reasons?: readonly string[];
      blockingTools?: readonly string[];
    };

/**
 * Clean, minimal boundary contract every host runtime (desktop, server, CLI, or mobile)
 * implements once so PaceHelm stays decoupled and independently upgradeable.
 */
export interface HarnessHostAdapter {
  getAuthContext(): {
    gatewayBaseUrl: string | null;
    controlPlaneUrl: string | null;
    userToken: string | null;
    appVersion?: string;
  };
  getThreadContext(botId: string, threadId: string): HarnessThreadRuntimeContext;
  getRecentExchanges(threadId: string): Array<{ role: "user" | "assistant"; text: string }>;
  getMessageExecution?(botId: string, threadId: string, messageId: string): ExecutionTraceSummary | undefined;
  retryReadOnlyReply?(input: RetryReadOnlyReplyInput): Promise<RetryReadOnlyReplyResult>;
  getManagedRoutingConfig?(botId: string, threadId?: string): ManagedRoutingStateView | null | undefined;
  getLocalUsageSnapshots?(
    instanceId?: string,
  ): readonly InstanceLocalUsageSnapshot[] | Promise<readonly InstanceLocalUsageSnapshot[]>;
  canReadLocalUsage?(auth: unknown): boolean;
  forbiddenEvalIdPrefixes?: readonly string[];
  hasWorkspaceDiff(botId: string, threadId: string): boolean;
  getWorkspaceDir?(botId: string, threadId: string): string | undefined;
  isWorkerAlive?(botId: string, workerThreadId: string): boolean;
  hasWorkerTask?(botId: string, workerThreadId: string): boolean;
  runIndependentAudit?(input: {
    botId: string;
    threadId: string;
    prompt: string;
    timeoutMs: number;
  }): Promise<{ text: string; provider: string; model?: string } | null>;
  filterCascadeCandidates?(input: {
    botId: string;
    threadId: string;
    instanceId?: string;
    currentModel: string;
    candidates: readonly HarnessCatalogModel[];
  }): readonly HarnessCatalogModel[] | Promise<readonly HarnessCatalogModel[]>;
  startFresh(botId: string, threadId: string): { id: string } | null;
  spawnIsolatedWorker(input: {
    botId: string;
    mainThreadId: string;
    brief: string;
    policy: TurnExecutionPolicy;
    onWorkerCreated?: (workerThreadId: string) => void;
  }): Promise<{ workerThreadId: string } | null>;
  sendToWorker(input: { botId: string; workerThreadId: string; text: string; policy?: TurnExecutionPolicy }): Promise<boolean>;
  deleteWorkerTask(botId: string, workerThreadId: string): void;
  interruptWorker(botId: string, workerThreadId: string): Promise<void>;
  scheduleWarmCompact(target: { botId: string; threadId: string; instanceId: string }, contextTokens?: number): void;
  appendMainNotice(
    botId: string,
    threadId: string,
    text: string,
    meta?: {
      kind?: "activity" | "text";
      turnSucceeded?: boolean;
      workerThreadId?: string;
      execution?: ExecutionTraceSummary;
      modelSelectionSource?: RouteSelectionSource;
    },
  ): void;
  broadcastLifecycle(event: {
    type: "lifecycle.state" | "lifecycle.decision" | "lifecycle.bot_toggle";
    threadId: string;
    snapshot?: ThreadLifecycleSnapshot;
    decision?: SessionLifecycleDecision;
    botId?: string;
    botEnabled?: boolean;
    botOverride?: boolean | null;
    botStrategy?: RoutingStrategy | null;
    managedRouting?: ManagedRoutingStateView;
  }): void;
}

export type PaceHelmHostAdapter = HarnessHostAdapter;

export interface FeatureEvalAssignment {
  featureKey: string;
  enabled: boolean;
  evalMode: boolean;
  releaseVersion: string;
  releaseId?: string | null;
  config: Record<string, unknown>;
}

export type FeatureEvalTargetKind = "message" | "isolated_task" | "auto_fresh" | "warm_compact" | "other";
export type FeatureEvalRating = "good" | "bad" | "suggestion";
export type FeatureEvalContextMode = "full_redacted" | "metadata_only";

export const FeatureEvalFeedbackInputSchema = z.strictObject({
  featureKey: z.string().trim().min(2).max(64),
  releaseVersion: z.string().trim().min(1).max(64),
  targetKind: z.enum(["message", "isolated_task", "auto_fresh", "warm_compact", "other"]),
  rating: z.enum(["good", "bad", "suggestion"]),
  quickTags: z.array(z.string().trim().min(1).max(48)).max(12).default([]),
  userComment: z.string().trim().max(2_000).default(""),
  contextMode: z.enum(["full_redacted", "metadata_only"]),
  capturedContext: z.record(z.string(), z.unknown()).default({}),
});

export type FeatureEvalFeedbackPayload = z.infer<typeof FeatureEvalFeedbackInputSchema>;

export interface FeatureEvalRegistration {
  featureKey: string;
  /** Flat quick tags fallback when `quickTagsByRating` does not specify the active rating. */
  quickTags: readonly string[];
  /** Optional per-rating quick tags so positive, negative, and suggestion feedback never mix contradictory tags. */
  quickTagsByRating?: Partial<Record<FeatureEvalRating, readonly string[]>>;
  collectContext: (target: {
    kind: FeatureEvalTargetKind;
    botId: string;
    threadId: string;
    messageId?: string;
    mode: FeatureEvalContextMode;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

const SENSITIVE_FIELD_RE =
  /(?:api[_-]?key|secret|token|password|passphrase|authorization|cookie|private[_-]?key)/i;
const STRICT_SENSITIVE_FIELD_RE =
  /(?:api[_-]?key|secret|password|passphrase|authorization|cookie|private[_-]?key)/i;
const TOKEN_COUNT_FIELD_RE =
  /(?:^tokens$|tokens$|(?:context|window|input|output|total|prompt|completion|reasoning|cached?|budget|max)[_-]?tokens?$)/i;

function shouldRedactField(key: string, value: unknown): boolean {
  if (STRICT_SENSITIVE_FIELD_RE.test(key)) return true;
  if (!SENSITIVE_FIELD_RE.test(key)) return false;
  const isSafeNumericStat = (typeof value === "number" && Number.isFinite(value)) || value === null;
  return !(isSafeNumericStat && TOKEN_COUNT_FIELD_RE.test(key));
}

function isAsciiLetter(ch: string): boolean {
  const code = ch.codePointAt(0) ?? -1;
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlnum(ch: string): boolean {
  const code = ch.codePointAt(0) ?? -1;
  return isAsciiLetter(ch) || (code >= 48 && code <= 57);
}

function isEmailLocalChar(ch: string): boolean {
  return isAsciiAlnum(ch) || ch === "." || ch === "_" || ch === "%" || ch === "+" || ch === "-";
}

function isEmailDomainChar(ch: string): boolean {
  return isAsciiAlnum(ch) || ch === "." || ch === "-";
}

function isValidEmailDomain(domain: string): boolean {
  if (!domain.includes(".")) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!label || label.startsWith("-") || label.endsWith("-")) return false;
  }
  const tld = labels.at(-1)!;
  if (tld.length < 2) return false;
  for (const ch of tld) {
    if (!isAsciiLetter(ch)) return false;
  }
  return true;
}

function findEmailRangeAt(text: string, atIndex: number): readonly [number, number] | null {
  let start = atIndex;
  while (start > 0 && isEmailLocalChar(text[start - 1]!)) {
    start -= 1;
  }
  while (start < atIndex && text[start] === ".") {
    start += 1;
  }
  if (start === atIndex) return null;

  let end = atIndex + 1;
  while (end < text.length && isEmailDomainChar(text[end]!)) {
    end += 1;
  }
  while (end > atIndex + 1 && (text[end - 1] === "." || text[end - 1] === "-")) {
    end -= 1;
  }
  if (!isValidEmailDomain(text.slice(atIndex + 1, end))) {
    return null;
  }

  while (start > 0 && text[start - 1] === "@") {
    start -= 1;
  }
  return [start, end];
}

/** Linear-time email address stripper safe against ReDoS and partial `@` patterns. */
export function stripEmails(text: string): string {
  if (!text.includes("@")) return text;
  const chunks: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "@") {
      const range = findEmailRangeAt(text, i);
      if (range) {
        const rangeStart = Math.max(cursor, range[0]);
        if (rangeStart > cursor) {
          chunks.push(text.slice(cursor, rangeStart));
        }
        cursor = Math.max(cursor, range[1]);
        i = cursor;
        continue;
      }
    }
    i += 1;
  }
  if (cursor < text.length) {
    chunks.push(text.slice(cursor));
  }
  return chunks.join("");
}

const URI_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]{1,15}:\/\/)[^/\s:@]{1,64}:[^/\s@]{1,128}@/gi;
const JSON_STRING_FIELD_RE = /"([^"\r\n]{1,64})"\s*:\s*"[^"\r\n]{6,}"/g;
const SENSITIVE_KEY_NAME_RE = /(?:api[_-]?key|secret|token|password|passphrase)/i;

function redactUriCredentials(text: string): string {
  return text.replace(URI_CREDENTIALS_RE, "$1[REDACTED]@");
}

function redactCloudAndProviderTokens(text: string): string {
  return text
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9._-]{8,}\b/g, "[REDACTED_KEY]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED_KEY]")
    .replace(/\bgithub_pat_\w{20,}\b/g, "[REDACTED_KEY]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_KEY]")
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED_KEY]")
    .replace(/\bhf_[A-Za-z0-9]{20,}\b/g, "[REDACTED_KEY]")
    .replace(/\bnpm_[A-Za-z0-9]{20,}\b/g, "[REDACTED_KEY]")
    .replace(/\b(?:ph|pg|tok|key)_[a-z0-9._+-]{12,}\b/gi, "[REDACTED_TOKEN]");
}

function redactJsonSecretValues(text: string): string {
  return text.replace(JSON_STRING_FIELD_RE, (match, key: string) =>
    SENSITIVE_KEY_NAME_RE.test(key) ? `"${key}":"[REDACTED]"` : match,
  );
}

/** Strips URI credentials, emails, credential-like tokens, JSON secret values, and env assignments before telemetry leaves the host. */
export function redactSensitiveText(raw: string): string {
  // Run URI credential redaction before stripEmails so dotless and dotted internal hosts stay intact.
  const withoutEmails = stripEmails(redactUriCredentials(raw));
  return redactJsonSecretValues(redactCloudAndProviderTokens(withoutEmails))
    .replace(/\bBearer\s+[A-Za-z0-9._+/=-]{8,}\b/gi, "Bearer [REDACTED]")
    .replace(
      /(-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY-----)[\s\S]*?(-----END [A-Z0-9 ]{0,48}PRIVATE KEY-----)/g,
      "$1[REDACTED]$2",
    )
    .replace(
      /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE)[A-Z0-9_]*)\s*=\s*(['"]?)[^\s'"]{6,}\2/gi,
      "$1=[REDACTED]",
    );
}

/** Recursively redacts sensitive fields and strings in captured evaluation context objects. */
export function redactSensitivePayload<T>(value: T, depth = 0): T {
  if (value === null || value === undefined) return value;
  if (depth > 6) return "[TRUNCATED]" as unknown as T;
  if (typeof value === "string") return redactSensitiveText(value).slice(0, 4_000) as unknown as T;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => redactSensitivePayload(item, depth + 1)) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = shouldRedactField(k, v) ? "[REDACTED]" : redactSensitivePayload(v, depth + 1);
    }
    return out as T;
  }
  return String(value) as unknown as T;
}
