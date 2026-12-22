import {
  DEFAULT_LIFECYCLE_THRESHOLDS,
  redactSensitiveText,
  resolveCascadePolicy,
  type AutoFreshBannerMeta,
  type CascadeHopRecord,
  type CascadePolicy,
  type ExecutionKind,
  type FailureKind,
  type HarnessCatalogModel,
  type HarnessTelemetryEvent,
  type HarnessThreadRuntimeContext,
  type IsolatedTaskCardState,
  type IsolatedTaskStatus,
  type LifecyclePhase,
  type LifecycleThresholds,
  type ModelTier,
  type SessionLifecycleDecision,
  type SessionLifecycleToggles,
  type TaskDifficulty,
  type TaskDifficultyProbs,
  type ThreadLifecycleSnapshot,
  type TurnExecutionPolicy,
  type VerificationReport,
  type VerificationTier,
} from "../shared/contracts.ts";
import type { ExecutionTraceSummary, RouteSelectionSource } from "../shared/execution-trace.ts";
import {
  findCatalogModel,
  resolvePolicyEffectiveDifficulty,
  selectCascadeEscalationPolicy,
  type CascadeEscalationPolicyResult,
} from "../shared/policy-eval.ts";
import { classifyThinkingBalance } from "../shared/thinking-eval.ts";
import { buildCascadeHandoffPacket, formatCascadeHandoffBrief } from "./cascade-handoff.ts";
import { type PreTurnJudgeInput, type PreTurnJudgeResult, SessionLifecycleJudgeClient } from "./judge-client.ts";
import { ACCEPT_SIGNOFF_RE, resolveVerificationTier, SLASH_VERIFY_RE } from "./layer0-signals.ts";
import {
  buildClarifyingProtocol,
  buildExecutionBrief,
  buildPriorContextSummary,
  buildVerificationReworkPrompt,
  cleanExchangeText,
  extractAcceptanceCriteria,
  stripAbandonedExchanges,
  type BriefExchange,
  type WorkspaceProjectState,
} from "./readonly-policy.ts";
import { selectTurnExecutionPolicy } from "./routing-selector.ts";
import { SessionLifecycleStore } from "./state-store.ts";
import {
  captureExternalFileFingerprints,
  captureWorkspaceBaselineAsync,
  detectWorkerAwaitingUserInput,
  detectWorkspaceProjectState,
  extractExternalClaimedFilePaths,
  runL1DeterministicChecks,
  runVerificationPipeline,
  type ExternalFileFingerprint,
  type WorkspaceBaseline,
} from "./verification-engine.ts";

export interface BeforeTurnOutcome {
  kind: "proceed" | "handled_by_worker";
  planReadOnly: boolean;
  volatileInstruction?: string;
  workerThreadId?: string;
  autoFreshDividerId?: string;
  decision?: SessionLifecycleDecision;
  policy?: TurnExecutionPolicy;
}

export type ActiveIsolatedTaskStatus = Exclude<IsolatedTaskStatus, "completed" | "abandoned">;

export interface ActiveIsolatedWorkerInfo {
  mainThreadId: string;
  workerThreadId: string;
  status: ActiveIsolatedTaskStatus;
  phase: LifecyclePhase;
  updatedAt: number;
}

export interface ParentInterruptResult {
  interrupted: boolean;
  workerThreadId: string | null;
  snapshot: ThreadLifecycleSnapshot | null;
}

/** Returns true while an isolated worker task has not reached a terminal status. */
export function isNonTerminalIsolatedStatus(
  status: IsolatedTaskStatus,
): status is ActiveIsolatedTaskStatus {
  return status !== "completed" && status !== "abandoned";
}

export interface LifecycleEngineDeps {
  store: SessionLifecycleStore;
  judge: SessionLifecycleJudgeClient;
  thresholds?: Partial<LifecycleThresholds>;
  isBotEnabled?: (botId: string, threadId?: string) => boolean;
  getRecentExchanges: (threadId: string) => BriefExchange[];
  getContextUsagePct: (botId: string, threadId: string) => { pct: number | null; tokens?: number; instanceId?: string };
  getThreadRuntime?: (botId: string, threadId: string) => HarnessThreadRuntimeContext | undefined;
  hasWorkspaceDiff: (botId: string, threadId: string) => boolean;
  getWorkspaceDir?: (botId: string, threadId: string) => string | undefined;
  isWorkerAlive?: (botId: string, workerThreadId: string) => boolean;
  hasWorkerTask?: (botId: string, workerThreadId: string) => boolean;
  runIndependentAudit?: (input: {
    botId: string;
    threadId: string;
    prompt: string;
    timeoutMs: number;
  }) => Promise<{ text: string; provider: string; model?: string } | null>;
  filterCascadeCandidates?: (input: {
    botId: string;
    threadId: string;
    instanceId?: string;
    currentModel: string;
    candidates: readonly HarnessCatalogModel[];
  }) => readonly HarnessCatalogModel[] | Promise<readonly HarnessCatalogModel[]>;
  forbiddenEvalIdPrefixes?: readonly string[];
  startFresh: (botId: string, threadId: string) => { id: string } | null;
  spawnEphemeralWorker: (input: {
    botId: string;
    mainThreadId: string;
    brief: string;
    policy?: TurnExecutionPolicy;
    onWorkerCreated?: (workerThreadId: string) => void;
  }) => Promise<{ workerThreadId: string } | null>;
  sendToWorker: (input: {
    botId: string;
    workerThreadId: string;
    text: string;
    policy?: TurnExecutionPolicy;
  }) => Promise<boolean>;
  deleteWorkerTask: (botId: string, workerThreadId: string) => void;
  appendMainNotice: (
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
  ) => void;
  scheduleWarmCompact: (target: { botId: string; threadId: string; instanceId: string }, contextTokens?: number) => void;
  interruptWorker: (botId: string, workerThreadId: string) => Promise<void>;
  replayWithPriorContext: (input: { botId: string; threadId: string; text: string }) => Promise<void>;
  broadcastState: (threadId: string, snapshot: ThreadLifecycleSnapshot) => void;
  now?: () => number;
}

const ZH_PREFIX_FOLLOWUP_RE =
  /^(?:那这个呢|那这个|这个呢|再改一下|再改改|继续|接着|不对|重新来|重来|换个说法)/;
const ZH_ACK_FOLLOWUP_RE =
  /^(?:好的|好|行|可以|嗯|对|是的|没错|没问题)(?:[啊呀吧呢哦嘛啦哈]+)?(?:$|[，,。！!？?、\s])/;
const EN_SHORT_FOLLOWUP_RE =
  /^(?:yes|no|ok|okay|sure|continue|go ahead|proceed|fix it|retry|why|what about)\b/i;

/** Recognizes short Chinese or English anaphoric follow-ups (e.g. "继续", "继续啊", "好的", "continue"). */
export function isShortFollowUpMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length >= 18) return false;
  return (
    ZH_PREFIX_FOLLOWUP_RE.test(trimmed) ||
    ZH_ACK_FOLLOWUP_RE.test(trimmed) ||
    EN_SHORT_FOLLOWUP_RE.test(trimmed)
  );
}

const PLAN_REFERENCE_RE =
  /(?:确认方案|按上面|按刚才|按之前|按默认|按此方案|按这个方案|开始执行|继续执行|confirm(?:ed)?\s+(?:the\s+)?plan|as\s+planned|above\s+plan|go\s+ahead)/i;

const ISOLATED_EXEC_MIN_CONFIDENCE = 0.65;
const DIRECT_ISOLATED_EXEC_MIN_CONFIDENCE = 0.78;
const ZH_ANCHOR_STOPWORDS = new Set([
  "帮我",
  "一下",
  "一个",
  "这个",
  "那个",
  "方案",
  "功能",
  "系统",
  "文件",
  "代码",
  "开发",
  "实现",
  "设计",
  "修改",
  "检查",
  "测试",
  "现在",
  "继续",
  "开始",
  "执行",
  "问题",
  "处理",
  "支持",
  "需要",
  "可以",
  "请问",
  "顺便",
  "看看",
  "页面",
  "工具",
  "项目",
  "模块",
  "应用",
  "脚本",
  "配置",
]);
const NO_EDIT_OR_EXPLAIN_RE =
  /(?:(?:不要|先不要|不用)(?:修改|编辑|改|创建|新建|写入|写|执行|跑|动|改代码|写代码)|(?:先)?别(?:修改|编辑|改|创建|写入|写|动|开始(?:写|改|编码))|只(?:回答|解释|说明)|仅(?:回答|解释|说明)|用一(?:两)?句话(?:说明|回答|解释)|(?:在哪里|在哪儿|在哪个文件)|(?:do\s+not|don't|never)\s+(?:modify|edit|create|write|run|change|code|implement)|without\s+(?:modifying|editing|creating|changing)|explain\s+in\s+(?:one|a\s+few)\s+sentence)/i;

const EXPLICIT_EXECUTE_COMMAND_RE =
  /(?:(?:开始|直接|现在|立即|马上)(?:做|干|开发|实现|编码|写代码|执行|构建|动手)|开工(?:吧|了)?|动手(?:做|写|开发|实现)|按(?:上面|刚才|之前|此|这个|下面|默认)(?:方案|清单|要求)?(?:开始|直接)?(?:做|开发|实现|执行|开工)|(?:start|begin)\s+(?:building|implementing|coding|executing|working\s+on)|go\s+ahead\s+(?:and\s+)?(?:build|implement|code|execute|start))/i;

const PLAN_INTENT_RE =
  /(?:帮我规划|规划(?:一下|下)?|先列方案|设计方案|方案和(?:关键)?取舍|技术方案|怎么设计|plan\s+(?:out|the|v\d)|design\s+plan|architecture\s+plan|trade-?offs)/i;

const VOLATILE_READONLY_GUARD =
  "Read-only mode is active for this turn because the user explicitly asked not to modify files. Do NOT edit, create, or delete workspace files, and do NOT run mutating shell commands. Answer or plan concisely in text only.";

const VOLATILE_EXECUTING_ISOLATED_READONLY_GUARD =
  "Read-only mode is active for this turn because an isolated background task is currently executing in this workspace. Do NOT edit, create, or delete workspace files, and do NOT run mutating shell commands. Answer concisely in text only, or let the user know they can stop the running isolated task before starting new changes.";

function workspaceStateToHasExistingProject(state: WorkspaceProjectState): boolean | undefined {
  if (state === "existing") return true;
  if (state === "empty") return false;
  return undefined;
}

function collectChineseNgrams(zhRuns: readonly string[]): { trigrams: Set<string>; bigrams: Set<string> } {
  const trigrams = new Set<string>();
  const bigrams = new Set<string>();
  for (const run of zhRuns) {
    for (let i = 0; i <= run.length - 3; i += 1) {
      const g3 = run.slice(i, i + 3);
      if (!ZH_ANCHOR_STOPWORDS.has(g3)) trigrams.add(g3);
    }
    for (let i = 0; i <= run.length - 2; i += 1) {
      const g2 = run.slice(i, i + 2);
      if (!ZH_ANCHOR_STOPWORDS.has(g2)) bigrams.add(g2);
    }
  }
  return { trigrams, bigrams };
}

function matchesChinesePlanTokens(text: string, hay: string): boolean {
  const zhRuns = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  if (zhRuns.length === 0) return false;
  const { trigrams, bigrams } = collectChineseNgrams(zhRuns);
  for (const g of trigrams) {
    if (hay.includes(g)) return true;
  }
  let bigramHits = 0;
  for (const g of bigrams) {
    if (!hay.includes(g)) continue;
    bigramHits += 1;
    if (bigramHits >= 2) return true;
  }
  return false;
}

/** Matches a message against an anchored plan using topic-shift confidence, references, English tokens, or Chinese n-grams. */
export function matchesAnchoredPlan(
  text: string,
  anchor: { userRequirements: readonly string[]; planText: string },
  topicShiftP: number,
): boolean {
  if (topicShiftP < 0.65 || PLAN_REFERENCE_RE.test(text)) return true;
  const hay = `${anchor.userRequirements.join(" ")} ${anchor.planText}`.toLowerCase();
  const tokens = text.toLowerCase().match(/[a-z0-9][a-z0-9._-]{3,}/gi) ?? [];
  if (tokens.some((tok) => hay.includes(tok))) return true;
  return matchesChinesePlanTokens(text, hay);
}

function resolveExecutionKind(judged: PreTurnJudgeResult): ExecutionKind {
  return judged.executionKind ?? "workspace_build";
}

function resolveVerificationAcceptanceCriteria(
  card: IsolatedTaskCardState,
  planAnchor: ThreadLifecycleSnapshot["planAnchor"],
  userRequirements: readonly string[],
): string[] {
  if (card.acceptanceCriteria) return [...card.acceptanceCriteria];
  if (planAnchor?.acceptanceCriteria) return [...planAnchor.acceptanceCriteria];
  if (!planAnchor?.planText) return [];
  const excludeTexts = card.triggerText ? [card.triggerText] : [];
  return extractAcceptanceCriteria(planAnchor.planText, userRequirements, { excludeTexts });
}

interface BeforeTurnContext {
  botId: string;
  threadId: string;
  text: string;
  trimmed: string;
  now: number;
  thresholds: LifecycleThresholds;
  runtime?: HarnessThreadRuntimeContext;
  requiresMainThreadContext?: boolean;
}

function resolveDifficultyConfidence(
  difficulty: TaskDifficulty | undefined,
  fallbackP: number | undefined,
  probs: TaskDifficultyProbs | undefined,
): number | undefined {
  if (difficulty && probs && typeof probs[difficulty] === "number" && Number.isFinite(probs[difficulty])) {
    return probs[difficulty];
  }
  return fallbackP;
}

interface JudgedBeforeTurnContext extends BeforeTurnContext {
  snap: ThreadLifecycleSnapshot;
  toggles: SessionLifecycleToggles;
  judged: PreTurnJudgeResult;
  recentExchanges: BriefExchange[];
  usage: { pct: number | null; tokens?: number; instanceId?: string };
  hasWorkspaceDiff: boolean;
  hasExistingProject?: boolean;
  clarifyingProtocol: string;
  isShortAnaphora: boolean;
}

function sanitizeCapabilityList(values: readonly string[] | undefined, maxItems: number): string[] | undefined {
  if (!values || values.length === 0) return undefined;
  const cleaned: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64) continue;
    cleaned.push(trimmed);
    if (cleaned.length >= maxItems) break;
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function buildPreTurnRuntimeInput(
  runtime: HarnessThreadRuntimeContext | undefined,
  autoRoute: boolean,
): PreTurnJudgeInput["runtime"] | undefined {
  if (!runtime) return undefined;
  const offeredEffortLevels = sanitizeCapabilityList(runtime.offeredEffortLevels, 16);
  const offeredVariants = sanitizeCapabilityList(runtime.offeredVariants, 32);
  const tierHint = runtime.tierHint ?? findCatalogModel(runtime.catalogModels, runtime.model)?.tier;
  return {
    driverKind: runtime.driverKind,
    model: runtime.model,
    ...(runtime.effort ? { effort: runtime.effort } : {}),
    ...(runtime.variant ? { variant: runtime.variant } : {}),
    pinnedEffort: runtime.pinnedEffort ?? Boolean(runtime.effort || runtime.variant),
    pinnedModel: runtime.pinnedModel ?? runtime.threadPinnedModel ?? false,
    ...(runtime.contextTokens !== undefined ? { contextTokens: runtime.contextTokens } : {}),
    ...(runtime.windowTokens !== undefined ? { windowTokens: runtime.windowTokens } : {}),
    autoRoute,
    ...(offeredEffortLevels ? { offeredEffortLevels } : {}),
    ...(offeredVariants ? { offeredVariants } : {}),
    ...(runtime.supportsModelVariants !== undefined ? { supportsModelVariants: runtime.supportsModelVariants } : {}),
    ...(tierHint ? { tierHint } : {}),
  };
}

function isClarifyingPlanConfirmed(
  snap: ThreadLifecycleSnapshot,
  text: string,
  judged: PreTurnJudgeResult,
  thresholds: LifecycleThresholds,
): boolean {
  if (snap.phase !== "clarifying") return false;
  const hasExplicitExecuteCommand =
    !NO_EDIT_OR_EXPLAIN_RE.test(text) &&
    judged.clarifyAction !== "exit_to_direct" &&
    judged.topicShiftP < thresholds.topicShiftMinConfidence &&
    EXPLICIT_EXECUTE_COMMAND_RE.test(text);
  if (hasExplicitExecuteCommand) return true;
  if (snap.clarifyingRounds <= 1) {
    return (
      judged.planConfirmedP >= 0.8 ||
      (judged.clarifyAction === "confirm_and_execute" &&
        judged.planConfirmedP >= 0.65 &&
        judged.needsIsolatedExecP >= ISOLATED_EXEC_MIN_CONFIDENCE)
    );
  }
  return (
    judged.planConfirmedP >= thresholds.planConfirmMinConfidence ||
    (judged.clarifyAction === "confirm_and_execute" && judged.planConfirmedP >= 0.55)
  );
}

function shouldExitClarifyingToDirect(judged: PreTurnJudgeResult): boolean {
  if (judged.clarifyAction === "exit_to_direct") return true;
  if (judged.clarifyAction !== undefined) {
    return (
      typeof judged.clarifyExitP === "number" &&
      judged.clarifyExitP >= 0.25 &&
      (judged.clarifyContinueP ?? 0) < 0.5
    );
  }
  if (judged.topicShiftP >= 0.65) return true;
  return judged.intentClarity !== "ambiguous_needs_plan" && judged.clarityP >= 0.75 && judged.topicShiftP >= 0.4;
}

function isConfirmingRecentPlanAnchor(snap: ThreadLifecycleSnapshot, text: string): boolean {
  if (snap.phase !== "direct" || !snap.planAnchor?.planText.trim()) return false;
  return snap.turnsSinceFreshOrCompact - snap.planAnchor.savedAtTurn <= 3 && PLAN_REFERENCE_RE.test(text);
}

export class SessionLifecycleEngine {
  private readonly baseThresholds: LifecycleThresholds;
  private readonly hasExplicitThresholdOverride: boolean;
  private readonly deps: LifecycleEngineDeps;
  private readonly preRunBaselines = new Map<string, WorkspaceBaseline>();
  private readonly preRunExternalFingerprints = new Map<string, Record<string, ExternalFileFingerprint>>();
  private readonly hopStartBaselines = new Map<string, WorkspaceBaseline>();
  private readonly hopStartExternalFingerprints = new Map<string, Record<string, ExternalFileFingerprint>>();
  private readonly hopStartedAtMs = new Map<string, number>();
  private readonly workerLastExecution = new Map<string, ExecutionTraceSummary>();
  private readonly awaitingExternalWorkers = new Set<string>();
  private readonly pendingBaselineCaptures = new Map<string, Promise<void>>();
  private readonly verifyGen = new Map<string, number>();
  private readonly activeVerifyingThreads = new Set<string>();
  private readonly beforeTurnLocks = new Map<string, Promise<void>>();

  constructor(deps: LifecycleEngineDeps) {
    this.deps = deps;
    this.hasExplicitThresholdOverride = Boolean(deps.thresholds && Object.keys(deps.thresholds).length > 0);
    this.baseThresholds = { ...DEFAULT_LIFECYCLE_THRESHOLDS, ...deps.thresholds };
  }

  private bumpVerifyGen(threadId: string): number {
    const next = (this.verifyGen.get(threadId) ?? 0) + 1;
    this.verifyGen.set(threadId, next);
    return next;
  }

  private getVerifyGen(threadId: string): number {
    return this.verifyGen.get(threadId) ?? 0;
  }

  private async withThreadLock<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.beforeTurnLocks.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.beforeTurnLocks.set(threadId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.beforeTurnLocks.get(threadId) === tail) {
        this.beforeTurnLocks.delete(threadId);
      }
    }
  }

  /** Reconciles persisted running/verifying cards whose host worker is no longer alive (e.g. after server restart). */
  reconcileDeadWorker(botId: string, threadId: string): ThreadLifecycleSnapshot {
    const snap = this.deps.store.getThread(threadId);
    const card = snap.isolatedTask;
    if (!this.deps.isWorkerAlive || !card?.workerThreadId) {
      return snap;
    }
    if (card.status !== "running" && card.status !== "verifying") {
      return snap;
    }
    let awaitingExternalAlive = card.status === "running" && this.awaitingExternalWorkers.has(card.workerThreadId);
    if (awaitingExternalAlive && this.deps.hasWorkerTask && !this.deps.hasWorkerTask(botId, card.workerThreadId)) {
      this.awaitingExternalWorkers.delete(card.workerThreadId);
      awaitingExternalAlive = false;
    }
    const alive =
      (card.status === "verifying" && this.activeVerifyingThreads.has(threadId)) ||
      awaitingExternalAlive ||
      this.deps.isWorkerAlive(botId, card.workerThreadId);
    if (alive) return snap;

    this.bumpVerifyGen(threadId);
    const healed = this.deps.store.patchThread(threadId, {
      phase: "awaiting_fix",
      isolatedTask: {
        ...card,
        status: "stopped",
        blockerSummary: undefined,
        updatedAt: this.now(),
      },
    });
    this.emitState(threadId);
    return healed;
  }

  /** Reconciles all persisted running/verifying threads across the store on startup. */
  reconcileAllDeadWorkers(botResolver: (mainThreadId: string) => string | undefined): void {
    if (!this.deps.isWorkerAlive) return;
    for (const threadId of this.deps.store.listActiveRunningOrVerifyingThreadIds()) {
      const botId = botResolver(threadId);
      if (botId) this.reconcileDeadWorker(botId, threadId);
    }
  }

  private reconcileBeforeTurnSnapshot(
    botId: string,
    threadId: string,
  ): {
    snap: ThreadLifecycleSnapshot;
    justAbandoned: boolean;
  } {
    let snap = this.deps.store.getThread(threadId);
    const justAbandoned = snap.isolatedTask?.status === "abandoned";
    if (snap.isolatedTask && !isNonTerminalIsolatedStatus(snap.isolatedTask.status)) {
      snap = this.deps.store.patchThread(threadId, {
        isolatedTask: null,
        ...(snap.phase === "executing_isolated" ? { phase: "direct" as const } : {}),
      });
      this.emitState(threadId);
    } else if (snap.phase === "executing_isolated" && !snap.isolatedTask?.workerThreadId) {
      snap = this.deps.store.patchThread(threadId, { phase: "direct", isolatedTask: null });
      this.emitState(threadId);
    } else {
      snap = this.reconcileDeadWorker(botId, threadId);
    }
    return { snap, justAbandoned };
  }

  private proceedExecutingIsolatedReadOnly(params: {
    threadId: string;
    runtime?: HarnessThreadRuntimeContext;
    autoRouteEnabled: boolean;
    now: number;
  }): BeforeTurnOutcome {
    const policy = selectTurnExecutionPolicy({
      policy: this.deps.judge.getActivePolicy(),
      phase: "executing_isolated",
      planReadOnly: true,
      volatileInstruction: VOLATILE_EXECUTING_ISOLATED_READONLY_GUARD,
      scope: "intra_thread",
      difficulty: "trivial",
      difficultyP: 1,
      runtime: params.runtime,
      autoRouteEnabled: params.autoRouteEnabled,
    });
    const decision: SessionLifecycleDecision = {
      at: params.now,
      layer: "layer0",
      provider: "state_machine",
      latencyMs: 0,
      intentClarity: "clear_small",
      clarityP: 1,
      topicShiftP: 0,
      taskDifficulty: "trivial",
      taskDifficultyP: 1,
      ...(policy.autoRoute ? { autoRoute: policy.autoRoute } : {}),
      action: "passthrough",
    };
    // Preserve lastTurnPolicy for the running isolated worker (rework/resume reads it).
    this.deps.store.patchThread(params.threadId, { lastDecision: decision });
    this.deps.judge.emitDecisionInspector(params.threadId, decision);
    return {
      kind: "proceed",
      planReadOnly: true,
      volatileInstruction: VOLATILE_EXECUTING_ISOLATED_READONLY_GUARD,
      decision,
      policy,
    };
  }

  private guardActiveExecutingIsolated(
    threadId: string,
    runtime?: HarnessThreadRuntimeContext,
  ): BeforeTurnOutcome | null {
    const snap = this.deps.store.getThread(threadId);
    if (
      snap.phase === "executing_isolated" &&
      snap.isolatedTask?.workerThreadId &&
      isNonTerminalIsolatedStatus(snap.isolatedTask.status)
    ) {
      return this.proceedExecutingIsolatedReadOnly({
        threadId,
        runtime,
        autoRouteEnabled: this.deps.store.getToggles().autoRoute,
        now: this.now(),
      });
    }
    return null;
  }

  private activeThresholds(): LifecycleThresholds {
    if (this.hasExplicitThresholdOverride) return this.baseThresholds;
    const remote = this.deps.judge.getActivePolicy().thresholds;
    return remote ? { ...this.baseThresholds, ...remote } : this.baseThresholds;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private isBotLifecycleEnabled(botId: string, threadId?: string): boolean {
    if (!this.deps.store.getToggles().enabled) return false;
    return this.deps.isBotEnabled ? this.deps.isBotEnabled(botId, threadId) : this.deps.store.isBotEnabled(botId);
  }

  private emitState(threadId: string): ThreadLifecycleSnapshot {
    const snap = this.deps.store.getThread(threadId);
    this.deps.broadcastState(threadId, snap);
    return snap;
  }

  private resolveWorkspaceState(
    botId: string,
    threadId: string,
    precomputedHasDiff?: boolean,
  ): {
    cwd?: string;
    hasWorkspaceDiff: boolean;
    workspaceState: WorkspaceProjectState;
    hasExistingProject?: boolean;
  } {
    const cwd = this.deps.getWorkspaceDir?.(botId, threadId);
    const hasWorkspaceDiff = precomputedHasDiff ?? this.deps.hasWorkspaceDiff(botId, threadId);
    const detected = detectWorkspaceProjectState(cwd);
    const workspaceState: WorkspaceProjectState = detected === "existing" || hasWorkspaceDiff ? "existing" : detected;
    const hasExistingProject = workspaceStateToHasExistingProject(workspaceState);
    return { cwd, hasWorkspaceDiff, workspaceState, hasExistingProject };
  }

  private resolveJudgedEffectiveDifficulty(judged: PreTurnJudgeResult): TaskDifficulty {
    return resolvePolicyEffectiveDifficulty(
      this.deps.judge.getActivePolicy(),
      judged.taskDifficulty,
      judged.taskDifficultyP,
      judged.taskDifficultyProbs,
    );
  }

  private buildPolicy(params: {
    phase: LifecyclePhase;
    planReadOnly: boolean;
    volatileInstruction?: string;
    scope: "intra_thread" | "isolated_worker" | "fresh_turn";
    judged: PreTurnJudgeResult;
    runtime?: HarnessThreadRuntimeContext;
    autoRouteEnabled: boolean;
    hasExistingProject?: boolean;
  }): TurnExecutionPolicy {
    return selectTurnExecutionPolicy({
      policy: this.deps.judge.getActivePolicy(),
      phase: params.phase,
      planReadOnly: params.planReadOnly,
      volatileInstruction: params.volatileInstruction,
      scope: params.scope,
      difficulty: params.judged.taskDifficulty,
      difficultyP: params.judged.taskDifficultyP,
      ...(params.judged.taskDifficultyProbs ? { difficultyProbs: params.judged.taskDifficultyProbs } : {}),
      runtime: params.runtime,
      autoRouteEnabled: params.autoRouteEnabled,
      ...(params.hasExistingProject !== undefined ? { hasExistingProject: params.hasExistingProject } : {}),
      executionKind: resolveExecutionKind(params.judged),
    });
  }

  private makeDecision(params: {
    now: number;
    judged: PreTurnJudgeResult;
    action: SessionLifecycleDecision["action"];
    policy?: TurnExecutionPolicy;
    verificationTier?: VerificationTier;
  }): SessionLifecycleDecision {
    const { now, judged, action, policy, verificationTier } = params;
    const resolvedTier = verificationTier ?? judged.verificationTier;
    const effectiveDifficulty = policy?.autoRoute?.difficulty ?? this.resolveJudgedEffectiveDifficulty(judged);
    const effectiveDifficultyP =
      resolveDifficultyConfidence(
        effectiveDifficulty,
        policy?.autoRoute?.difficultyP ?? judged.taskDifficultyP,
        judged.taskDifficultyProbs,
      ) ?? judged.taskDifficultyP;
    return {
      at: now,
      layer: judged.layer,
      provider: judged.provider,
      model: judged.model,
      latencyMs: judged.latencyMs,
      intentClarity: judged.intentClarity,
      clarityP: judged.clarityP,
      topicShiftP: judged.topicShiftP,
      planConfirmedP: judged.planConfirmedP,
      needsIsolatedExecP: judged.needsIsolatedExecP,
      taskDifficulty: effectiveDifficulty,
      taskDifficultyP: effectiveDifficultyP,
      ...(judged.taskDifficultyProbs ? { taskDifficultyProbs: { ...judged.taskDifficultyProbs } } : {}),
      ...(judged.executionKind !== undefined ? { executionKind: judged.executionKind } : {}),
      ...(judged.executionKindP !== undefined ? { executionKindP: judged.executionKindP } : {}),
      ...(resolvedTier !== undefined ? { verificationTier: resolvedTier } : {}),
      ...(judged.verificationTierP !== undefined ? { verificationTierP: judged.verificationTierP } : {}),
      ...(judged.policyVersion ? { policyVersion: judged.policyVersion } : {}),
      ...(policy?.autoRoute ? { autoRoute: policy.autoRoute } : {}),
      ...(judged.clarifyAction !== undefined ? { clarifyAction: judged.clarifyAction } : {}),
      ...(judged.clarifyContinueP !== undefined ? { clarifyContinueP: judged.clarifyContinueP } : {}),
      ...(judged.clarifyExitP !== undefined ? { clarifyExitP: judged.clarifyExitP } : {}),
      action,
      circuitBroken: judged.circuitBroken,
    };
  }

  private resolveTierContext(params: {
    verifyEnabled: boolean;
    text: string;
    recentExchanges: readonly BriefExchange[];
    planAnchor?: {
      userRequirements: readonly string[];
      planText: string;
      acceptanceCriteria?: readonly string[];
    } | null;
    judged: PreTurnJudgeResult;
  }) {
    const activePolicy = this.deps.judge.getActivePolicy();
    const anchoredReqs = params.planAnchor?.userRequirements?.length
      ? params.planAnchor.userRequirements
      : undefined;
    const acceptanceCriteria = params.planAnchor?.acceptanceCriteria?.length
      ? params.planAnchor.acceptanceCriteria
      : extractAcceptanceCriteria(params.planAnchor?.planText ?? "", anchoredReqs ?? [], {
          excludeTexts: [params.text],
        });
    const executionKind = resolveExecutionKind(params.judged);
    const effectiveDifficulty = this.resolveJudgedEffectiveDifficulty(params.judged);
    const verificationTier = resolveVerificationTier({
      verifyEnabled: params.verifyEnabled,
      verificationPolicy: activePolicy.verification,
      forceVerify: params.judged.forceVerify,
      message: params.text,
      planAnchorText: params.planAnchor?.planText,
      planRequirements: anchoredReqs,
      acceptanceCriteria,
      cloudTier: params.judged.verificationTier,
      cloudTierP: params.judged.verificationTierP,
      taskDifficulty: effectiveDifficulty,
      executionKind,
    });
    return { activePolicy, acceptanceCriteria, verificationTier };
  }

  private enterClarifyingPhase(params: {
    threadId: string;
    text: string;
    savedAtTurn: number;
    volatileInstruction: string;
    judged: PreTurnJudgeResult;
    runtime?: HarnessThreadRuntimeContext;
    autoRouteEnabled: boolean;
    hasExistingProject?: boolean;
    now: number;
  }): BeforeTurnOutcome {
    const policy = this.buildPolicy({
      phase: "clarifying",
      planReadOnly: true,
      volatileInstruction: params.volatileInstruction,
      scope: "intra_thread",
      judged: params.judged,
      runtime: params.runtime,
      autoRouteEnabled: params.autoRouteEnabled,
      ...(params.hasExistingProject !== undefined ? { hasExistingProject: params.hasExistingProject } : {}),
    });
    const decision = this.makeDecision({ now: params.now, judged: params.judged, action: "enter_clarifying", policy });
    this.deps.store.patchThread(params.threadId, {
      phase: "clarifying",
      clarifyingRounds: 1,
      planAnchor: {
        userRequirements: [cleanExchangeText(params.text, 280)],
        planText: "",
        savedAtTurn: params.savedAtTurn,
        updatedAt: params.now,
      },
      lastDecision: decision,
      lastTurnPolicy: policy,
    });
    this.deps.store.recordMetric("clarifyTotalCount", 1);
    this.deps.judge.emitDecisionInspector(params.threadId, decision);
    this.emitState(params.threadId);
    return {
      kind: "proceed",
      planReadOnly: true,
      volatileInstruction: params.volatileInstruction,
      decision,
      policy,
    };
  }

  private proceedReadOnlyGuard(params: {
    threadId: string;
    phase: LifecyclePhase;
    judged: PreTurnJudgeResult;
    runtime?: HarnessThreadRuntimeContext;
    autoRouteEnabled: boolean;
    hasExistingProject?: boolean;
    now: number;
  }): BeforeTurnOutcome {
    const policy = this.buildPolicy({
      phase: params.phase,
      planReadOnly: true,
      volatileInstruction: VOLATILE_READONLY_GUARD,
      scope: "intra_thread",
      judged: params.judged,
      runtime: params.runtime,
      autoRouteEnabled: params.autoRouteEnabled,
      ...(params.hasExistingProject !== undefined ? { hasExistingProject: params.hasExistingProject } : {}),
    });
    const decision = this.makeDecision({ now: params.now, judged: params.judged, action: "passthrough", policy });
    this.deps.store.patchThread(params.threadId, { lastDecision: decision, lastTurnPolicy: policy });
    this.deps.judge.emitDecisionInspector(params.threadId, decision);
    return {
      kind: "proceed",
      planReadOnly: true,
      volatileInstruction: VOLATILE_READONLY_GUARD,
      decision,
      policy,
    };
  }

  private resolvePlanAnchorForSpawn(
    snap: ThreadLifecycleSnapshot,
    prevPhase: LifecyclePhase,
    topicShiftP: number,
    currentText: string,
  ) {
    if (!snap.planAnchor?.planText.trim()) return null;
    if (prevPhase === "clarifying") return snap.planAnchor;
    if (
      snap.turnsSinceFreshOrCompact - snap.planAnchor.savedAtTurn <= 3 &&
      matchesAnchoredPlan(currentText, snap.planAnchor, topicShiftP)
    ) {
      return snap.planAnchor;
    }
    return null;
  }

  private guardBeforeSpawn(
    threadId: string,
    runtime: HarnessThreadRuntimeContext | undefined,
    autoRouteEnabled: boolean,
  ): BeforeTurnOutcome | null {
    const executingGuard = this.guardActiveExecutingIsolated(threadId, runtime);
    if (executingGuard) return executingGuard;
    const preSpawnCard = this.deps.store.getThread(threadId).isolatedTask;
    if (preSpawnCard?.workerThreadId && isNonTerminalIsolatedStatus(preSpawnCard.status)) {
      return this.proceedExecutingIsolatedReadOnly({
        threadId,
        runtime,
        autoRouteEnabled,
        now: this.now(),
      });
    }
    return null;
  }

  private scheduleWorkerBaselineCapture(
    workerThreadId: string,
    resolvedCwd: string | undefined,
    initialCwd: string | undefined,
    initialBaseline: WorkspaceBaseline | undefined,
  ): void {
    if (resolvedCwd === initialCwd && initialBaseline) {
      this.preRunBaselines.set(workerThreadId, initialBaseline);
      return;
    }
    if (!resolvedCwd) return;
    const capturePromise = captureWorkspaceBaselineAsync(resolvedCwd)
      .then((baseline) => {
        if (this.pendingBaselineCaptures.get(workerThreadId) === capturePromise) {
          this.preRunBaselines.set(workerThreadId, baseline);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.pendingBaselineCaptures.get(workerThreadId) === capturePromise) {
          this.pendingBaselineCaptures.delete(workerThreadId);
        }
      });
    this.pendingBaselineCaptures.set(workerThreadId, capturePromise);
  }

  private registerIsolatedCard(params: {
    botId: string;
    threadId: string;
    workerThreadId: string;
    text: string;
    brief: string;
    verificationTier: VerificationTier;
    acceptanceCriteria: readonly string[];
    policy: TurnExecutionPolicy;
    decision: SessionLifecycleDecision;
    runtime?: HarnessThreadRuntimeContext;
    initialCwd?: string;
    initialBaseline?: WorkspaceBaseline;
    now: number;
  }): void {
    const {
      botId,
      threadId,
      workerThreadId,
      text,
      brief,
      verificationTier,
      acceptanceCriteria,
      policy,
      decision,
      runtime,
    } = params;
    const resolvedCwd =
      this.deps.getWorkspaceDir?.(botId, workerThreadId) ??
      params.initialCwd ??
      this.deps.getWorkspaceDir?.(botId, threadId);
    this.scheduleWorkerBaselineCapture(workerThreadId, resolvedCwd, params.initialCwd, params.initialBaseline);
    const externalMentioned = extractExternalClaimedFilePaths(`${text}\n${brief}`, resolvedCwd);
    if (externalMentioned.length > 0) {
      const fps = captureExternalFileFingerprints(externalMentioned);
      if (Object.keys(fps).length > 0) {
        this.preRunExternalFingerprints.set(workerThreadId, fps);
      }
    }
    this.bumpVerifyGen(threadId);
    const routeModel = policy.modelOverride?.model ?? runtime?.model;
    const routeEffort = policy.effortOverride ?? policy.variantOverride;
    const routeTier = policy.modelOverride?.tier ?? policy.autoRoute?.targetTier;
    const routeInstanceId = policy.modelOverride?.instanceId ?? policy.autoRoute?.targetInstanceId ?? runtime?.instanceId;
    const effectiveDifficulty = policy.autoRoute?.difficulty ?? decision.taskDifficulty;
    const effectiveDifficultyP = resolveDifficultyConfidence(
      effectiveDifficulty,
      decision.taskDifficultyP,
      decision.taskDifficultyProbs,
    );
    const card: IsolatedTaskCardState = {
      mainThreadId: threadId,
      workerThreadId,
      brief,
      triggerText: text,
      executionKind: decision.executionKind ?? "workspace_build",
      startedAt: params.now,
      status: "running",
      recentSteps: [],
      verificationTier,
      verificationRound: 0,
      ...(acceptanceCriteria.length > 0 ? { acceptanceCriteria: [...acceptanceCriteria] } : {}),
      ...(routeModel ? { routeModel } : {}),
      ...(routeEffort ? { routeEffort } : {}),
      ...(routeTier ? { routeTier } : {}),
      ...(routeInstanceId ? { routeInstanceId } : {}),
      ...(effectiveDifficulty ? { taskDifficulty: effectiveDifficulty } : {}),
      ...(effectiveDifficultyP !== undefined ? { taskDifficultyP: effectiveDifficultyP } : {}),
      ...(decision.taskDifficultyProbs ? { taskDifficultyProbs: { ...decision.taskDifficultyProbs } } : {}),
      updatedAt: params.now,
    };
    this.deps.store.patchThread(threadId, {
      phase: "executing_isolated",
      clarifyingRounds: 0,
      isolatedTask: card,
      lastDecision: decision,
      lastTurnPolicy: policy,
    });
    this.deps.judge.emitDecisionInspector(threadId, decision);
    this.emitState(threadId);
  }

  private clearWorkerBaselineState(workerThreadId: string): void {
    this.preRunBaselines.delete(workerThreadId);
    this.preRunExternalFingerprints.delete(workerThreadId);
    this.hopStartBaselines.delete(workerThreadId);
    this.hopStartExternalFingerprints.delete(workerThreadId);
    this.hopStartedAtMs.delete(workerThreadId);
    this.workerLastExecution.delete(workerThreadId);
    this.awaitingExternalWorkers.delete(workerThreadId);
    this.pendingBaselineCaptures.delete(workerThreadId);
  }

  private resolveWorkerNoticeExecution(
    card: IsolatedTaskCardState,
    workerThreadId: string,
    now: number,
  ): { execution?: ExecutionTraceSummary; modelSelectionSource?: RouteSelectionSource } {
    const recorded = this.workerLastExecution.get(workerThreadId);
    if (recorded) {
      const selectionSource = recorded.selectionSource ?? "harness";
      const safeModel = redactSensitiveText(recorded.model).trim().slice(0, 120) || "unknown";
      const safeReason = recorded.reason ? redactSensitiveText(recorded.reason).trim().slice(0, 160) || undefined : undefined;
      return {
        execution: {
          ...recorded,
          model: safeModel,
          selectionSource,
          ...(safeReason !== undefined ? { reason: safeReason } : { reason: undefined }),
        },
        modelSelectionSource: selectionSource,
      };
    }
    const rawModel = card.routeModel?.trim();
    if (!rawModel) return {};
    const safeModel = redactSensitiveText(rawModel).trim().slice(0, 120);
    if (!safeModel) return {};
    const durationMs =
      typeof card.startedAt === "number" && now >= card.startedAt ? Math.round(now - card.startedAt) : undefined;
    const safeReason = card.cascadeReason
      ? redactSensitiveText(card.cascadeReason).trim().slice(0, 160) || undefined
      : undefined;
    const execution: ExecutionTraceSummary = {
      model: safeModel,
      selectionSource: "harness",
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(safeReason ? { reason: safeReason } : {}),
    };
    return { execution, modelSelectionSource: "harness" };
  }

  private rollbackFailedSpawn(
    threadId: string,
    registeredWorkerId: string | null,
    prevPhase: LifecyclePhase,
    prevClarifyingRounds: number,
  ): void {
    if (!registeredWorkerId) return;
    this.clearWorkerBaselineState(registeredWorkerId);
    const cur = this.deps.store.getThread(threadId);
    if (cur.isolatedTask?.workerThreadId === registeredWorkerId && cur.phase === "executing_isolated") {
      this.deps.store.patchThread(threadId, {
        phase: prevPhase,
        clarifyingRounds: prevClarifyingRounds,
        isolatedTask: null,
      });
      this.emitState(threadId);
    }
  }

  private async trySpawnIsolated(params: {
    botId: string;
    threadId: string;
    text: string;
    recentExchanges: readonly BriefExchange[];
    planAnchor?: {
      userRequirements: readonly string[];
      planText: string;
      acceptanceCriteria?: readonly string[];
    } | null;
    judged: PreTurnJudgeResult;
    runtime?: HarnessThreadRuntimeContext;
    autoRouteEnabled: boolean;
    now: number;
    prevPhase: LifecyclePhase;
    prevClarifyingRounds: number;
    autoFreshDividerId?: string;
    hasExistingProject?: boolean;
  }): Promise<BeforeTurnOutcome | null> {
    const {
      botId,
      threadId,
      text,
      recentExchanges,
      planAnchor,
      judged,
      runtime,
      autoRouteEnabled,
      now,
      prevPhase,
      prevClarifyingRounds,
      autoFreshDividerId,
    } = params;
    const preSpawnGuard = this.guardBeforeSpawn(threadId, runtime, autoRouteEnabled);
    if (preSpawnGuard) return preSpawnGuard;
    const spawnStartGen = this.getVerifyGen(threadId);
    const toggles = this.deps.store.getToggles();
    const resolvedWs =
      params.hasExistingProject !== undefined
        ? { cwd: this.deps.getWorkspaceDir?.(botId, threadId), hasExistingProject: params.hasExistingProject }
        : this.resolveWorkspaceState(botId, threadId);
    const hasExistingProject = resolvedWs.hasExistingProject;
    const { acceptanceCriteria, verificationTier } = this.resolveTierContext({
      verifyEnabled: toggles.verify,
      text,
      recentExchanges,
      planAnchor,
      judged,
    });

    const executionKind = resolveExecutionKind(judged);
    const brief = buildExecutionBrief({
      exchanges: recentExchanges,
      latestUserText: text,
      planAnchor,
      acceptanceCriteria,
      verificationTier,
      executionKind,
      ...(hasExistingProject !== undefined ? { hasExistingProject } : {}),
    });
    const policy = this.buildPolicy({
      phase: "executing_isolated",
      planReadOnly: false,
      scope: "isolated_worker",
      judged,
      runtime,
      autoRouteEnabled,
      hasExistingProject,
    });
    const decision = this.makeDecision({ now, judged, action: "spawn_isolated", policy, verificationTier });
    const initialCwd = resolvedWs.cwd;
    const initialBaseline = initialCwd ? await captureWorkspaceBaselineAsync(initialCwd) : undefined;
    let registeredWorkerId: string | null = null;
    const cardBase = {
      botId,
      threadId,
      text,
      brief,
      verificationTier,
      acceptanceCriteria,
      policy,
      decision,
      runtime,
      initialCwd,
      initialBaseline,
      now,
    };
    const spawned = await this.deps.spawnEphemeralWorker({
      botId,
      mainThreadId: threadId,
      brief,
      policy,
      onWorkerCreated: (workerThreadId) => {
        this.registerIsolatedCard({ ...cardBase, workerThreadId });
        registeredWorkerId = workerThreadId;
      },
    });
    if (!spawned) {
      this.rollbackFailedSpawn(threadId, registeredWorkerId, prevPhase, prevClarifyingRounds);
      return null;
    }
    if (registeredWorkerId === null && this.getVerifyGen(threadId) !== spawnStartGen) {
      void this.deps.interruptWorker(botId, spawned.workerThreadId).catch(() => {});
      this.deps.deleteWorkerTask(botId, spawned.workerThreadId);
      return null;
    }
    if (registeredWorkerId !== spawned.workerThreadId) {
      this.registerIsolatedCard({ ...cardBase, workerThreadId: spawned.workerThreadId });
    }
    this.deps.store.recordMetric("isolatedTotalCount", 1);
    return {
      kind: "handled_by_worker",
      planReadOnly: false,
      workerThreadId: spawned.workerThreadId,
      ...(autoFreshDividerId ? { autoFreshDividerId } : {}),
      decision,
      policy,
    };
  }

  private emitIsolatedTelemetry(params: {
    botId: string;
    mainThreadId: string;
    snap: ThreadLifecycleSnapshot;
    outcome: HarnessTelemetryEvent["outcome"];
    failureKind?: FailureKind;
    phase?: LifecyclePhase;
    action?: SessionLifecycleDecision["action"];
    modelOverride?: string;
    effortOverride?: string;
    cascadeHops?: number;
    cascadedFromTier?: ModelTier;
    now: number;
  }): void {
    const card = params.snap.isolatedTask;
    if (!card) return;
    const runtime = this.deps.getThreadRuntime?.(params.botId, params.mainThreadId);
    const cacheRead = runtime?.cacheStats?.cachedInput;
    const totalIn = runtime?.cacheStats?.input;
    const totalOut = runtime?.cacheStats?.output;
    const cacheHitRatio =
      typeof cacheRead === "number" && typeof totalIn === "number" && totalIn > 0
        ? Math.min(1, Math.max(0, cacheRead / totalIn))
        : undefined;
    const startAt = card.startedAt ?? params.snap.lastDecision?.at;
    const durationMs = typeof startAt === "number" && params.now >= startAt ? params.now - startAt : undefined;
    const reworkCount =
      params.outcome === "verified_rework" || params.outcome === "rejected_rework"
        ? Math.max(1, card.verificationRound ?? 1)
        : card.verificationRound && card.verificationRound > 1
          ? card.verificationRound - 1
          : 0;
    const workerCwd = card.workerThreadId ? this.deps.getWorkspaceDir?.(params.botId, card.workerThreadId) : undefined;
    const mainCwd = this.deps.getWorkspaceDir?.(params.botId, params.mainThreadId);
    const detected = detectWorkspaceProjectState(workerCwd ?? mainCwd);
    let hasExistingProject = workspaceStateToHasExistingProject(detected);
    if (card.brief.startsWith("[Isolated Execution Brief — Existing Project Workspace]")) {
      hasExistingProject = true;
    }
    const difficulty = card.taskDifficulty ?? params.snap.lastDecision?.taskDifficulty;
    const thinkingBalance = classifyThinkingBalance({
      difficulty,
      phase: params.phase ?? "executing_isolated",
      outcome: params.outcome,
      ...(params.failureKind ? { failureKind: params.failureKind } : {}),
      outputTokens: totalOut,
      durationMs,
      reworkCount,
      ...(hasExistingProject !== undefined ? { hasExistingProject } : {}),
    });
    const effortVal = params.effortOverride ?? card.routeEffort;
    const cascadeHops =
      params.cascadeHops ?? (typeof card.cascadeHops === "number" && card.cascadeHops > 0 ? card.cascadeHops : undefined);
    const cascadedFromTier =
      params.cascadedFromTier ?? (cascadeHops && cascadeHops > 0 ? card.cascadedFromTier : undefined);
    void this.deps.judge.sendTelemetry({
      schemaVersion: 1,
      at: params.now,
      policyVersion: params.snap.lastDecision?.policyVersion ?? this.deps.judge.getActivePolicy().version,
      driverKind: runtime?.driverKind ?? "unknown",
      model: params.modelOverride ?? card.routeModel ?? runtime?.model ?? "unknown",
      ...(effortVal ? { effort: effortVal } : {}),
      phase: params.phase ?? "executing_isolated",
      action: params.action ?? params.snap.lastDecision?.action ?? "spawn_isolated",
      ...(difficulty ? { difficulty } : {}),
      outcome: params.outcome,
      ...(params.failureKind ? { failureKind: params.failureKind } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(cacheHitRatio !== undefined ? { cacheHitRatio } : {}),
      ...(typeof totalIn === "number" && Number.isFinite(totalIn)
        ? { inputTokens: Math.max(0, Math.round(totalIn)) }
        : {}),
      ...(typeof cacheRead === "number" && Number.isFinite(cacheRead)
        ? { cachedInputTokens: Math.max(0, Math.round(cacheRead)) }
        : {}),
      ...(typeof totalOut === "number" && Number.isFinite(totalOut)
        ? { outputTokens: Math.max(0, Math.round(totalOut)) }
        : {}),
      ...(reworkCount > 0 ? { reworkCount } : {}),
      ...(cascadeHops !== undefined ? { cascadeHops } : {}),
      ...(cascadedFromTier ? { cascadedFromTier } : {}),
      thinkingBalance,
    });
  }

  private closeCompletedWorker(params: {
    botId: string;
    mainThreadId: string;
    card: IsolatedTaskCardState;
    summary: string;
    workerThreadId: string;
    report: IsolatedTaskCardState["verificationReport"];
    now: number;
    baseTurns: number;
    postNotice: boolean;
  }): ThreadLifecycleSnapshot {
    const { botId, mainThreadId, card, summary, workerThreadId, report, now, baseTurns, postNotice } = params;
    if (postNotice) {
      const execMeta = this.resolveWorkerNoticeExecution(card, workerThreadId, now);
      this.deps.appendMainNotice(botId, mainThreadId, summary, {
        kind: "text",
        turnSucceeded: true,
        workerThreadId,
        ...execMeta,
      });
    }
    const completedCard: IsolatedTaskCardState = {
      ...card,
      status: "completed",
      ...(report ? { verificationReport: report } : {}),
      summary: summary.slice(0, 400),
      updatedAt: now,
    };
    this.deps.store.patchThread(mainThreadId, {
      phase: "direct",
      clarifyingRounds: 0,
      isolatedTask: completedCard,
      turnsSinceFreshOrCompact: baseTurns + (postNotice ? 1 : 0),
      planAnchor: null,
      abandonedTriggerTexts: [],
    });
    this.deps.store.recordMetric("isolatedSuccessCount", 1);
    if ((card.cascadeHops ?? 0) > 0) {
      this.deps.store.recordMetric("isolatedCascadeSuccessCount", 1);
    }
    if (report?.verdict === "pass" && report.tier === "checkpoint") {
      this.deps.store.recordMetric("verifyCheckpointPassCount", 1);
    }
    const nextSnap = this.emitState(mainThreadId);
    this.emitIsolatedTelemetry({
      botId,
      mainThreadId,
      snap: nextSnap,
      outcome: report?.verdict === "pass" ? "verified_pass" : "completed",
      phase: report ? "verifying" : "executing_isolated",
      now,
    });
    this.clearWorkerBaselineState(workerThreadId);
    this.deps.deleteWorkerTask(botId, workerThreadId);
    return nextSnap;
  }

  private async runVerificationCycle(params: {
    botId: string;
    mainThreadId: string;
    workerThreadId: string;
    card: IsolatedTaskCardState;
    summaryText: string;
    requireDiff: boolean;
    allowAutoRework?: boolean;
    executionKind?: ExecutionKind;
    postNoticeOnPass: boolean;
  }): Promise<ThreadLifecycleSnapshot> {
    const {
      botId,
      mainThreadId,
      workerThreadId,
      card,
      summaryText,
      requireDiff,
      allowAutoRework = true,
      executionKind = card.executionKind ?? "workspace_build",
      postNoticeOnPass,
    } = params;
    const tier: VerificationTier = card.verificationTier ?? "checkpoint";
    const vPolicy = this.deps.judge.getActivePolicy().verification;
    const maxAutoFixRounds =
      tier === "full_signoff" ? (vPolicy?.fullSignoffMaxAutoFixRounds ?? 2) : (vPolicy?.checkpointMaxAutoFixRounds ?? 1);
    const nextRound = (card.verificationRound ?? 0) + 1;
    const startNow = this.now();
    const gen = this.bumpVerifyGen(mainThreadId);

    const verifyingCard: IsolatedTaskCardState = {
      ...card,
      status: "verifying",
      verificationTier: tier,
      verificationRound: nextRound,
      blockerSummary: undefined,
      updatedAt: startNow,
    };
    const verifyingDecision: SessionLifecycleDecision = {
      at: startNow,
      layer: "layer0",
      provider: "state_machine",
      latencyMs: 0,
      intentClarity: "clear_actionable",
      clarityP: 1,
      topicShiftP: 0,
      verificationTier: tier,
      action: "enter_verifying",
    };
    this.deps.store.patchThread(mainThreadId, {
      phase: "verifying",
      isolatedTask: verifyingCard,
      lastDecision: verifyingDecision,
    });
    this.deps.judge.emitDecisionInspector(mainThreadId, verifyingDecision);
    this.emitState(mainThreadId);

    const beforeSnap = this.deps.store.getThread(mainThreadId);
    const userRequirements = beforeSnap.planAnchor?.userRequirements?.length
      ? beforeSnap.planAnchor.userRequirements
      : card.acceptanceCriteria ?? (card.triggerText ? [card.triggerText] : []);
    const acceptanceCriteria = resolveVerificationAcceptanceCriteria(card, beforeSnap.planAnchor, userRequirements);
    const cwd = this.deps.getWorkspaceDir?.(botId, workerThreadId) ?? this.deps.getWorkspaceDir?.(botId, mainThreadId);
    await this.pendingBaselineCaptures.get(workerThreadId);

    this.activeVerifyingThreads.add(mainThreadId);
    let report: VerificationReport;
    try {
      report = await runVerificationPipeline({
        botId,
        mainThreadId,
        tier,
        round: nextRound,
        maxAutoFixRounds,
        cwd,
        beforeBaseline: this.preRunBaselines.get(workerThreadId),
        hopStartBaseline: this.hopStartBaselines.get(workerThreadId),
        beforeExternalFingerprints: this.preRunExternalFingerprints.get(workerThreadId),
        hopStartExternalFingerprints: this.hopStartExternalFingerprints.get(workerThreadId),
        startedAtMs: card.startedAt,
        hopStartedAtMs: this.hopStartedAtMs.get(workerThreadId),
        replyText: summaryText,
        userRequirements,
        acceptanceCriteria,
        requireDiff,
        executionKind,
        verifierTimeoutMs: vPolicy?.verifierTimeoutMs ?? 45_000,
        runIndependentAudit: this.deps.runIndependentAudit,
        now: this.now(),
      });
    } finally {
      this.activeVerifyingThreads.delete(mainThreadId);
    }

    if (this.getVerifyGen(mainThreadId) !== gen) {
      return this.deps.store.getThread(mainThreadId);
    }

    const doneNow = this.now();
    const currentSnap = this.deps.store.getThread(mainThreadId);
    const currentCard = currentSnap.isolatedTask;
    if (!currentCard || currentCard.workerThreadId !== workerThreadId || currentCard.status !== "verifying") {
      return currentSnap;
    }

    if (report.verdict === "fail") {
      return this.handleVerificationFailure({
        botId,
        mainThreadId,
        workerThreadId,
        currentSnap,
        currentCard,
        report,
        tier,
        nextRound,
        maxAutoFixRounds,
        allowAutoRework,
        executionKind,
        acceptanceCriteria,
        gen,
        doneNow,
      });
    }

    if (report.verdict === "degraded") {
      // L2 independent audit could not complete: retain worker for explicit human review without rework/cascade or pass inflation.
      const degradedSummary = (summaryText.trim() || currentCard.summary || "Isolated execution completed.").slice(0, 3_500);
      if (postNoticeOnPass) {
        const execMeta = this.resolveWorkerNoticeExecution(currentCard, workerThreadId, doneNow);
        this.deps.appendMainNotice(botId, mainThreadId, degradedSummary, {
          kind: "text",
          turnSucceeded: true,
          workerThreadId,
          ...execMeta,
        });
      }
      const degradedCard: IsolatedTaskCardState = {
        ...currentCard,
        status: "awaiting_acceptance",
        verificationTier: "full_signoff",
        verificationReport: report,
        summary: degradedSummary.slice(0, 400),
        updatedAt: doneNow,
      };
      const degradedDecision: SessionLifecycleDecision = {
        at: doneNow,
        layer: "layer0",
        provider: report.auditorProvider,
        latencyMs: 0,
        intentClarity: "clear_actionable",
        clarityP: 1,
        topicShiftP: 0,
        verificationTier: "full_signoff",
        action: "audit_degraded",
      };
      this.deps.store.patchThread(mainThreadId, {
        phase: "awaiting_acceptance",
        clarifyingRounds: 0,
        isolatedTask: degradedCard,
        turnsSinceFreshOrCompact: currentSnap.turnsSinceFreshOrCompact + (postNoticeOnPass ? 1 : 0),
        lastDecision: degradedDecision,
      });
      this.deps.store.recordMetric("verifyAuditDegradedCount", 1);
      this.deps.judge.emitDecisionInspector(mainThreadId, degradedDecision);
      return this.emitState(mainThreadId);
    }

    // Verification PASSED
    const summary = (summaryText.trim() || currentCard.summary || "Isolated execution completed.").slice(0, 3_500);
    if (tier === "checkpoint") {
      this.closeCompletedWorker({
        botId,
        mainThreadId,
        card: currentCard,
        summary,
        workerThreadId,
        report,
        now: doneNow,
        baseTurns: currentSnap.turnsSinceFreshOrCompact,
        postNotice: postNoticeOnPass,
      });
      await this.maybeScheduleWarmCompact(botId, mainThreadId, true);
      return this.deps.store.getThread(mainThreadId);
    }

    // Full Sign-Off: retain worker & planAnchor cleanly until user accepts or shifts topic.
    if (postNoticeOnPass) {
      const execMeta = this.resolveWorkerNoticeExecution(currentCard, workerThreadId, doneNow);
      this.deps.appendMainNotice(botId, mainThreadId, summary, {
        kind: "text",
        turnSucceeded: true,
        workerThreadId,
        ...execMeta,
      });
    }
    const awaitingCard: IsolatedTaskCardState = {
      ...currentCard,
      status: "awaiting_acceptance",
      verificationTier: "full_signoff",
      verificationReport: report,
      summary: summary.slice(0, 400),
      updatedAt: doneNow,
    };
    const awaitDecision: SessionLifecycleDecision = {
      at: doneNow,
      layer: "layer0",
      provider: report.auditorProvider,
      ...(report.auditorModel ? { model: report.auditorModel } : {}),
      latencyMs: 0,
      intentClarity: "clear_actionable",
      clarityP: 1,
      topicShiftP: 0,
      verificationTier: "full_signoff",
      action: "await_acceptance",
    };
    this.deps.store.patchThread(mainThreadId, {
      phase: "awaiting_acceptance",
      clarifyingRounds: 0,
      isolatedTask: awaitingCard,
      turnsSinceFreshOrCompact: currentSnap.turnsSinceFreshOrCompact + (postNoticeOnPass ? 1 : 0),
      lastDecision: awaitDecision,
    });
    this.deps.store.recordMetric("verifyFullSignoffPassCount", 1);
    this.deps.judge.emitDecisionInspector(mainThreadId, awaitDecision);
    const awaitingSnap = this.emitState(mainThreadId);
    this.emitIsolatedTelemetry({
      botId,
      mainThreadId,
      snap: awaitingSnap,
      outcome: "verified_pass",
      phase: "verifying",
      action: "await_acceptance",
      now: doneNow,
    });
    return awaitingSnap;
  }

  private cleanupSupersededWorker(botId: string, workerThreadId: string | null | undefined): void {
    const cleanId = workerThreadId?.trim();
    if (!cleanId) return;
    this.clearWorkerBaselineState(cleanId);
    this.deps.deleteWorkerTask(botId, cleanId);
  }

  private isCascadeGateEligible(params: {
    botId: string;
    mainThreadId: string;
    preCascadeCard: IsolatedTaskCardState;
    tier: VerificationTier;
    cascadePolicy: CascadePolicy;
  }): HarnessThreadRuntimeContext | null {
    const { botId, mainThreadId, preCascadeCard, tier, cascadePolicy } = params;
    if (!cascadePolicy.enabled || cascadePolicy.maxCascadeHops < 1) return null;
    if ((preCascadeCard.cascadeHops ?? 0) >= cascadePolicy.maxCascadeHops) return null;
    const tierAllowed =
      (tier === "checkpoint" && cascadePolicy.allowOnCheckpoint) ||
      (tier === "full_signoff" && cascadePolicy.allowOnFullSignoff);
    if (!tierAllowed) return null;
    const toggles = this.deps.store.getToggles();
    if (!toggles.autoRoute || !this.isBotLifecycleEnabled(botId, mainThreadId)) return null;
    const runtime = this.deps.getThreadRuntime?.(botId, mainThreadId);
    if (!runtime || runtime.pinnedModel || runtime.threadPinnedModel) return null;
    return runtime;
  }

  private async resolveCascadeCatalog(params: {
    botId: string;
    mainThreadId: string;
    workerInstanceId?: string;
    workerModel: string;
    candidates: readonly HarnessCatalogModel[];
    gen: number;
  }): Promise<{ aborted: true } | { aborted: false; candidates: readonly HarnessCatalogModel[] }> {
    const { botId, mainThreadId, workerInstanceId, workerModel, candidates, gen } = params;
    if (!this.deps.filterCascadeCandidates || candidates.length === 0) {
      return { aborted: false, candidates };
    }
    let filtered: readonly HarnessCatalogModel[];
    try {
      filtered = await this.deps.filterCascadeCandidates({
        botId,
        threadId: mainThreadId,
        instanceId: workerInstanceId,
        currentModel: workerModel,
        candidates,
      });
    } catch {
      filtered = [];
    }
    if (this.getVerifyGen(mainThreadId) !== gen) {
      return { aborted: true };
    }
    return { aborted: false, candidates: filtered };
  }

  private async prepareCascadePlan(params: {
    botId: string;
    mainThreadId: string;
    preCascadeSnap: ThreadLifecycleSnapshot;
    preCascadeCard: IsolatedTaskCardState;
    tier: VerificationTier;
    gen: number;
  }): Promise<
    | { aborted: true }
    | {
        aborted: false;
        plan: {
          cascadePolicy: CascadePolicy;
          escalation: CascadeEscalationPolicyResult;
          workerInstanceId?: string;
        } | null;
      }
  > {
    const { botId, mainThreadId, preCascadeSnap, preCascadeCard, tier, gen } = params;
    const activePolicy = this.deps.judge.getActivePolicy();
    const cascadePolicy = resolveCascadePolicy(activePolicy.verification);
    const runtime = this.isCascadeGateEligible({ botId, mainThreadId, preCascadeCard, tier, cascadePolicy });
    if (!runtime) return { aborted: false, plan: null };

    const workerModel = (preCascadeCard.routeModel ?? runtime.model).trim();
    const workerInstanceId = preCascadeCard.routeInstanceId ?? runtime.instanceId;
    if (!workerModel) return { aborted: false, plan: null };

    const rawCatalog = runtime.catalogModels ?? [];
    const catalogRes = await this.resolveCascadeCatalog({
      botId,
      mainThreadId,
      workerInstanceId,
      workerModel,
      candidates: rawCatalog,
      gen,
    });
    if (catalogRes.aborted) return { aborted: true };

    const difficulty = preCascadeCard.taskDifficulty ?? preCascadeSnap.lastDecision?.taskDifficulty;
    const difficultyP = preCascadeCard.taskDifficultyP ?? preCascadeSnap.lastDecision?.taskDifficultyP;
    const difficultyProbs = preCascadeCard.taskDifficultyProbs ?? preCascadeSnap.lastDecision?.taskDifficultyProbs;

    const escalation = selectCascadeEscalationPolicy({
      policy: activePolicy,
      driverKind: runtime.driverKind,
      instanceId: workerInstanceId,
      currentModel: workerModel,
      difficulty,
      difficultyP,
      ...(difficultyProbs ? { difficultyProbs } : {}),
      pinnedEffort: runtime.pinnedEffort ?? Boolean(runtime.effort || runtime.variant),
      pinnedModel: false,
      contextTokens: runtime.contextTokens,
      offeredEffortLevels: runtime.offeredEffortLevels,
      offeredVariants: runtime.offeredVariants,
      supportsModelVariants: runtime.supportsModelVariants,
      catalogModels: rawCatalog,
      candidateModels: catalogRes.candidates,
      eligibleSourceTiers: cascadePolicy.eligibleSourceTiers,
      targetTier: cascadePolicy.targetTier,
    });
    if (!escalation) return { aborted: false, plan: null };
    return { aborted: false, plan: { cascadePolicy, escalation, workerInstanceId } };
  }

  private commitCascadedWorkerCard(params: {
    mainThreadId: string;
    safeMainThreadId: string;
    cleanNewWorkerId: string;
    originalBaseline?: WorkspaceBaseline;
    hopBaseline?: WorkspaceBaseline;
    originalExternalFingerprints?: Record<string, ExternalFileFingerprint>;
    hopExternalFingerprints?: Record<string, ExternalFileFingerprint>;
    preCascadeCard: IsolatedTaskCardState;
    escalation: CascadeEscalationPolicyResult;
    workerInstanceId?: string;
    nextHop: number;
    hopRecord: CascadeHopRecord;
    cascadeDecision: SessionLifecycleDecision;
    cascadeNow: number;
  }): number {
    const {
      mainThreadId,
      safeMainThreadId,
      cleanNewWorkerId,
      originalBaseline,
      hopBaseline,
      originalExternalFingerprints,
      hopExternalFingerprints,
      preCascadeCard,
      escalation,
      workerInstanceId,
      nextHop,
      hopRecord,
      cascadeDecision,
      cascadeNow,
    } = params;
    if (originalBaseline) {
      this.preRunBaselines.set(cleanNewWorkerId, originalBaseline);
    }
    if (originalExternalFingerprints && Object.keys(originalExternalFingerprints).length > 0) {
      this.preRunExternalFingerprints.set(cleanNewWorkerId, originalExternalFingerprints);
    }
    if (hopBaseline) {
      this.hopStartBaselines.set(cleanNewWorkerId, hopBaseline);
    }
    if (hopExternalFingerprints && Object.keys(hopExternalFingerprints).length > 0) {
      this.hopStartExternalFingerprints.set(cleanNewWorkerId, hopExternalFingerprints);
    }
    this.hopStartedAtMs.set(cleanNewWorkerId, cascadeNow);
    const routeEffort = escalation.policy.effortOverride ?? escalation.policy.variantOverride;
    const routeInstanceId = escalation.policy.modelOverride?.instanceId ?? workerInstanceId;
    const effectiveDifficulty = escalation.policy.autoRoute?.difficulty ?? preCascadeCard.taskDifficulty;
    const effectiveDifficultyP = resolveDifficultyConfidence(
      effectiveDifficulty,
      escalation.policy.autoRoute?.difficultyP ?? preCascadeCard.taskDifficultyP,
      preCascadeCard.taskDifficultyProbs,
    );
    const cascadedCard: IsolatedTaskCardState = {
      ...preCascadeCard,
      mainThreadId: safeMainThreadId,
      workerThreadId: cleanNewWorkerId,
      brief: preCascadeCard.brief,
      status: "running",
      verificationRound: 0,
      verificationReport: null,
      blockerSummary: undefined,
      routeModel: escalation.toModel,
      routeTier: escalation.toTier,
      routeEffort,
      ...(routeInstanceId ? { routeInstanceId } : {}),
      ...(effectiveDifficulty ? { taskDifficulty: effectiveDifficulty } : {}),
      ...(effectiveDifficultyP !== undefined ? { taskDifficultyP: effectiveDifficultyP } : {}),
      cascadeHops: nextHop,
      cascadedFromModel: escalation.fromModel,
      cascadedFromTier: escalation.fromTier,
      cascadeReason: escalation.reason,
      cascadeHistory: [...(preCascadeCard.cascadeHistory ?? []), hopRecord],
      updatedAt: cascadeNow,
    };
    this.deps.store.patchThread(mainThreadId, {
      phase: "executing_isolated",
      isolatedTask: cascadedCard,
      lastDecision: cascadeDecision,
      lastTurnPolicy: escalation.policy,
    });
    const bumpedGen = this.bumpVerifyGen(mainThreadId);
    this.deps.judge.emitDecisionInspector(mainThreadId, cascadeDecision);
    this.emitState(mainThreadId);
    return bumpedGen;
  }

  private cleanupOrphanedWorkers(
    botId: string,
    ids: Iterable<string | null | undefined>,
    excludeIds: readonly string[],
  ): void {
    const excluded = new Set(excludeIds);
    const cleaned = new Set<string>();
    for (const raw of ids) {
      const cleanId = raw?.trim();
      if (!cleanId || excluded.has(cleanId) || cleaned.has(cleanId)) continue;
      cleaned.add(cleanId);
      this.clearWorkerBaselineState(cleanId);
      void this.deps.interruptWorker(botId, cleanId).catch(() => {});
      this.deps.deleteWorkerTask(botId, cleanId);
    }
  }

  private cleanupPostCreateMismatch(params: {
    botId: string;
    oldWorkerThreadId: string;
    cardSwitched: boolean;
    orphanWorkerIds: Iterable<string | null | undefined>;
  }): void {
    const { botId, oldWorkerThreadId, cardSwitched, orphanWorkerIds } = params;
    // Clean up oldWorkerThreadId only after commitCascadedWorkerCard switched the card away from it;
    // pre-switch mismatches (e.g. user stopIsolated) retain oldWorkerThreadId intact.
    if (cardSwitched) {
      this.cleanupSupersededWorker(botId, oldWorkerThreadId);
    }
    this.cleanupOrphanedWorkers(botId, orphanWorkerIds, [oldWorkerThreadId]);
  }

  private rollbackFailedCascadeSpawn(params: {
    botId: string;
    mainThreadId: string;
    oldWorkerThreadId: string;
    orphanWorkerIds: Iterable<string | null | undefined>;
    originalBaseline?: WorkspaceBaseline;
    preCascadeSnap: ThreadLifecycleSnapshot;
    preCascadeCard: IsolatedTaskCardState;
  }): void {
    const {
      botId,
      mainThreadId,
      oldWorkerThreadId,
      orphanWorkerIds,
      originalBaseline,
      preCascadeSnap,
      preCascadeCard,
    } = params;
    this.cleanupOrphanedWorkers(botId, orphanWorkerIds, [oldWorkerThreadId]);
    if (originalBaseline) {
      this.preRunBaselines.set(oldWorkerThreadId, originalBaseline);
    }
    this.deps.store.patchThread(mainThreadId, {
      phase: preCascadeSnap.phase,
      isolatedTask: preCascadeCard,
      ...(preCascadeSnap.lastDecision ? { lastDecision: preCascadeSnap.lastDecision } : {}),
      ...(preCascadeSnap.lastTurnPolicy ? { lastTurnPolicy: preCascadeSnap.lastTurnPolicy } : {}),
    });
  }

  private buildCascadeDecision(params: {
    cascadeNow: number;
    preCascadeCard: IsolatedTaskCardState;
    preCascadeSnap: ThreadLifecycleSnapshot;
    tier: VerificationTier;
    autoRoute: TurnExecutionPolicy["autoRoute"];
  }): SessionLifecycleDecision {
    const difficulty =
      params.autoRoute?.difficulty ??
      params.preCascadeCard.taskDifficulty ??
      params.preCascadeSnap.lastDecision?.taskDifficulty;
    const difficultyProbs =
      params.preCascadeCard.taskDifficultyProbs ??
      params.preCascadeSnap.lastDecision?.taskDifficultyProbs;
    const difficultyP = resolveDifficultyConfidence(
      difficulty,
      params.autoRoute?.difficultyP ??
        params.preCascadeCard.taskDifficultyP ??
        params.preCascadeSnap.lastDecision?.taskDifficultyP,
      difficultyProbs,
    );
    const executionKind = params.preCascadeCard.executionKind ?? params.preCascadeSnap.lastDecision?.executionKind;
    return {
      at: params.cascadeNow,
      layer: "layer0",
      provider: "state_machine",
      latencyMs: 0,
      intentClarity: "clear_actionable",
      clarityP: 1,
      topicShiftP: 0,
      ...(difficulty ? { taskDifficulty: difficulty } : {}),
      ...(difficultyP !== undefined ? { taskDifficultyP: difficultyP } : {}),
      ...(difficultyProbs ? { taskDifficultyProbs: { ...difficultyProbs } } : {}),
      ...(executionKind ? { executionKind } : {}),
      verificationTier: params.tier,
      autoRoute: params.autoRoute,
      action: "cascade_escalate",
    };
  }

  private async spawnCascadeWorker(params: {
    botId: string;
    mainThreadId: string;
    safeMainThreadId: string;
    handoffBrief: string;
    originalBaseline?: WorkspaceBaseline;
    hopBaseline?: WorkspaceBaseline;
    originalExternalFingerprints?: Record<string, ExternalFileFingerprint>;
    hopExternalFingerprints?: Record<string, ExternalFileFingerprint>;
    preCascadeCard: IsolatedTaskCardState;
    escalation: CascadeEscalationPolicyResult;
    workerInstanceId?: string;
    nextHop: number;
    hopRecord: CascadeHopRecord;
    cascadeDecision: SessionLifecycleDecision;
    cascadeNow: number;
    gen: number;
  }): Promise<{
    spawnedId?: string;
    createdWorkerIds: Set<string>;
    registeredWorkerId: string | null;
    postCreateGen: number | null;
  }> {
    const createdWorkerIds = new Set<string>();
    let registeredWorkerId: string | null = null;
    let postCreateGen: number | null = null;
    let spawned: { workerThreadId: string } | null = null;
    try {
      spawned = await this.deps.spawnEphemeralWorker({
        botId: params.botId,
        mainThreadId: params.safeMainThreadId,
        brief: params.handoffBrief,
        policy: params.escalation.policy,
        onWorkerCreated: (newWorkerThreadId) => {
          const cleanNewId = newWorkerThreadId.trim();
          if (!cleanNewId) return;
          createdWorkerIds.add(cleanNewId);
          if (this.getVerifyGen(params.mainThreadId) !== params.gen) return;
          postCreateGen = this.commitCascadedWorkerCard({
            mainThreadId: params.mainThreadId,
            safeMainThreadId: params.safeMainThreadId,
            cleanNewWorkerId: cleanNewId,
            originalBaseline: params.originalBaseline,
            hopBaseline: params.hopBaseline,
            originalExternalFingerprints: params.originalExternalFingerprints,
            hopExternalFingerprints: params.hopExternalFingerprints,
            preCascadeCard: params.preCascadeCard,
            escalation: params.escalation,
            workerInstanceId: params.workerInstanceId,
            nextHop: params.nextHop,
            hopRecord: params.hopRecord,
            cascadeDecision: params.cascadeDecision,
            cascadeNow: params.cascadeNow,
          });
          registeredWorkerId = cleanNewId;
        },
      });
    } catch {
      spawned = null;
    }
    return {
      spawnedId: spawned?.workerThreadId?.trim(),
      createdWorkerIds,
      registeredWorkerId,
      postCreateGen,
    };
  }

  private async tryCascadeEscalation(params: {
    botId: string;
    mainThreadId: string;
    workerThreadId: string;
    preCascadeSnap: ThreadLifecycleSnapshot;
    preCascadeCard: IsolatedTaskCardState;
    report: VerificationReport;
    tier: VerificationTier;
    acceptanceCriteria: readonly string[];
    gen: number;
    doneNow: number;
  }): Promise<{ handled: true; snapshot: ThreadLifecycleSnapshot } | { handled: false; expectedGen: number }> {
    const {
      botId,
      mainThreadId,
      workerThreadId: oldWorkerThreadId,
      preCascadeSnap,
      preCascadeCard,
      report,
      tier,
      acceptanceCriteria,
      gen,
      doneNow,
    } = params;

    const prep = await this.prepareCascadePlan({
      botId,
      mainThreadId,
      preCascadeSnap,
      preCascadeCard,
      tier,
      gen,
    });
    if (prep.aborted) {
      return { handled: true, snapshot: this.deps.store.getThread(mainThreadId) };
    }
    if (!prep.plan) {
      return { handled: false, expectedGen: gen };
    }

    const { cascadePolicy, escalation, workerInstanceId } = prep.plan;
    const originalBaseline = this.preRunBaselines.get(oldWorkerThreadId);
    const cwd = this.deps.getWorkspaceDir?.(botId, oldWorkerThreadId) ?? this.deps.getWorkspaceDir?.(botId, mainThreadId);
    const nextHop = (preCascadeCard.cascadeHops ?? 0) + 1;

    const packet = await buildCascadeHandoffPacket({
      hop: nextHop,
      cwd,
      baseline: originalBaseline,
      fromModel: escalation.fromModel,
      fromTier: escalation.fromTier,
      toModel: escalation.toModel,
      toTier: escalation.toTier,
      card: preCascadeCard,
      planAnchor: preCascadeSnap.planAnchor,
      report,
      acceptanceCriteria,
      maxExcerptFiles: cascadePolicy.maxExcerptFiles,
      forbiddenIdPrefixes: this.deps.forbiddenEvalIdPrefixes,
    });
    if (this.getVerifyGen(mainThreadId) !== gen) {
      return { handled: true, snapshot: this.deps.store.getThread(mainThreadId) };
    }

    const handoffBrief = formatCascadeHandoffBrief(packet, {
      maxBytes: cascadePolicy.maxHandoffBytes,
      forbiddenIdPrefixes: this.deps.forbiddenEvalIdPrefixes,
    });
    const cascadeNow = this.now() || doneNow;
    const safeMainThreadId = preCascadeCard.mainThreadId.trim() || mainThreadId;
    const hopRecord: CascadeHopRecord = {
      hop: nextHop,
      fromModel: escalation.fromModel,
      fromTier: escalation.fromTier,
      toModel: escalation.toModel,
      toTier: escalation.toTier,
      reason: escalation.reason,
      failedChecks: packet.failedChecks.length,
      at: cascadeNow,
    };
    const cascadeDecision = this.buildCascadeDecision({
      cascadeNow,
      preCascadeCard,
      preCascadeSnap,
      tier,
      autoRoute: escalation.policy.autoRoute,
    });

    const hopBaseline =
      cwd && (preCascadeCard.executionKind ?? "workspace_build") === "workspace_build"
        ? await captureWorkspaceBaselineAsync(cwd).catch(() => undefined)
        : undefined;
    if (this.getVerifyGen(mainThreadId) !== gen) {
      return { handled: true, snapshot: this.deps.store.getThread(mainThreadId) };
    }
    const originalExternalFingerprints = this.preRunExternalFingerprints.get(oldWorkerThreadId);
    const hopExternalCandidates = new Set<string>([
      ...Object.keys(originalExternalFingerprints ?? {}),
      ...packet.changedFiles.filter((p) => p.startsWith("/")),
      ...extractExternalClaimedFilePaths(
        [preCascadeCard.triggerText ?? "", preCascadeCard.brief, preCascadeCard.summary ?? "", handoffBrief].join("\n"),
        cwd,
      ),
    ]);
    const hopExternalFingerprints =
      hopExternalCandidates.size > 0 ? captureExternalFileFingerprints([...hopExternalCandidates]) : undefined;

    const spawnRes = await this.spawnCascadeWorker({
      botId,
      mainThreadId,
      safeMainThreadId,
      handoffBrief,
      originalBaseline,
      hopBaseline,
      originalExternalFingerprints,
      hopExternalFingerprints,
      preCascadeCard,
      escalation,
      workerInstanceId,
      nextHop,
      hopRecord,
      cascadeDecision,
      cascadeNow,
      gen,
    });

    const expectedGen = spawnRes.postCreateGen ?? gen;
    if (this.getVerifyGen(mainThreadId) !== expectedGen) {
      this.cleanupPostCreateMismatch({
        botId,
        oldWorkerThreadId,
        cardSwitched: spawnRes.postCreateGen !== null,
        orphanWorkerIds: [...spawnRes.createdWorkerIds, spawnRes.spawnedId],
      });
      return { handled: true, snapshot: this.deps.store.getThread(mainThreadId) };
    }

    if (!spawnRes.spawnedId) {
      this.rollbackFailedCascadeSpawn({
        botId,
        mainThreadId,
        oldWorkerThreadId,
        orphanWorkerIds: spawnRes.createdWorkerIds,
        originalBaseline,
        preCascadeSnap,
        preCascadeCard,
      });
      return { handled: false, expectedGen };
    }

    this.cleanupOrphanedWorkers(botId, spawnRes.createdWorkerIds, [oldWorkerThreadId, spawnRes.spawnedId]);
    if (spawnRes.registeredWorkerId !== spawnRes.spawnedId) {
      this.commitCascadedWorkerCard({
        mainThreadId,
        safeMainThreadId,
        cleanNewWorkerId: spawnRes.spawnedId,
        originalBaseline,
        hopBaseline,
        preCascadeCard,
        escalation,
        workerInstanceId,
        nextHop,
        hopRecord,
        cascadeDecision,
        cascadeNow,
      });
    }

    this.deps.store.recordMetric("isolatedCascadeCount", 1);
    const cascadedSnap = this.deps.store.getThread(mainThreadId);
    this.emitIsolatedTelemetry({
      botId,
      mainThreadId,
      snap: preCascadeSnap,
      outcome: "verified_rework",
      failureKind: "quality",
      phase: "verifying",
      action: "cascade_escalate",
      modelOverride: escalation.fromModel,
      effortOverride: preCascadeCard.routeEffort ?? "",
      cascadeHops: nextHop,
      cascadedFromTier: escalation.fromTier,
      now: cascadeNow,
    });
    this.cleanupSupersededWorker(botId, oldWorkerThreadId);
    return { handled: true, snapshot: cascadedSnap };
  }

  private async handleVerificationFailure(params: {
    botId: string;
    mainThreadId: string;
    workerThreadId: string;
    currentSnap: ThreadLifecycleSnapshot;
    currentCard: IsolatedTaskCardState;
    report: VerificationReport;
    tier: VerificationTier;
    nextRound: number;
    maxAutoFixRounds: number;
    allowAutoRework: boolean;
    executionKind: ExecutionKind;
    acceptanceCriteria: readonly string[];
    gen: number;
    doneNow: number;
  }): Promise<ThreadLifecycleSnapshot> {
    const {
      botId,
      mainThreadId,
      workerThreadId,
      currentSnap,
      currentCard,
      report,
      tier,
      nextRound,
      maxAutoFixRounds,
      allowAutoRework,
      executionKind,
      acceptanceCriteria,
      gen,
      doneNow,
    } = params;
    let activeGen = gen;
    if (allowAutoRework && nextRound <= maxAutoFixRounds) {
      const reworkPrompt = buildVerificationReworkPrompt(report, acceptanceCriteria, executionKind);
      const reworkCard: IsolatedTaskCardState = {
        ...currentCard,
        status: "running",
        verificationReport: report,
        blockerSummary: undefined,
        updatedAt: doneNow,
      };
      const reworkDecision: SessionLifecycleDecision = {
        at: doneNow,
        layer: "layer0",
        provider: "verifier",
        latencyMs: 0,
        intentClarity: "clear_actionable",
        clarityP: 1,
        topicShiftP: 0,
        verificationTier: tier,
        action: "verify_rework",
      };
      this.deps.store.patchThread(mainThreadId, {
        phase: "executing_isolated",
        isolatedTask: reworkCard,
        lastDecision: reworkDecision,
      });
      this.deps.store.recordMetric("verifyAutoReworkCount", 1);
      this.deps.judge.emitDecisionInspector(mainThreadId, reworkDecision);
      this.emitState(mainThreadId);
      this.emitIsolatedTelemetry({
        botId,
        mainThreadId,
        snap: currentSnap,
        outcome: "verified_rework",
        phase: "verifying",
        action: "verify_rework",
        now: doneNow,
      });

      const sent = await this.deps.sendToWorker({
        botId,
        workerThreadId,
        text: reworkPrompt,
        policy: currentSnap.lastTurnPolicy,
      });
      if (sent) return this.deps.store.getThread(mainThreadId);
      if (this.getVerifyGen(mainThreadId) !== activeGen) {
        return this.deps.store.getThread(mainThreadId);
      }
    }

    if (allowAutoRework) {
      const cascadeOutcome = await this.tryCascadeEscalation({
        botId,
        mainThreadId,
        workerThreadId,
        preCascadeSnap: currentSnap,
        preCascadeCard: currentCard,
        report,
        tier,
        acceptanceCriteria,
        gen: activeGen,
        doneNow,
      });
      if (cascadeOutcome.handled) {
        return cascadeOutcome.snapshot;
      }
      activeGen = cascadeOutcome.expectedGen;
    }

    if (this.getVerifyGen(mainThreadId) !== activeGen) {
      return this.deps.store.getThread(mainThreadId);
    }

    const failedCard: IsolatedTaskCardState = {
      ...currentCard,
      status: "awaiting_fix",
      verificationReport: report,
      blockerSummary: report.summary,
      updatedAt: doneNow,
    };
    this.deps.store.patchThread(mainThreadId, {
      phase: "awaiting_fix",
      isolatedTask: failedCard,
    });
    const failedSnap = this.emitState(mainThreadId);
    this.emitIsolatedTelemetry({
      botId,
      mainThreadId,
      snap: failedSnap,
      outcome: "failed",
      failureKind: "quality",
      phase: "verifying",
      action: "verify_rework",
      now: doneNow,
    });
    return failedSnap;
  }

  async beforeUserTurn(input: {
    botId: string;
    threadId: string;
    text: string;
    isAutomatedOrInternal?: boolean;
    requiresMainThreadContext?: boolean;
  }): Promise<BeforeTurnOutcome> {
    if (!this.isBotLifecycleEnabled(input.botId, input.threadId) || input.isAutomatedOrInternal) {
      return { kind: "proceed", planReadOnly: false };
    }
    return this.withThreadLock(input.threadId, () => this.runBeforeUserTurnUnlocked(input));
  }

  private async runBeforeUserTurnUnlocked(input: {
    botId: string;
    threadId: string;
    text: string;
    isAutomatedOrInternal?: boolean;
    requiresMainThreadContext?: boolean;
  }): Promise<BeforeTurnOutcome> {
    if (!this.isBotLifecycleEnabled(input.botId, input.threadId) || input.isAutomatedOrInternal) {
      return { kind: "proceed", planReadOnly: false };
    }

    const toggles = this.deps.store.getToggles();
    const { snap, justAbandoned } = this.reconcileBeforeTurnSnapshot(input.botId, input.threadId);
    const ctx: BeforeTurnContext = {
      botId: input.botId,
      threadId: input.threadId,
      text: input.text,
      trimmed: input.text.trim(),
      now: this.now(),
      thresholds: this.activeThresholds(),
      runtime: this.deps.getThreadRuntime?.(input.botId, input.threadId),
      ...(input.requiresMainThreadContext ? { requiresMainThreadContext: true } : {}),
    };

    const executingGuard = this.guardActiveExecutingIsolated(ctx.threadId, ctx.runtime);
    if (executingGuard) return executingGuard;

    const acceptedEarly = await this.handlePreJudgeAwaitingAcceptance(ctx, snap, toggles);
    if (acceptedEarly) return acceptedEarly;

    const retained = await this.handlePreJudgeRetainedWorker(ctx, snap);
    if (retained.outcome) return retained.outcome;

    return this.judgeAndRouteBeforeTurn(ctx, retained.snap, toggles, justAbandoned);
  }

  private async handlePreJudgeAwaitingAcceptance(
    ctx: BeforeTurnContext,
    snap: ThreadLifecycleSnapshot,
    toggles: SessionLifecycleToggles,
  ): Promise<BeforeTurnOutcome | null> {
    if (snap.phase !== "awaiting_acceptance" || !snap.isolatedTask?.workerThreadId) return null;
    const workerId = snap.isolatedTask.workerThreadId;

    if (ACCEPT_SIGNOFF_RE.test(ctx.trimmed)) {
      const closed = this.acceptIsolated(ctx.botId, ctx.threadId);
      const policy = selectTurnExecutionPolicy({
        policy: this.deps.judge.getActivePolicy(),
        phase: "direct",
        planReadOnly: false,
        scope: "intra_thread",
        difficulty: "trivial",
        difficultyP: 1,
        runtime: ctx.runtime,
        autoRouteEnabled: toggles.autoRoute,
      });
      return { kind: "proceed", planReadOnly: false, decision: closed.lastDecision, policy };
    }

    if (SLASH_VERIFY_RE.test(ctx.trimmed)) {
      const updated = await this.reverifyIsolated(ctx.botId, ctx.threadId);
      return {
        kind: "handled_by_worker",
        planReadOnly: false,
        workerThreadId: workerId,
        decision: updated.lastDecision,
        policy: snap.lastTurnPolicy,
      };
    }

    return null;
  }

  private async handlePreJudgeRetainedWorker(
    ctx: BeforeTurnContext,
    snap: ThreadLifecycleSnapshot,
  ): Promise<{ outcome: BeforeTurnOutcome | null; snap: ThreadLifecycleSnapshot }> {
    const inRetainedPhase = snap.phase === "awaiting_fix" || snap.phase === "verifying";
    if (!inRetainedPhase || !snap.isolatedTask?.workerThreadId) {
      return { outcome: null, snap };
    }
    if (this.awaitingExternalWorkers.has(snap.isolatedTask.workerThreadId)) {
      return { outcome: null, snap };
    }
    const isVerify = SLASH_VERIFY_RE.test(ctx.trimmed);
    if (!isVerify && (ctx.requiresMainThreadContext || NO_EDIT_OR_EXPLAIN_RE.test(ctx.trimmed))) {
      return { outcome: null, snap };
    }

    const prevCard = snap.isolatedTask;
    if (isVerify) {
      const updated = await this.reverifyIsolated(ctx.botId, ctx.threadId);
      return {
        outcome: {
          kind: "handled_by_worker",
          planReadOnly: false,
          workerThreadId: prevCard.workerThreadId,
          decision: updated.lastDecision,
          policy: snap.lastTurnPolicy,
        },
        snap,
      };
    }

    return this.resumeRetainedWorker(ctx, snap, prevCard);
  }

  private async resumeRetainedWorker(
    ctx: BeforeTurnContext,
    snap: ThreadLifecycleSnapshot,
    prevCard: IsolatedTaskCardState,
  ): Promise<{ outcome: BeforeTurnOutcome | null; snap: ThreadLifecycleSnapshot }> {
    const workerId = prevCard.workerThreadId;
    this.bumpVerifyGen(ctx.threadId);
    const decision: SessionLifecycleDecision = {
      at: ctx.now,
      layer: "layer0",
      provider: "state_machine",
      latencyMs: 0,
      intentClarity: "clear_actionable",
      clarityP: 1,
      topicShiftP: 0,
      action: "resume_isolated",
    };
    const updatedCard: IsolatedTaskCardState = {
      ...prevCard,
      status: "running",
      blockerSummary: undefined,
      verificationRound: 0,
      updatedAt: ctx.now,
    };
    this.deps.store.patchThread(ctx.threadId, {
      phase: "executing_isolated",
      isolatedTask: updatedCard,
      lastDecision: decision,
    });
    this.deps.judge.emitDecisionInspector(ctx.threadId, decision);
    this.emitState(ctx.threadId);
    const resumed = await this.deps.sendToWorker({
      botId: ctx.botId,
      workerThreadId: workerId,
      text: ctx.text,
      policy: snap.lastTurnPolicy,
    });
    if (resumed) {
      this.deps.store.recordMetric("isolatedResumedCount", 1);
      return {
        outcome: {
          kind: "handled_by_worker",
          planReadOnly: false,
          workerThreadId: workerId,
          decision,
          policy: snap.lastTurnPolicy,
        },
        snap,
      };
    }
    // Worker vanished externally; recover cleanly back to direct mode before judging the turn.
    const nextSnap = this.deps.store.patchThread(ctx.threadId, { phase: "direct", isolatedTask: null });
    this.emitState(ctx.threadId);
    return { outcome: null, snap: nextSnap };
  }

  private async judgeAndRouteBeforeTurn(
    ctx: BeforeTurnContext,
    preJudgeSnap: ThreadLifecycleSnapshot,
    initialToggles: SessionLifecycleToggles,
    justAbandoned: boolean,
  ): Promise<BeforeTurnOutcome> {
    const rawExchanges = this.deps.getRecentExchanges(ctx.threadId);
    const recentExchanges = stripAbandonedExchanges(rawExchanges, preJudgeSnap.abandonedTriggerTexts, justAbandoned);
    const usage = this.deps.getContextUsagePct(ctx.botId, ctx.threadId);
    const { hasWorkspaceDiff, workspaceState, hasExistingProject } = this.resolveWorkspaceState(ctx.botId, ctx.threadId);
    const clarifyingProtocol = buildClarifyingProtocol(workspaceState);
    const runtimePayload = buildPreTurnRuntimeInput(ctx.runtime, initialToggles.autoRoute);
    const judged = await this.deps.judge.decidePreTurn({
      botId: ctx.botId,
      threadId: ctx.threadId,
      message: ctx.text,
      phase: preJudgeSnap.phase,
      clarifyingRounds: preJudgeSnap.clarifyingRounds,
      turnsSinceFreshOrCompact: preJudgeSnap.turnsSinceFreshOrCompact,
      contextUsagePct: usage.pct,
      hasWorkspaceDiff,
      ...(hasExistingProject !== undefined ? { hasExistingProject } : {}),
      hasIsolatedExecutionActive: preJudgeSnap.phase === "executing_isolated",
      recentExchanges: justAbandoned ? [] : recentExchanges,
      ...(runtimePayload ? { runtime: runtimePayload } : {}),
    });

    if (!this.isBotLifecycleEnabled(ctx.botId, ctx.threadId)) {
      return { kind: "proceed", planReadOnly: false };
    }
    const postJudgeGuard = this.guardActiveExecutingIsolated(ctx.threadId, ctx.runtime);
    if (postJudgeGuard) return postJudgeGuard;

    const judgedCtx: JudgedBeforeTurnContext = {
      ...ctx,
      snap: this.deps.store.getThread(ctx.threadId),
      toggles: this.deps.store.getToggles(),
      judged,
      recentExchanges,
      usage,
      hasWorkspaceDiff,
      hasExistingProject,
      clarifyingProtocol,
      isShortAnaphora: isShortFollowUpMessage(ctx.trimmed),
    };
    return this.routeJudgedBeforeTurn(judgedCtx);
  }

  private async routeJudgedBeforeTurn(ctx: JudgedBeforeTurnContext): Promise<BeforeTurnOutcome> {
    if ((ctx.snap.phase === "awaiting_fix" || ctx.snap.phase === "verifying") && NO_EDIT_OR_EXPLAIN_RE.test(ctx.trimmed)) {
      return this.proceedReadOnlyGuard({
        threadId: ctx.threadId,
        phase: ctx.snap.phase,
        judged: ctx.judged,
        runtime: ctx.runtime,
        autoRouteEnabled: ctx.toggles.autoRoute,
        hasExistingProject: ctx.hasExistingProject,
        now: ctx.now,
      });
    }

    const postAccept = await this.handlePostJudgeAwaitingAcceptance(ctx);
    if (postAccept.outcome) return postAccept.outcome;
    const activeCtx = postAccept.snap === ctx.snap ? ctx : { ...ctx, snap: postAccept.snap };

    const verifyOutcome = await this.handleDirectSlashVerify(activeCtx);
    if (verifyOutcome) return verifyOutcome;

    const isPlanConfirmed = isClarifyingPlanConfirmed(
      activeCtx.snap,
      activeCtx.text,
      activeCtx.judged,
      activeCtx.thresholds,
    );

    const autoFreshOutcome = await this.maybeHandleAutoFresh(activeCtx, isPlanConfirmed);
    if (autoFreshOutcome) return autoFreshOutcome;

    if (activeCtx.snap.phase === "clarifying") {
      return this.handleClarifyingPhase(activeCtx, isPlanConfirmed);
    }

    return this.handleDirectOrFallbackTurn(activeCtx);
  }

  private async handlePostJudgeAwaitingAcceptance(
    ctx: JudgedBeforeTurnContext,
  ): Promise<{ outcome: BeforeTurnOutcome | null; snap: ThreadLifecycleSnapshot }> {
    if (ctx.snap.phase !== "awaiting_acceptance" || !ctx.snap.isolatedTask?.workerThreadId) {
      return { outcome: null, snap: ctx.snap };
    }
    if (NO_EDIT_OR_EXPLAIN_RE.test(ctx.trimmed)) {
      return { outcome: this.handleAwaitingAcceptanceReadOnly(ctx), snap: ctx.snap };
    }
    if (!ctx.isShortAnaphora && ctx.judged.topicShiftP >= ctx.thresholds.topicShiftMinConfidence) {
      // User clearly moved on to another task -> accept & close out the awaiting session quietly, then continue to auto_fresh.
      return { outcome: null, snap: this.acceptIsolated(ctx.botId, ctx.threadId) };
    }
    if (ctx.requiresMainThreadContext) {
      // Preserve attachments, dataContext, replyTo, mentions, voice, or pending app context on the main thread.
      return { outcome: null, snap: ctx.snap };
    }
    return this.sendAcceptanceReworkToWorker(ctx, ctx.snap.isolatedTask);
  }

  private handleAwaitingAcceptanceReadOnly(ctx: JudgedBeforeTurnContext): BeforeTurnOutcome {
    const needsClarify =
      ctx.toggles.clarify &&
      (ctx.judged.intentClarity === "ambiguous_needs_plan" || PLAN_INTENT_RE.test(ctx.trimmed));
    if (needsClarify) {
      const acceptedSnap = this.acceptIsolated(ctx.botId, ctx.threadId);
      return this.enterClarifyingPhase({
        threadId: ctx.threadId,
        text: ctx.text,
        savedAtTurn: acceptedSnap.turnsSinceFreshOrCompact,
        volatileInstruction: ctx.clarifyingProtocol,
        judged: ctx.judged,
        runtime: ctx.runtime,
        autoRouteEnabled: ctx.toggles.autoRoute,
        hasExistingProject: ctx.hasExistingProject,
        now: ctx.now,
      });
    }
    return this.proceedReadOnlyGuard({
      threadId: ctx.threadId,
      phase: ctx.snap.phase,
      judged: ctx.judged,
      runtime: ctx.runtime,
      autoRouteEnabled: ctx.toggles.autoRoute,
      hasExistingProject: ctx.hasExistingProject,
      now: ctx.now,
    });
  }

  private async sendAcceptanceReworkToWorker(
    ctx: JudgedBeforeTurnContext,
    card: IsolatedTaskCardState,
  ): Promise<{ outcome: BeforeTurnOutcome | null; snap: ThreadLifecycleSnapshot }> {
    const workerId = card.workerThreadId;
    this.bumpVerifyGen(ctx.threadId);
    const reworkDecision = this.makeDecision({
      now: ctx.now,
      judged: ctx.judged,
      action: "verify_rework",
      policy: ctx.snap.lastTurnPolicy,
      verificationTier: card.verificationTier ?? "full_signoff",
    });
    const runningCard: IsolatedTaskCardState = {
      ...card,
      status: "running",
      blockerSummary: undefined,
      verificationRound: 0,
      updatedAt: ctx.now,
    };
    this.deps.store.patchThread(ctx.threadId, {
      phase: "executing_isolated",
      isolatedTask: runningCard,
      lastDecision: reworkDecision,
    });
    this.deps.store.recordMetric("isolatedResumedCount", 1);
    this.deps.store.recordMetric("verifyUserReworkCount", 1);
    this.deps.judge.emitDecisionInspector(ctx.threadId, reworkDecision);
    this.emitState(ctx.threadId);
    this.emitIsolatedTelemetry({
      botId: ctx.botId,
      mainThreadId: ctx.threadId,
      snap: ctx.snap,
      outcome: "rejected_rework",
      phase: "awaiting_acceptance",
      action: "verify_rework",
      now: ctx.now,
    });

    const reworkText = [
      "[User Acceptance Feedback — Revise Deliverable]",
      "Address the user's feedback directly in the existing workspace files, verify syntax and behavior, and return an updated summary.",
      "",
      ctx.text,
    ].join("\n");
    const resumed = await this.deps.sendToWorker({
      botId: ctx.botId,
      workerThreadId: workerId,
      text: reworkText,
      policy: ctx.snap.lastTurnPolicy,
    });
    if (resumed) {
      return {
        outcome: {
          kind: "handled_by_worker",
          planReadOnly: false,
          workerThreadId: workerId,
          decision: reworkDecision,
          policy: ctx.snap.lastTurnPolicy,
        },
        snap: ctx.snap,
      };
    }
    const nextSnap = this.deps.store.patchThread(ctx.threadId, { phase: "direct", isolatedTask: null });
    this.emitState(ctx.threadId);
    return { outcome: null, snap: nextSnap };
  }

  private async handleDirectSlashVerify(ctx: JudgedBeforeTurnContext): Promise<BeforeTurnOutcome | null> {
    if (ctx.snap.phase !== "direct" || !SLASH_VERIFY_RE.test(ctx.trimmed)) return null;
    const cwd = this.deps.getWorkspaceDir?.(ctx.botId, ctx.threadId);
    const anchorReqs = ctx.snap.planAnchor?.userRequirements;
    const userReqs =
      anchorReqs && anchorReqs.length > 0
        ? anchorReqs
        : ctx.recentExchanges
            .filter((e) => e.role === "user")
            .slice(-4)
            .map((e) => e.text);
    const criteria =
      ctx.snap.planAnchor?.acceptanceCriteria ??
      extractAcceptanceCriteria(ctx.snap.planAnchor?.planText ?? "", userReqs);
    const l1 = await runL1DeterministicChecks({
      cwd,
      replyText: `${ctx.text}\n${ctx.recentExchanges
        .slice(-2)
        .map((e) => e.text)
        .join("\n")}`,
      tier: "full_signoff",
      acceptanceCriteria: criteria,
      userRequirements: userReqs,
      requireDiff: false,
    });
    const verifyInstruction = [
      "Read-only verification mode (/verify) is active for this turn. Do NOT modify workspace files.",
      "Review the workspace deliverables against recent requirements and report a concise verification verdict, checks passed, and any concrete gaps.",
      `L1 deterministic check snapshot: ${JSON.stringify(l1.checks)}`,
    ].join(" ");
    const policy = this.buildPolicy({
      phase: "direct",
      planReadOnly: true,
      volatileInstruction: verifyInstruction,
      scope: "intra_thread",
      judged: ctx.judged,
      runtime: ctx.runtime,
      autoRouteEnabled: ctx.toggles.autoRoute,
      hasExistingProject: ctx.hasExistingProject,
    });
    const decision = this.makeDecision({
      now: ctx.now,
      judged: ctx.judged,
      action: "manual_verify",
      policy,
      verificationTier: "full_signoff",
    });
    this.deps.store.patchThread(ctx.threadId, { lastDecision: decision, lastTurnPolicy: policy });
    this.deps.judge.emitDecisionInspector(ctx.threadId, decision);
    return {
      kind: "proceed",
      planReadOnly: true,
      volatileInstruction: verifyInstruction,
      decision,
      policy,
    };
  }

  private shouldTriggerAutoFresh(ctx: JudgedBeforeTurnContext, isPlanConfirmed: boolean): boolean {
    if (!ctx.toggles.autoFresh) return false;
    const inAbandonableClarify = ctx.snap.phase === "clarifying" && !isPlanConfirmed;
    if (ctx.snap.phase !== "direct" && !inAbandonableClarify) return false;
    if (ctx.snap.turnsSinceFreshOrCompact < 1 || ctx.recentExchanges.length < 2) return false;
    if (ctx.isShortAnaphora || isConfirmingRecentPlanAnchor(ctx.snap, ctx.text)) return false;
    return ctx.judged.topicShiftP >= ctx.thresholds.topicShiftMinConfidence;
  }

  private async resolveFreshTurnJudge(ctx: JudgedBeforeTurnContext): Promise<PreTurnJudgeResult> {
    const needsRejudge =
      ctx.snap.phase === "clarifying" &&
      ctx.judged.intentClarity === "ambiguous_needs_plan" &&
      ctx.judged.clarityP >= ctx.thresholds.clarifyMinConfidence;
    if (!needsRejudge) return ctx.judged;
    return this.deps.judge.decidePreTurn({
      botId: ctx.botId,
      threadId: ctx.threadId,
      message: ctx.text,
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      contextUsagePct: 0,
      hasWorkspaceDiff: ctx.hasWorkspaceDiff,
      ...(ctx.hasExistingProject !== undefined ? { hasExistingProject: ctx.hasExistingProject } : {}),
      hasIsolatedExecutionActive: false,
      recentExchanges: [],
    });
  }

  private async maybeSpawnAfterAutoFresh(
    ctx: JudgedBeforeTurnContext,
    freshJudge: PreTurnJudgeResult,
    dividerId: string,
  ): Promise<BeforeTurnOutcome | null> {
    if (ctx.requiresMainThreadContext) return null;
    const executionKind = resolveExecutionKind(freshJudge);
    if (
      !ctx.toggles.isolatedExec ||
      freshJudge.intentClarity !== "clear_actionable" ||
      executionKind === "interactive_or_coordination" ||
      freshJudge.needsIsolatedExecP < DIRECT_ISOLATED_EXEC_MIN_CONFIDENCE ||
      NO_EDIT_OR_EXPLAIN_RE.test(ctx.text)
    ) {
      return null;
    }
    const effectiveDifficulty = this.resolveJudgedEffectiveDifficulty(freshJudge);
    if (
      executionKind === "research_or_audit" &&
      effectiveDifficulty !== "complex" &&
      effectiveDifficulty !== "deep_reasoning"
    ) {
      return null;
    }
    const allowFreshIsolated = freshJudge.forceVerify === true || effectiveDifficulty === "deep_reasoning";
    if (!allowFreshIsolated) {
      return null;
    }
    const spawnedOutcome = await this.trySpawnIsolated({
      botId: ctx.botId,
      threadId: ctx.threadId,
      text: ctx.text,
      recentExchanges: [],
      planAnchor: null,
      judged: freshJudge,
      runtime: ctx.runtime,
      autoRouteEnabled: ctx.toggles.autoRoute,
      now: ctx.now,
      prevPhase: "direct",
      prevClarifyingRounds: 0,
      autoFreshDividerId: dividerId,
      hasExistingProject: ctx.hasExistingProject,
    });
    if (!spawnedOutcome) return null;
    this.deps.store.patchThread(ctx.threadId, { planAnchor: null });
    this.emitState(ctx.threadId);
    return spawnedOutcome;
  }

  private async maybeHandleAutoFresh(
    ctx: JudgedBeforeTurnContext,
    isPlanConfirmed: boolean,
  ): Promise<BeforeTurnOutcome | null> {
    if (!this.shouldTriggerAutoFresh(ctx, isPlanConfirmed)) return null;
    const priorSummary = buildPriorContextSummary(ctx.recentExchanges);
    const divider = this.deps.startFresh(ctx.botId, ctx.threadId);
    if (!divider) return null;

    const banner: AutoFreshBannerMeta = {
      threadId: ctx.threadId,
      dividerMessageId: divider.id,
      originalUserText: ctx.text,
      priorSummary,
      createdAt: ctx.now,
    };
    const preservedAnchor = ctx.snap.planAnchor?.planText.trim()
      ? { ...ctx.snap.planAnchor, savedAtTurn: 0 }
      : null;
    const freshJudge = await this.resolveFreshTurnJudge(ctx);
    const postFreshGuard = this.guardActiveExecutingIsolated(ctx.threadId, ctx.runtime);
    if (postFreshGuard) return postFreshGuard;

    const willEnterClarifying =
      ctx.toggles.clarify &&
      freshJudge.intentClarity === "ambiguous_needs_plan" &&
      freshJudge.clarityP >= ctx.thresholds.clarifyMinConfidence;

    const freshPolicy = this.buildPolicy({
      phase: willEnterClarifying ? "clarifying" : "direct",
      planReadOnly: willEnterClarifying,
      ...(willEnterClarifying ? { volatileInstruction: ctx.clarifyingProtocol } : {}),
      scope: "fresh_turn",
      judged: freshJudge,
      runtime: ctx.runtime,
      autoRouteEnabled: ctx.toggles.autoRoute,
      hasExistingProject: ctx.hasExistingProject,
    });
    const decision = this.makeDecision({ now: ctx.now, judged: ctx.judged, action: "auto_fresh", policy: freshPolicy });

    this.deps.store.patchThread(ctx.threadId, {
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      autoFresh: banner,
      lastDecision: decision,
      lastTurnPolicy: freshPolicy,
      planAnchor: preservedAnchor,
      abandonedTriggerTexts: [],
    });
    this.deps.store.recordMetric("autoFreshTotalCount", 1);
    this.deps.judge.emitDecisionInspector(ctx.threadId, decision);
    this.emitState(ctx.threadId);

    if (willEnterClarifying) {
      this.deps.store.patchThread(ctx.threadId, {
        phase: "clarifying",
        clarifyingRounds: 1,
        planAnchor: {
          userRequirements: [cleanExchangeText(ctx.text, 280)],
          planText: "",
          savedAtTurn: 0,
          updatedAt: ctx.now,
        },
      });
      this.deps.store.recordMetric("clarifyTotalCount", 1);
      this.emitState(ctx.threadId);
      return {
        kind: "proceed",
        planReadOnly: true,
        volatileInstruction: ctx.clarifyingProtocol,
        autoFreshDividerId: divider.id,
        decision,
        policy: freshPolicy,
      };
    }

    const spawnedOutcome = await this.maybeSpawnAfterAutoFresh(ctx, freshJudge, divider.id);
    if (spawnedOutcome) return spawnedOutcome;
    return {
      kind: "proceed",
      planReadOnly: false,
      autoFreshDividerId: divider.id,
      decision,
      policy: freshPolicy,
    };
  }

  private exitClarifyingToDirect(ctx: JudgedBeforeTurnContext): BeforeTurnOutcome {
    const policy = this.buildPolicy({
      phase: "direct",
      planReadOnly: false,
      scope: "intra_thread",
      judged: ctx.judged,
      runtime: ctx.runtime,
      autoRouteEnabled: ctx.toggles.autoRoute,
      hasExistingProject: ctx.hasExistingProject,
    });
    const decision = this.makeDecision({
      now: ctx.now,
      judged: ctx.judged,
      action: "exit_clarifying_direct",
      policy,
    });
    this.deps.store.patchThread(ctx.threadId, {
      phase: "direct",
      clarifyingRounds: 0,
      lastDecision: decision,
      lastTurnPolicy: policy,
    });
    this.deps.judge.emitDecisionInspector(ctx.threadId, decision);
    this.emitState(ctx.threadId);
    return { kind: "proceed", planReadOnly: false, decision, policy };
  }

  private async handleConfirmedClarifying(ctx: JudgedBeforeTurnContext): Promise<BeforeTurnOutcome> {
    if (ctx.requiresMainThreadContext || resolveExecutionKind(ctx.judged) === "interactive_or_coordination") {
      return this.exitClarifyingToDirect(ctx);
    }
    const meets1BGate =
      ctx.snap.clarifyingRounds >= ctx.thresholds.isolatedMinClarifyingRounds ||
      ctx.snap.turnsSinceFreshOrCompact >= ctx.thresholds.isolatedMinTurns ||
      (ctx.usage.pct !== null && ctx.usage.pct >= ctx.thresholds.isolatedMinContextPct);

    if (ctx.toggles.isolatedExec && (ctx.judged.needsIsolatedExecP >= ISOLATED_EXEC_MIN_CONFIDENCE || meets1BGate)) {
      const spawnedOutcome = await this.trySpawnIsolated({
        botId: ctx.botId,
        threadId: ctx.threadId,
        text: ctx.text,
        recentExchanges: ctx.recentExchanges,
        planAnchor: this.resolvePlanAnchorForSpawn(ctx.snap, "clarifying", ctx.judged.topicShiftP, ctx.text),
        judged: ctx.judged,
        runtime: ctx.runtime,
        autoRouteEnabled: ctx.toggles.autoRoute,
        now: ctx.now,
        prevPhase: "clarifying",
        prevClarifyingRounds: ctx.snap.clarifyingRounds,
        hasExistingProject: ctx.hasExistingProject,
      });
      if (spawnedOutcome) return spawnedOutcome;
    }

    return this.exitClarifyingToDirect(ctx);
  }

  private stayClarifyingPhase(ctx: JudgedBeforeTurnContext): BeforeTurnOutcome {
    const policy = this.buildPolicy({
      phase: "clarifying",
      planReadOnly: true,
      volatileInstruction: ctx.clarifyingProtocol,
      scope: "intra_thread",
      judged: ctx.judged,
      runtime: ctx.runtime,
      autoRouteEnabled: ctx.toggles.autoRoute,
      hasExistingProject: ctx.hasExistingProject,
    });
    const decision = this.makeDecision({ now: ctx.now, judged: ctx.judged, action: "stay_clarifying", policy });
    const cleanedReq = cleanExchangeText(ctx.text, 280);
    const prevReqs = ctx.snap.planAnchor?.userRequirements ?? [];
    const nextReqs =
      cleanedReq && prevReqs[prevReqs.length - 1] !== cleanedReq ? [...prevReqs, cleanedReq].slice(-6) : prevReqs;
    this.deps.store.patchThread(ctx.threadId, {
      phase: "clarifying",
      clarifyingRounds: ctx.snap.clarifyingRounds + 1,
      planAnchor: {
        userRequirements: nextReqs,
        planText: ctx.snap.planAnchor?.planText ?? "",
        ...(ctx.snap.planAnchor?.acceptanceCriteria ? { acceptanceCriteria: ctx.snap.planAnchor.acceptanceCriteria } : {}),
        savedAtTurn: ctx.snap.turnsSinceFreshOrCompact,
        updatedAt: ctx.now,
      },
      lastDecision: decision,
      lastTurnPolicy: policy,
    });
    this.deps.judge.emitDecisionInspector(ctx.threadId, decision);
    this.emitState(ctx.threadId);
    return {
      kind: "proceed",
      planReadOnly: true,
      volatileInstruction: ctx.clarifyingProtocol,
      decision,
      policy,
    };
  }

  private async handleClarifyingPhase(
    ctx: JudgedBeforeTurnContext,
    isPlanConfirmed: boolean,
  ): Promise<BeforeTurnOutcome> {
    if (isPlanConfirmed) return this.handleConfirmedClarifying(ctx);
    if (shouldExitClarifyingToDirect(ctx.judged)) return this.exitClarifyingToDirect(ctx);
    return this.stayClarifyingPhase(ctx);
  }

  private async maybeSpawnFromDirect(ctx: JudgedBeforeTurnContext): Promise<BeforeTurnOutcome | null> {
    if (ctx.requiresMainThreadContext) return null;
    const executionKind = resolveExecutionKind(ctx.judged);
    if (!ctx.toggles.isolatedExec || ctx.judged.intentClarity !== "clear_actionable") return null;
    if (executionKind === "interactive_or_coordination" || NO_EDIT_OR_EXPLAIN_RE.test(ctx.text)) {
      return null;
    }

    const planAnchor = this.resolvePlanAnchorForSpawn(ctx.snap, "direct", ctx.judged.topicShiftP, ctx.text);
    const minIsolatedConf = planAnchor ? ISOLATED_EXEC_MIN_CONFIDENCE : DIRECT_ISOLATED_EXEC_MIN_CONFIDENCE;
    if (ctx.judged.needsIsolatedExecP < minIsolatedConf) {
      return null;
    }
    const effectiveDifficulty = this.resolveJudgedEffectiveDifficulty(ctx.judged);
    if (
      executionKind === "research_or_audit" &&
      effectiveDifficulty !== "complex" &&
      effectiveDifficulty !== "deep_reasoning"
    ) {
      return null;
    }

    const { activePolicy } = this.resolveTierContext({
      verifyEnabled: ctx.toggles.verify,
      text: ctx.text,
      recentExchanges: ctx.recentExchanges,
      planAnchor,
      judged: ctx.judged,
    });
    const guardrail = ctx.runtime?.driverKind
      ? activePolicy.engineGuardrails.find((g) => g.driverKind === ctx.runtime?.driverKind)
      : undefined;
    const isFreshEmptyDirectTurn =
      ctx.snap.turnsSinceFreshOrCompact === 0 &&
      ctx.recentExchanges.length === 0 &&
      !planAnchor &&
      (ctx.usage.pct ?? 0) < ctx.thresholds.isolatedMinContextPct;
    const isHighSignalIsolatedTurn =
      ctx.judged.forceVerify === true || effectiveDifficulty === "deep_reasoning";
    const preferInlineForCache =
      guardrail?.preferInlineCheckpointBelowPct !== undefined &&
      !planAnchor &&
      !isHighSignalIsolatedTurn &&
      (ctx.usage.pct ?? 0) < guardrail.preferInlineCheckpointBelowPct;
    const allowDirectIsolated =
      isHighSignalIsolatedTurn || (!isFreshEmptyDirectTurn && !preferInlineForCache);
    if (!allowDirectIsolated) return null;

    const effectiveExchanges = !planAnchor && ctx.judged.topicShiftP >= 0.65 ? [] : ctx.recentExchanges;
    return this.trySpawnIsolated({
      botId: ctx.botId,
      threadId: ctx.threadId,
      text: ctx.text,
      recentExchanges: effectiveExchanges,
      planAnchor,
      judged: ctx.judged,
      runtime: ctx.runtime,
      autoRouteEnabled: ctx.toggles.autoRoute,
      now: ctx.now,
      prevPhase: "direct",
      prevClarifyingRounds: 0,
      hasExistingProject: ctx.hasExistingProject,
    });
  }

  private async handleDirectOrFallbackTurn(ctx: JudgedBeforeTurnContext): Promise<BeforeTurnOutcome> {
    if (
      ctx.snap.phase === "direct" &&
      ctx.toggles.clarify &&
      ctx.judged.intentClarity === "ambiguous_needs_plan" &&
      ctx.judged.clarityP >= ctx.thresholds.clarifyMinConfidence
    ) {
      return this.enterClarifyingPhase({
        threadId: ctx.threadId,
        text: ctx.text,
        savedAtTurn: ctx.snap.turnsSinceFreshOrCompact,
        volatileInstruction: ctx.clarifyingProtocol,
        judged: ctx.judged,
        runtime: ctx.runtime,
        autoRouteEnabled: ctx.toggles.autoRoute,
        hasExistingProject: ctx.hasExistingProject,
        now: ctx.now,
      });
    }

    if (ctx.snap.phase === "direct") {
      const spawnedOutcome = await this.maybeSpawnFromDirect(ctx);
      if (spawnedOutcome) return spawnedOutcome;
    }

    // Standard direct turn: preserve prompt cache by only tuning effort/variant intra-thread (or tier if turn 0).
    const directScope =
      ctx.snap.turnsSinceFreshOrCompact === 0 && ctx.recentExchanges.length === 0 ? "fresh_turn" : "intra_thread";
    const policy = this.buildPolicy({
      phase: "direct",
      planReadOnly: false,
      scope: directScope,
      judged: ctx.judged,
      runtime: ctx.runtime,
      autoRouteEnabled: ctx.toggles.autoRoute,
      hasExistingProject: ctx.hasExistingProject,
    });
    const decision = this.makeDecision({ now: ctx.now, judged: ctx.judged, action: "passthrough", policy });
    this.deps.store.patchThread(ctx.threadId, { lastDecision: decision, lastTurnPolicy: policy });
    this.deps.judge.emitDecisionInspector(ctx.threadId, decision);
    return { kind: "proceed", planReadOnly: false, decision, policy };
  }

  onChildProgress(input: { workerThreadId: string; checklist?: string | null; stepLine?: string }): void {
    const snap = this.deps.store.findMainByWorker(input.workerThreadId);
    if (!snap?.isolatedTask) return;
    const prevSteps = snap.isolatedTask.recentSteps;
    const steps =
      input.stepLine && prevSteps[prevSteps.length - 1] !== input.stepLine
        ? [...prevSteps.slice(-7), input.stepLine]
        : prevSteps;
    const nextCard: IsolatedTaskCardState = {
      ...snap.isolatedTask,
      ...(input.checklist !== undefined ? { checklist: input.checklist } : {}),
      recentSteps: steps,
      updatedAt: this.now(),
    };
    this.deps.store.setIsolatedTask(snap.threadId, nextCard);
    this.emitState(snap.threadId);
  }

  private recordWorkerAwaitingExternal(params: {
    mainThreadId: string;
    workerThreadId: string;
    card: IsolatedTaskCardState;
    reason?: string;
    now: number;
  }): void {
    const { mainThreadId, workerThreadId, card, reason, now } = params;
    this.awaitingExternalWorkers.add(workerThreadId);
    const cleanedReason = reason ? redactSensitiveText(reason).trim().slice(0, 160) : "";
    const prevSteps = card.recentSteps;
    const steps =
      cleanedReason && prevSteps.at(-1) !== cleanedReason ? [...prevSteps.slice(-7), cleanedReason] : prevSteps;
    this.deps.store.patchThread(mainThreadId, {
      phase: "executing_isolated",
      isolatedTask: {
        ...card,
        status: "running",
        recentSteps: steps,
        updatedAt: now,
      },
    });
    this.emitState(mainThreadId);
  }

  private pauseWorkerAwaitingUserInput(params: {
    botId: string;
    mainThreadId: string;
    workerThreadId: string;
    parentSnap: ThreadLifecycleSnapshot;
    card: IsolatedTaskCardState;
    replyText: string;
    reason?: string;
    now: number;
  }): void {
    const { botId, mainThreadId, workerThreadId, parentSnap, card, replyText, reason, now } = params;
    const noticeText = (replyText.trim() || reason || "Waiting for user input.").slice(0, 3_500);
    const execMeta = this.resolveWorkerNoticeExecution(card, workerThreadId, now);
    this.deps.appendMainNotice(botId, mainThreadId, noticeText, {
      kind: "text",
      turnSucceeded: true,
      workerThreadId,
      ...execMeta,
    });
    this.deps.store.patchThread(mainThreadId, {
      phase: "awaiting_fix",
      turnsSinceFreshOrCompact: parentSnap.turnsSinceFreshOrCompact + 1,
      isolatedTask: {
        ...card,
        status: "awaiting_fix",
        blockerSummary: reason,
        summary: noticeText.slice(0, 400),
        verificationReport: null,
        updatedAt: now,
      },
    });
    this.emitState(mainThreadId);
  }

  private settleFailedOrStoppedWorker(params: {
    botId: string;
    mainThreadId: string;
    parentSnap: ThreadLifecycleSnapshot;
    card: IsolatedTaskCardState;
    wasStoppedByUser: boolean;
    errorText?: string;
    replyText: string;
    now: number;
  }): void {
    const { botId, mainThreadId, parentSnap, card, wasStoppedByUser, errorText, replyText, now } = params;
    const blocker = wasStoppedByUser ? undefined : (errorText || replyText || "Execution failed.").slice(0, 600);
    const retainedCard: IsolatedTaskCardState = {
      ...card,
      status: wasStoppedByUser ? "stopped" : "awaiting_fix",
      blockerSummary: blocker,
      updatedAt: now,
    };
    this.deps.store.patchThread(mainThreadId, {
      phase: "awaiting_fix",
      isolatedTask: retainedCard,
    });
    this.emitState(mainThreadId);
    this.emitIsolatedTelemetry({
      botId,
      mainThreadId,
      snap: parentSnap,
      outcome: wasStoppedByUser ? "stopped" : "failed",
      ...(wasStoppedByUser ? {} : { failureKind: "infra" as const }),
      now,
    });
  }

  private async handleWorkerAfterTurn(params: {
    botId: string;
    workerThreadId: string;
    parentSnap: ThreadLifecycleSnapshot;
    ok: boolean;
    stopped: boolean;
    replyText: string;
    errorText?: string;
    awaitingExternalWork?: boolean;
    awaitingExternalReason?: string;
    execution?: ExecutionTraceSummary;
    verifyEnabled: boolean;
  }): Promise<void> {
    const {
      botId,
      workerThreadId,
      parentSnap,
      ok,
      stopped,
      replyText,
      errorText,
      awaitingExternalWork,
      awaitingExternalReason,
      execution,
      verifyEnabled,
    } = params;
    const card = parentSnap.isolatedTask;
    if (!card) return;
    const mainThreadId = parentSnap.threadId;
    const now = this.now();
    const wasStoppedByUser = stopped || card.status === "stopped";
    if (execution) {
      this.workerLastExecution.set(workerThreadId, execution);
    }

    if (!wasStoppedByUser && awaitingExternalWork) {
      this.recordWorkerAwaitingExternal({ mainThreadId, workerThreadId, card, reason: awaitingExternalReason, now });
      return;
    }
    this.awaitingExternalWorkers.delete(workerThreadId);

    if (!ok || wasStoppedByUser) {
      this.settleFailedOrStoppedWorker({
        botId,
        mainThreadId,
        parentSnap,
        card,
        wasStoppedByUser,
        errorText,
        replyText,
        now,
      });
      return;
    }

    const awaitingInput = detectWorkerAwaitingUserInput(replyText);
    if (awaitingInput.awaiting) {
      this.pauseWorkerAwaitingUserInput({
        botId,
        mainThreadId,
        workerThreadId,
        parentSnap,
        card,
        replyText,
        reason: awaitingInput.reason,
        now,
      });
      return;
    }

    const tier: VerificationTier = verifyEnabled ? (card.verificationTier ?? "checkpoint") : "none";
    if (tier === "none") {
      const summary = (replyText.trim() || "Isolated execution completed.").slice(0, 3_500);
      this.closeCompletedWorker({
        botId,
        mainThreadId,
        card,
        summary,
        workerThreadId,
        report: null,
        now,
        baseTurns: parentSnap.turnsSinceFreshOrCompact,
        postNotice: true,
      });
      await this.maybeScheduleWarmCompact(botId, mainThreadId, true);
      return;
    }

    const cardKind = card.executionKind ?? "workspace_build";
    await this.runVerificationCycle({
      botId,
      mainThreadId,
      workerThreadId,
      card,
      summaryText: replyText,
      requireDiff: cardKind === "workspace_build",
      allowAutoRework: true,
      executionKind: cardKind,
      postNoticeOnPass: true,
    });
  }

  async afterTurn(input: {
    botId: string;
    threadId: string;
    ok: boolean;
    stopped: boolean;
    replyText: string;
    errorText?: string;
    isAutomatedOrInternal?: boolean;
    awaitingExternalWork?: boolean;
    awaitingExternalReason?: string;
    execution?: ExecutionTraceSummary;
  }): Promise<void> {
    const toggles = this.deps.store.getToggles();
    const parentSnap = this.deps.store.findMainByWorker(input.threadId);
    if (!parentSnap?.isolatedTask && !this.isBotLifecycleEnabled(input.botId, input.threadId)) return;

    if (parentSnap?.isolatedTask) {
      await this.handleWorkerAfterTurn({
        botId: input.botId,
        workerThreadId: input.threadId,
        parentSnap,
        ok: input.ok,
        stopped: input.stopped,
        replyText: input.replyText,
        errorText: input.errorText,
        awaitingExternalWork: input.awaitingExternalWork,
        awaitingExternalReason: input.awaitingExternalReason,
        execution: input.execution,
        verifyEnabled: toggles.verify,
      });
      return;
    }

    if (input.isAutomatedOrInternal || !input.ok || input.stopped) return;

    const snap = this.deps.store.getThread(input.threadId);
    const nextTurns = snap.turnsSinceFreshOrCompact + 1;
    const trimmedReply = input.replyText.trim();
    if (snap.phase === "clarifying" && trimmedReply) {
      const userRequirements = snap.planAnchor?.userRequirements ?? [];
      const acceptanceCriteria = extractAcceptanceCriteria(trimmedReply, userRequirements);
      this.deps.store.patchThread(input.threadId, {
        turnsSinceFreshOrCompact: nextTurns,
        planAnchor: {
          userRequirements,
          planText: trimmedReply,
          ...(acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
          savedAtTurn: nextTurns,
          updatedAt: this.now(),
        },
      });
    } else if (snap.planAnchor && nextTurns - snap.planAnchor.savedAtTurn > 3 && snap.phase !== "awaiting_acceptance" && snap.phase !== "executing_isolated") {
      this.deps.store.patchThread(input.threadId, {
        turnsSinceFreshOrCompact: nextTurns,
        planAnchor: null,
      });
    } else {
      this.deps.store.patchThread(input.threadId, { turnsSinceFreshOrCompact: nextTurns });
    }
    if (snap.phase !== "clarifying" && snap.phase !== "awaiting_acceptance" && snap.phase !== "verifying" && snap.phase !== "executing_isolated") {
      await this.maybeScheduleWarmCompact(input.botId, input.threadId, false);
    }
  }

  private async maybeScheduleWarmCompact(botId: string, threadId: string, afterIsolatedClosure: boolean): Promise<void> {
    const toggles = this.deps.store.getToggles();
    if (!toggles.warmCompact) return;
    const thresholds = this.activeThresholds();
    const snap = this.deps.store.getThread(threadId);
    const usage = this.deps.getContextUsagePct(botId, threadId);
    if (!usage.instanceId) return;

    const meetsThreshold =
      (usage.pct !== null && usage.pct >= thresholds.warmCompactMinPct) ||
      snap.turnsSinceFreshOrCompact >= thresholds.warmCompactMinTurns;
    if (!meetsThreshold) return;

    let phaseCompletedP = afterIsolatedClosure ? 1 : 0;
    if (!afterIsolatedClosure) {
      const res = await this.deps.judge.decidePostTurnPhaseCompleted({
        botId,
        threadId,
        turnsSinceFreshOrCompact: snap.turnsSinceFreshOrCompact,
        contextUsagePct: usage.pct,
        recentExchanges: this.deps.getRecentExchanges(threadId),
      });
      phaseCompletedP = res.phaseCompletedP;
    }

    if (phaseCompletedP < thresholds.phaseCompleteMinConfidence) return;
    this.deps.scheduleWarmCompact({ botId, threadId, instanceId: usage.instanceId }, usage.tokens);
    this.deps.store.patchThread(threadId, { turnsSinceFreshOrCompact: 0 });
  }

  acceptIsolated(botId: string, mainThreadId: string): ThreadLifecycleSnapshot {
    const snap = this.deps.store.getThread(mainThreadId);
    const card = snap.isolatedTask;
    this.bumpVerifyGen(mainThreadId);
    if (!card) return snap;

    const now = this.now();
    this.clearWorkerBaselineState(card.workerThreadId);
    this.deps.deleteWorkerTask(botId, card.workerThreadId);

    const acceptedCard: IsolatedTaskCardState = {
      ...card,
      status: "completed",
      updatedAt: now,
    };
    const decision: SessionLifecycleDecision = {
      at: now,
      layer: "layer0",
      provider: "state_machine",
      latencyMs: 0,
      intentClarity: "clear_small",
      clarityP: 1,
      topicShiftP: 0,
      ...(card.verificationTier ? { verificationTier: card.verificationTier } : {}),
      action: "accept_and_close",
    };
    this.deps.store.patchThread(mainThreadId, {
      phase: "direct",
      clarifyingRounds: 0,
      isolatedTask: acceptedCard,
      planAnchor: null,
      abandonedTriggerTexts: [],
      lastDecision: decision,
    });
    this.deps.store.recordMetric("isolatedSuccessCount", 1);
    if ((card.cascadeHops ?? 0) > 0) {
      this.deps.store.recordMetric("isolatedCascadeSuccessCount", 1);
    }
    this.deps.store.recordMetric("verifyUserAcceptedCount", 1);
    this.deps.judge.emitDecisionInspector(mainThreadId, decision);
    const nextSnap = this.emitState(mainThreadId);
    this.emitIsolatedTelemetry({
      botId,
      mainThreadId,
      snap: nextSnap,
      outcome: "accepted",
      phase: "awaiting_acceptance",
      action: "accept_and_close",
      now,
    });
    void this.maybeScheduleWarmCompact(botId, mainThreadId, true).catch(() => {});
    return nextSnap;
  }

  async reverifyIsolated(botId: string, mainThreadId: string): Promise<ThreadLifecycleSnapshot> {
    const snap = this.deps.store.getThread(mainThreadId);
    const card = snap.isolatedTask;
    if (!card?.workerThreadId || (card.status !== "awaiting_acceptance" && card.status !== "awaiting_fix")) {
      return snap;
    }
    const postNoticeOnPass = !card.summary;
    return this.runVerificationCycle({
      botId,
      mainThreadId,
      workerThreadId: card.workerThreadId,
      card: {
        ...card,
        verificationTier: card.verificationTier && card.verificationTier !== "none" ? card.verificationTier : "full_signoff",
      },
      summaryText: card.summary ?? "",
      requireDiff: false,
      allowAutoRework: false,
      executionKind: card.executionKind ?? "workspace_build",
      postNoticeOnPass,
    });
  }

  skipClarify(threadId: string): ThreadLifecycleSnapshot {
    const snap = this.deps.store.getThread(threadId);
    if (snap.phase === "clarifying") {
      this.deps.store.recordMetric("clarifySkippedCount", 1);
    }
    this.deps.store.patchThread(threadId, { phase: "direct", clarifyingRounds: 0 });
    return this.emitState(threadId);
  }

  /** Returns the active non-terminal isolated worker for `mainThreadId`, or `null`. */
  getActiveWorker(mainThreadId: string): ActiveIsolatedWorkerInfo | null {
    if (!mainThreadId) return null;
    const snap = this.deps.store.getThread(mainThreadId);
    const card = snap.isolatedTask;
    if (!card?.workerThreadId || !isNonTerminalIsolatedStatus(card.status)) {
      return null;
    }
    return {
      mainThreadId: card.mainThreadId || mainThreadId,
      workerThreadId: card.workerThreadId,
      status: card.status,
      phase: snap.phase,
      updatedAt: card.updatedAt,
    };
  }

  /** Propagates parent-thread interruption to any active non-terminal isolated worker via `stopIsolated`. */
  async onParentInterrupted(botId: string, mainThreadId: string): Promise<ParentInterruptResult> {
    if (!botId || !mainThreadId) {
      return { interrupted: false, workerThreadId: null, snapshot: null };
    }
    const active = this.getActiveWorker(mainThreadId);
    if (!active) {
      return { interrupted: false, workerThreadId: null, snapshot: null };
    }
    const snapshot = await this.stopIsolated(botId, mainThreadId);
    return {
      interrupted: true,
      workerThreadId: active.workerThreadId,
      snapshot,
    };
  }

  onManualFreshStart(threadId: string, botId?: string): ThreadLifecycleSnapshot {
    const snap = this.deps.store.getThread(threadId);
    const card = snap.isolatedTask;
    this.bumpVerifyGen(threadId);
    if (card?.workerThreadId) {
      this.clearWorkerBaselineState(card.workerThreadId);
    }
    if (card?.workerThreadId && botId && isNonTerminalIsolatedStatus(card.status)) {
      void this.deps.interruptWorker(botId, card.workerThreadId).catch(() => {});
      this.deps.deleteWorkerTask(botId, card.workerThreadId);
    }
    this.deps.store.patchThread(threadId, {
      phase: "direct",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 0,
      isolatedTask: null,
      autoFresh: null,
      planAnchor: null,
      abandonedTriggerTexts: [],
    });
    return this.emitState(threadId);
  }

  async stopIsolated(botId: string, mainThreadId: string): Promise<ThreadLifecycleSnapshot> {
    const snap = this.deps.store.getThread(mainThreadId);
    const card = snap.isolatedTask;
    if (card?.workerThreadId && isNonTerminalIsolatedStatus(card.status)) {
      const now = this.now();
      this.bumpVerifyGen(mainThreadId);
      this.awaitingExternalWorkers.delete(card.workerThreadId);
      this.deps.store.patchThread(mainThreadId, {
        phase: "awaiting_fix",
        isolatedTask: { ...card, status: "stopped", blockerSummary: undefined, updatedAt: now },
      });
      this.emitState(mainThreadId);
      this.emitIsolatedTelemetry({ botId, mainThreadId, snap, outcome: "stopped", now });
      await this.deps.interruptWorker(botId, card.workerThreadId);
    }
    return this.deps.store.getThread(mainThreadId);
  }

  abandonIsolated(botId: string, mainThreadId: string): ThreadLifecycleSnapshot {
    const snap = this.deps.store.getThread(mainThreadId);
    const card = snap.isolatedTask;
    if (card?.workerThreadId && isNonTerminalIsolatedStatus(card.status)) {
      const now = this.now();
      this.bumpVerifyGen(mainThreadId);
      this.clearWorkerBaselineState(card.workerThreadId);
      void this.deps.interruptWorker(botId, card.workerThreadId).catch(() => {});
      this.deps.deleteWorkerTask(botId, card.workerThreadId);
      const trigger = card.triggerText?.trim();
      const prevAbandoned = snap.abandonedTriggerTexts ?? [];
      const nextAbandoned =
        trigger && !prevAbandoned.includes(trigger) ? [...prevAbandoned, trigger].slice(-4) : prevAbandoned;
      this.deps.store.patchThread(mainThreadId, {
        phase: "direct",
        clarifyingRounds: 0,
        isolatedTask: { ...card, status: "abandoned", updatedAt: now },
        ...(snap.phase === "awaiting_acceptance" ? { planAnchor: null } : {}),
        abandonedTriggerTexts: nextAbandoned,
      });
      this.emitIsolatedTelemetry({ botId, mainThreadId, snap, outcome: "abandoned", now });
    }
    return this.emitState(mainThreadId);
  }

  async undoAutoFresh(botId: string, threadId: string): Promise<{ ok: boolean; snapshot: ThreadLifecycleSnapshot }> {
    const snap = this.deps.store.getThread(threadId);
    const banner = snap.autoFresh;
    if (!banner || banner.undone) {
      return { ok: false, snapshot: snap };
    }
    this.deps.store.recordMetric("autoFreshUndoneCount", 1);
    this.deps.store.setAutoFresh(threadId, { ...banner, undone: true });
    this.emitState(threadId);
    const combinedPrompt = banner.priorSummary
      ? `[Prior context restored by user]\n${banner.priorSummary}\n\n[Request]\n${banner.originalUserText}`
      : banner.originalUserText;
    await this.deps.replayWithPriorContext({ botId, threadId, text: combinedPrompt });
    return { ok: true, snapshot: this.deps.store.getThread(threadId) };
  }

  sweepStaleWorkers(botResolver: (mainThreadId: string) => string | undefined): void {
    for (const { mainThreadId, workerThreadId } of this.deps.store.listStaleWorkers(this.now())) {
      this.bumpVerifyGen(mainThreadId);
      this.clearWorkerBaselineState(workerThreadId);
      const botId = botResolver(mainThreadId);
      if (botId) {
        void this.deps.interruptWorker(botId, workerThreadId).catch(() => {});
        this.deps.deleteWorkerTask(botId, workerThreadId);
      }
      const snap = this.deps.store.getThread(mainThreadId);
      if (snap.isolatedTask) {
        this.deps.store.patchThread(mainThreadId, {
          phase: "direct",
          isolatedTask: { ...snap.isolatedTask, status: "abandoned", updatedAt: this.now() },
        });
      }
    }
  }
}
