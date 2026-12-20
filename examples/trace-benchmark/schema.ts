import { z } from "zod";
import {
  benchmarkRouting,
  evaluateOptimalThinking,
  type RoutingTrial,
  type ThinkingEvalSample,
} from "../../packages/shared/index.ts";

const SECRET_LIKE_PATTERNS: readonly RegExp[] = [
  /\bsk-[a-z0-9_-]{16,}\b/i,
  /\bghp_[a-z0-9]{20,}\b/i,
  /\bnpm_[a-z0-9]{20,}\b/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]{0,32}PRIVATE KEY-----/,
  /\bBearer\s+[a-z0-9._-]{16,}/i,
];

function containsSecretLikeText(text: string): boolean {
  return SECRET_LIKE_PATTERNS.some((pattern) => pattern.test(text));
}

function findSecretInArray(
  items: readonly unknown[],
  currentPath: (string | number)[],
): (string | number)[] | null {
  for (const [idx, item] of items.entries()) {
    const match = findSecretPath(item, [...currentPath, idx]);
    if (match !== null) return match;
  }
  return null;
}

function findSecretInObject(
  obj: Record<string, unknown>,
  currentPath: (string | number)[],
): (string | number)[] | null {
  for (const [key, val] of Object.entries(obj)) {
    const nextPath = [...currentPath, key];
    if (containsSecretLikeText(key)) return nextPath;
    const match = findSecretPath(val, nextPath);
    if (match !== null) return match;
  }
  return null;
}

function findSecretPath(
  value: unknown,
  currentPath: (string | number)[] = [],
): (string | number)[] | null {
  if (typeof value === "string") {
    return containsSecretLikeText(value) ? currentPath : null;
  }
  if (Array.isArray(value)) {
    return findSecretInArray(value, currentPath);
  }
  if (typeof value === "object" && value !== null) {
    return findSecretInObject(value as Record<string, unknown>, currentPath);
  }
  return null;
}

const NonEmptyStringSchema = z.string().trim().min(1);

export const TraceProvenanceSchema = z.enum(["synthetic", "real-trace"]);

export const TraceModelPricingSchema = z.object({
  id: NonEmptyStringSchema,
  provider: NonEmptyStringSchema,
  tier: z.enum(["fast", "balanced", "flagship"]),
  inputUsdPer1M: z.number().finite().nonnegative(),
  cachedInputUsdPer1M: z.number().finite().nonnegative(),
  outputUsdPer1M: z.number().finite().nonnegative(),
});

export const TraceTurnSchema = z.object({
  turnIndex: z.number().int().nonnegative(),
  boundary: z.enum(["main_thread", "isolated_worker", "cascade_worker"]),
  promptTokens: z.number().int().nonnegative(),
  stablePrefixTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  thinkingTokens: z.number().int().nonnegative().optional(),
  hasWorkspaceSideEffect: z.boolean().default(false),
  statelessModelId: NonEmptyStringSchema,
  statelessBlindRetry: z.boolean().default(false),
  pacegateModelId: NonEmptyStringSchema,
});

export const TraceSessionSchema = z.object({
  id: NonEmptyStringSchema,
  dataset: NonEmptyStringSchema,
  difficulty: z.enum(["trivial", "standard", "complex", "deep_reasoning"]),
  bucket: z.enum(["overthinking_check", "underthinking_check"]),
  flagshipModelId: NonEmptyStringSchema,
  modelOutcomes: z.record(NonEmptyStringSchema, z.boolean()),
  statelessCompleted: z.boolean(),
  pacegateCompleted: z.boolean(),
  falseClarifyOrIsolate: z.boolean().default(false),
  reworkCount: z.number().int().nonnegative().default(0),
  turns: z.array(TraceTurnSchema).min(1),
});

type TraceTurn = z.infer<typeof TraceTurnSchema>;
type TraceSession = z.infer<typeof TraceSessionSchema>;

const TraceDatasetBaseSchema = z.object({
  schemaVersion: z.literal(1),
  name: NonEmptyStringSchema,
  provenance: TraceProvenanceSchema,
  disclaimer: NonEmptyStringSchema.optional(),
  providers: z.array(NonEmptyStringSchema).default([]),
  methodology: NonEmptyStringSchema.optional(),
  collectedAt: NonEmptyStringSchema.optional(),
  models: z.array(TraceModelPricingSchema).min(2),
  sessions: z.array(TraceSessionSchema).min(1),
});

type TraceDatasetBase = z.infer<typeof TraceDatasetBaseSchema>;

function validateDatasetMetadata(data: TraceDatasetBase, ctx: z.RefinementCtx): void {
  const secretPath = findSecretPath(data);
  if (secretPath !== null) {
    ctx.addIssue({
      code: "custom",
      path: secretPath,
      message: "Trace dataset appears to contain secret/credential-like strings.",
    });
  }
  if (data.provenance !== "real-trace") return;
  if (data.providers.length === 0) {
    ctx.addIssue({
      code: "custom",
      path: ["providers"],
      message: "real-trace datasets must specify at least one provider.",
    });
  }
  if (!data.methodology) {
    ctx.addIssue({
      code: "custom",
      path: ["methodology"],
      message: "real-trace datasets must document collection methodology.",
    });
  }
}

function validateTurnReferences(
  turn: TraceTurn,
  sIdx: number,
  tIdx: number,
  modelIds: Set<string>,
  ctx: z.RefinementCtx,
): void {
  if (turn.stablePrefixTokens > turn.promptTokens) {
    ctx.addIssue({
      code: "custom",
      path: ["sessions", sIdx, "turns", tIdx, "stablePrefixTokens"],
      message: "stablePrefixTokens cannot exceed promptTokens.",
    });
  }
  for (const field of ["statelessModelId", "pacegateModelId"] as const) {
    const id = turn[field];
    if (!modelIds.has(id)) {
      ctx.addIssue({
        code: "custom",
        path: ["sessions", sIdx, "turns", tIdx, field],
        message: `Unknown model id: ${id}`,
      });
    }
  }
}

function validateSessionReferences(
  session: TraceSession,
  sIdx: number,
  modelIds: Set<string>,
  ctx: z.RefinementCtx,
): void {
  if (!modelIds.has(session.flagshipModelId)) {
    ctx.addIssue({
      code: "custom",
      path: ["sessions", sIdx, "flagshipModelId"],
      message: `Unknown flagshipModelId: ${session.flagshipModelId}`,
    });
  }
  for (const mId of modelIds) {
    if (typeof session.modelOutcomes[mId] !== "boolean") {
      ctx.addIssue({
        code: "custom",
        path: ["sessions", sIdx, "modelOutcomes", mId],
        message: `Missing boolean outcome for model ${mId}`,
      });
    }
  }
  for (const [tIdx, turn] of session.turns.entries()) {
    validateTurnReferences(turn, sIdx, tIdx, modelIds, ctx);
  }
}

export const TraceDatasetSchema = TraceDatasetBaseSchema.superRefine((data, ctx) => {
  validateDatasetMetadata(data, ctx);
  const modelIds = new Set(data.models.map((m) => m.id));
  if (modelIds.size !== data.models.length) {
    ctx.addIssue({ code: "custom", path: ["models"], message: "Duplicate model id found." });
  }
  for (const [sIdx, session] of data.sessions.entries()) {
    validateSessionReferences(session, sIdx, modelIds, ctx);
  }
});

export type TraceDataset = z.infer<typeof TraceDatasetSchema>;
export type TraceModelPricing = z.infer<typeof TraceModelPricingSchema>;

export interface PolicyEvaluationSummary {
  totalCostUsd: number;
  completionRate: number;
  totalPromptTokens: number;
  cachedHitTokens: number;
  cacheHitRatePct: number;
  cacheBustEvents: number;
  dirtyWorkspaceRetryEvents: number;
  totalOutputTokens: number;
}

export interface TraceBenchmarkReport {
  name: string;
  provenance: "synthetic" | "real-trace";
  isEmpirical: boolean;
  banner: string;
  disclaimer: string;
  sessionCount: number;
  turnCount: number;
  providers: string[];
  fixedFlagship: PolicyEvaluationSummary;
  statelessMidThreadRouter: PolicyEvaluationSummary;
  pacegateCacheSafe: PolicyEvaluationSummary;
  costDeltaVsFlagshipPct: number | null;
  costDeltaVsStatelessPct: number | null;
  optimalThinking: ReturnType<typeof evaluateOptimalThinking>;
  routingBenchmark: ReturnType<typeof benchmarkRouting>;
}

const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const round2 = (v: number): number => Math.round(v * 100) / 100;

function computeTurnCost(
  model: TraceModelPricing,
  promptTokens: number,
  cachedTokens: number,
  outputTokens: number,
): number {
  const uncached = Math.max(0, promptTokens - cachedTokens);
  return (
    (uncached * model.inputUsdPer1M +
      cachedTokens * model.cachedInputUsdPer1M +
      outputTokens * model.outputUsdPer1M) /
    1_000_000
  );
}

interface PolicyAccumulator {
  cost: number;
  completed: number;
  totalPrompt: number;
  cachedHit: number;
  cacheBustEvents: number;
  dirtyWorkspaceRetryEvents: number;
  totalOutput: number;
}

interface SessionEvalContext {
  models: TraceModelPricing[];
  modelMap: Map<string, TraceModelPricing>;
  modelOrder: string[];
  flagship: PolicyAccumulator;
  stateless: PolicyAccumulator;
  pacegate: PolicyAccumulator;
}

interface ThinkingSampleParams {
  session: TraceSession;
  sessionPgCost: number;
  sessionFlagshipCost: number;
  sessionPgPrompt: number;
  sessionPgOutput: number;
  sessionPgThinking: number;
  hasExplicitThinking: boolean;
  sessionCascadeHops: number;
}

function createPolicyAccumulator(): PolicyAccumulator {
  return {
    cost: 0,
    completed: 0,
    totalPrompt: 0,
    cachedHit: 0,
    cacheBustEvents: 0,
    dirtyWorkspaceRetryEvents: 0,
    totalOutput: 0,
  };
}

function recordPolicyTurn(
  acc: PolicyAccumulator,
  cost: number,
  promptTokens: number,
  cachedTokens: number,
  outputTokens: number,
): void {
  acc.cost += cost;
  acc.totalPrompt += promptTokens;
  acc.cachedHit += cachedTokens;
  acc.totalOutput += outputTokens;
}

function finalizeSummary(acc: PolicyAccumulator, sessionCount: number): PolicyEvaluationSummary {
  return {
    totalCostUsd: round4(acc.cost),
    completionRate: round4(acc.completed / sessionCount),
    totalPromptTokens: acc.totalPrompt,
    cachedHitTokens: acc.cachedHit,
    cacheHitRatePct: acc.totalPrompt > 0 ? round2((acc.cachedHit / acc.totalPrompt) * 100) : 0,
    cacheBustEvents: acc.cacheBustEvents,
    dirtyWorkspaceRetryEvents: acc.dirtyWorkspaceRetryEvents,
    totalOutputTokens: acc.totalOutput,
  };
}

function accumulateFlagshipAndModelCosts(
  turn: TraceTurn,
  isWarmPrefix: boolean,
  flagshipModel: TraceModelPricing,
  perModelCosts: number[],
  ctx: SessionEvalContext,
): number {
  const cached = isWarmPrefix ? turn.stablePrefixTokens : 0;
  const cost = computeTurnCost(flagshipModel, turn.promptTokens, cached, turn.outputTokens);
  recordPolicyTurn(ctx.flagship, cost, turn.promptTokens, cached, turn.outputTokens);
  for (const [mIdx, model] of ctx.models.entries()) {
    perModelCosts[mIdx] =
      perModelCosts[mIdx]! + computeTurnCost(model, turn.promptTokens, cached, turn.outputTokens);
  }
  return cost;
}

function evaluateStatelessTurn(
  turn: TraceTurn,
  isWarmPrefix: boolean,
  sawWorkspaceWrite: boolean,
  prevModel: string | null,
  ctx: SessionEvalContext,
): string {
  // Stateless mid-thread router: swapping models on warm thread busts KV-cache prefix.
  const model = ctx.modelMap.get(turn.statelessModelId)!;
  const swapped = prevModel !== null && prevModel !== turn.statelessModelId;
  const cached = isWarmPrefix && !swapped ? turn.stablePrefixTokens : 0;
  if (swapped) {
    ctx.stateless.cacheBustEvents += 1;
  }
  if (turn.statelessBlindRetry && sawWorkspaceWrite) {
    ctx.stateless.dirtyWorkspaceRetryEvents += 1;
  }
  const cost = computeTurnCost(model, turn.promptTokens, cached, turn.outputTokens);
  recordPolicyTurn(ctx.stateless, cost, turn.promptTokens, cached, turn.outputTokens);
  return turn.statelessModelId;
}

function evaluatePaceGateTurn(
  turn: TraceTurn,
  prevMainModel: string | null,
  ctx: SessionEvalContext,
): { nextMainModel: string | null; cost: number; cascadeHop: number } {
  // PaceGate cache-safe routing: main thread keeps model fixed; model tier switches occur
  // only in ephemeral isolated/cascade workers (clean boundary).
  const model = ctx.modelMap.get(turn.pacegateModelId)!;
  let cached = 0;
  let nextMainModel = prevMainModel;
  let cascadeHop = 0;

  if (turn.boundary === "main_thread") {
    const swappedMain = prevMainModel !== null && prevMainModel !== turn.pacegateModelId;
    if (swappedMain) {
      ctx.pacegate.cacheBustEvents += 1;
    } else if (prevMainModel !== null) {
      cached = turn.stablePrefixTokens;
    }
    nextMainModel = turn.pacegateModelId;
  } else if (turn.boundary === "cascade_worker") {
    cascadeHop = 1;
  }

  const cost = computeTurnCost(model, turn.promptTokens, cached, turn.outputTokens);
  recordPolicyTurn(ctx.pacegate, cost, turn.promptTokens, cached, turn.outputTokens);
  return { nextMainModel, cost, cascadeHop };
}

function buildThinkingSample(params: ThinkingSampleParams): ThinkingEvalSample {
  const { session, sessionCascadeHops, hasExplicitThinking } = params;
  return {
    id: session.id,
    bucket: session.bucket,
    completion: session.pacegateCompleted ? 1 : 0,
    outputTokens: params.sessionPgOutput,
    ...(hasExplicitThinking ? { thinkingTokens: params.sessionPgThinking } : {}),
    totalTokens: params.sessionPgPrompt + params.sessionPgOutput,
    costUsd: round4(params.sessionPgCost),
    baselineCompletion: session.modelOutcomes[session.flagshipModelId] ? 1 : 0,
    baselineCostUsd: round4(params.sessionFlagshipCost),
    falseClarifyOrIsolate: session.falseClarifyOrIsolate,
    reworkCount: session.reworkCount,
    cascadeHops: sessionCascadeHops,
    ...(sessionCascadeHops > 0 ? { cascadeSucceeded: session.pacegateCompleted } : {}),
  };
}

const TIER_RANK: Readonly<Record<TraceModelPricing["tier"], number>> = {
  fast: 0,
  balanced: 1,
  flagship: 2,
};

function turnSelectionRank(
  turn: TraceTurn,
  modelMap: ReadonlyMap<string, TraceModelPricing>,
): [number, number] {
  const tier = modelMap.get(turn.pacegateModelId)!.tier;
  const workerRank = turn.boundary === "main_thread" ? 0 : 1;
  return [TIER_RANK[tier], workerRank];
}

function selectEffectivePaceGateModelId(
  sortedTurns: readonly TraceTurn[],
  modelMap: ReadonlyMap<string, TraceModelPricing>,
): string {
  let bestTurn = sortedTurns[0]!;
  let [bestTier, bestWorker] = turnSelectionRank(bestTurn, modelMap);
  for (const turn of sortedTurns.slice(1)) {
    const [tier, worker] = turnSelectionRank(turn, modelMap);
    if (tier > bestTier || (tier === bestTier && worker >= bestWorker)) {
      bestTurn = turn;
      bestTier = tier;
      bestWorker = worker;
    }
  }
  return bestTurn.pacegateModelId;
}

function evaluateSession(
  session: TraceSession,
  ctx: SessionEvalContext,
): { turnCount: number; thinkingSample: ThinkingEvalSample; routingTrial: RoutingTrial } {
  const flagshipModel = ctx.modelMap.get(session.flagshipModelId)!;
  const sortedTurns = [...session.turns].sort((a, b) => a.turnIndex - b.turnIndex);
  const perModelCosts = ctx.models.map(() => 0);

  let sessionFlagshipCost = 0;
  let sessionPgCost = 0;
  let sessionPgPrompt = 0;
  let sessionPgOutput = 0;
  let sessionPgThinking = 0;
  let hasExplicitThinking = false;
  let sessionCascadeHops = 0;
  let sawWorkspaceWrite = false;
  let prevStatelessModel: string | null = null;
  let prevPgMainModel: string | null = null;

  for (const [idx, turn] of sortedTurns.entries()) {
    const isWarmPrefix = idx > 0;
    sessionFlagshipCost += accumulateFlagshipAndModelCosts(
      turn,
      isWarmPrefix,
      flagshipModel,
      perModelCosts,
      ctx,
    );
    if (turn.hasWorkspaceSideEffect) {
      sawWorkspaceWrite = true;
    }
    prevStatelessModel = evaluateStatelessTurn(
      turn,
      isWarmPrefix,
      sawWorkspaceWrite,
      prevStatelessModel,
      ctx,
    );
    const pgTurn = evaluatePaceGateTurn(turn, prevPgMainModel, ctx);
    prevPgMainModel = pgTurn.nextMainModel;
    sessionPgCost += pgTurn.cost;
    sessionCascadeHops += pgTurn.cascadeHop;

    sessionPgPrompt += turn.promptTokens;
    sessionPgOutput += turn.outputTokens;
    if (turn.thinkingTokens !== undefined) {
      hasExplicitThinking = true;
      sessionPgThinking += turn.thinkingTokens;
    }
  }

  if (session.modelOutcomes[session.flagshipModelId]) ctx.flagship.completed += 1;
  if (session.statelessCompleted) ctx.stateless.completed += 1;
  if (session.pacegateCompleted) ctx.pacegate.completed += 1;

  const effectiveModel = selectEffectivePaceGateModelId(sortedTurns, ctx.modelMap);
  const selected = Math.max(ctx.modelOrder.indexOf(effectiveModel), 0);

  return {
    turnCount: sortedTurns.length,
    thinkingSample: buildThinkingSample({
      session,
      sessionPgCost,
      sessionFlagshipCost,
      sessionPgPrompt,
      sessionPgOutput,
      sessionPgThinking,
      hasExplicitThinking,
      sessionCascadeHops,
    }),
    routingTrial: {
      dataset: session.dataset,
      difficulty: session.difficulty,
      correct: ctx.modelOrder.map((mId) => Boolean(session.modelOutcomes[mId])),
      costs: perModelCosts.map((c) => round4(c)),
      selected,
    },
  };
}

function resolveDefaultDisclaimer(isEmpirical: boolean): string {
  if (isEmpirical) {
    return "Derived from anonymized real-trace records; verify methodology and pricing snapshot before citing.";
  }
  return "Synthetic pipeline verification fixture only. Do NOT cite these numbers as empirical savings or production benchmarks.";
}

function formatSignedPct(value: number | null): string {
  if (value === null) return "n/a";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

function formatRatio(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(4);
}

export function evaluateTraceDataset(input: unknown): TraceBenchmarkReport {
  const dataset = TraceDatasetSchema.parse(input);
  const ctx: SessionEvalContext = {
    models: dataset.models,
    modelMap: new Map(dataset.models.map((m) => [m.id, m])),
    modelOrder: dataset.models.map((m) => m.id),
    flagship: createPolicyAccumulator(),
    stateless: createPolicyAccumulator(),
    pacegate: createPolicyAccumulator(),
  };

  let turnCount = 0;
  const thinkingSamples: ThinkingEvalSample[] = [];
  const routingTrials: RoutingTrial[] = [];

  for (const session of dataset.sessions) {
    const result = evaluateSession(session, ctx);
    turnCount += result.turnCount;
    thinkingSamples.push(result.thinkingSample);
    routingTrials.push(result.routingTrial);
  }

  const sessionCount = dataset.sessions.length;
  const fixedFlagship = finalizeSummary(ctx.flagship, sessionCount);
  const statelessMidThreadRouter = finalizeSummary(ctx.stateless, sessionCount);
  const pacegateCacheSafe = finalizeSummary(ctx.pacegate, sessionCount);

  const isEmpirical = dataset.provenance === "real-trace";
  const banner = isEmpirical
    ? "[REAL-TRACE EMPIRICAL REPORT]"
    : "[SYNTHETIC FIXTURE — NOT EMPIRICAL BENCHMARK DATA]";
  const disclaimer = dataset.disclaimer ?? resolveDefaultDisclaimer(isEmpirical);

  const pctDelta = (value: number, baseline: number): number | null =>
    baseline > 0 ? round2(((value - baseline) / baseline) * 100) : null;

  return {
    name: dataset.name,
    provenance: dataset.provenance,
    isEmpirical,
    banner,
    disclaimer,
    sessionCount,
    turnCount,
    providers: dataset.providers,
    fixedFlagship,
    statelessMidThreadRouter,
    pacegateCacheSafe,
    costDeltaVsFlagshipPct: pctDelta(pacegateCacheSafe.totalCostUsd, fixedFlagship.totalCostUsd),
    costDeltaVsStatelessPct: pctDelta(pacegateCacheSafe.totalCostUsd, statelessMidThreadRouter.totalCostUsd),
    optimalThinking: evaluateOptimalThinking(thinkingSamples),
    routingBenchmark: benchmarkRouting(routingTrials),
  };
}

export function formatTraceReportMarkdown(report: TraceBenchmarkReport): string {
  return [
    `# ${report.banner}`,
    "",
    `> **Dataset**: ${report.name} (\`${report.provenance}\`, ${report.sessionCount} sessions / ${report.turnCount} turns)`,
    `> **Notice**: ${report.disclaimer}`,
    "",
    "| Policy | Cost (USD) | Completion | KV-Cache Hit | Cache Busts | Dirty Retries |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    `| Fixed Flagship | $${report.fixedFlagship.totalCostUsd.toFixed(4)} | ${(report.fixedFlagship.completionRate * 100).toFixed(1)}% | ${report.fixedFlagship.cacheHitRatePct.toFixed(2)}% | ${report.fixedFlagship.cacheBustEvents} | ${report.fixedFlagship.dirtyWorkspaceRetryEvents} |`,
    `| Stateless Mid-Thread Router | $${report.statelessMidThreadRouter.totalCostUsd.toFixed(4)} | ${(report.statelessMidThreadRouter.completionRate * 100).toFixed(1)}% | ${report.statelessMidThreadRouter.cacheHitRatePct.toFixed(2)}% | ${report.statelessMidThreadRouter.cacheBustEvents} | ${report.statelessMidThreadRouter.dirtyWorkspaceRetryEvents} |`,
    `| PaceGate Cache-Safe | $${report.pacegateCacheSafe.totalCostUsd.toFixed(4)} | ${(report.pacegateCacheSafe.completionRate * 100).toFixed(1)}% | ${report.pacegateCacheSafe.cacheHitRatePct.toFixed(2)}% | ${report.pacegateCacheSafe.cacheBustEvents} | ${report.pacegateCacheSafe.dirtyWorkspaceRetryEvents} |`,
    "",
    `- **PaceGate cost delta vs Fixed Flagship**: ${formatSignedPct(report.costDeltaVsFlagshipPct)}`,
    `- **PaceGate cost delta vs Stateless Router**: ${formatSignedPct(report.costDeltaVsStatelessPct)}`,
    `- **OptimalThinkingBench**: \`AUC_OAC=${report.optimalThinking.aucOac}\`, \`Score_ut=${report.optimalThinking.scoreUt}\`, \`F1_otb=${report.optimalThinking.f1Otb}\`, \`gainOverBaseline=${report.optimalThinking.gainOverBaseline}\``,
    `- **LLMRouterBench ratios**: \`Gain@R=${formatRatio(report.routingBenchmark.gainAtR)}\`, \`Gain@B=${formatRatio(report.routingBenchmark.gainAtB)}\`, \`Gap@O=${formatRatio(report.routingBenchmark.gapAtO)}\``,
  ].join("\n");
}
