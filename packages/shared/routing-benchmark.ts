/** Offline, fully observed outcomes. Model indices follow one fixed pool order. */
export interface RoutingTrial {
  dataset: string;
  difficulty?: string;
  correct: readonly boolean[];
  costs?: readonly number[];
  selected: number;
}

export interface RoutingBenchmarkOptions {
  /** Weight applied to normalized cost in cost-weighted utility (`avgAcc - costWeight * normCost`). Default `0.25`. */
  costWeight?: number;
}

export interface RoutingStratumSummary {
  count: number;
  avgAcc: number;
  singleAcc: number[];
  bestIndex: number;
  randomAcc: number;
  oracleAcc: number;
  avgCost: number | null;
  singleCost: number[] | null;
}

export interface ParetoPoint {
  kind: "router" | "model";
  modelIndex?: number;
  avgAcc: number;
  avgCost: number;
}

const DEFAULT_COST_WEIGHT = 0.25;
const mean = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;

function validateRoutingTrial(row: RoutingTrial, size: number, hasCosts: boolean): void {
  if (
    !row.dataset.trim() ||
    row.correct.length !== size ||
    !Number.isInteger(row.selected) ||
    typeof row.correct[row.selected] !== "boolean" ||
    Array.from(row.correct).some((value) => typeof value !== "boolean")
  ) {
    throw new RangeError("Incomplete routing trial");
  }
  if (row.difficulty !== undefined && (typeof row.difficulty !== "string" || !row.difficulty.trim())) {
    throw new RangeError("Invalid trial difficulty");
  }
  if (hasCosts) {
    if (
      !Array.isArray(row.costs) ||
      row.costs.length !== size ||
      Array.from(row.costs).some((c) => typeof c !== "number" || !Number.isFinite(c) || c < 0)
    ) {
      throw new RangeError("Incomplete routing trial costs");
    }
  }
}

function summarizeStratum(rows: readonly RoutingTrial[], size: number, hasCosts: boolean): RoutingStratumSummary {
  const singleAcc = Array.from({ length: size }, (_, i) => mean(rows.map((row) => Number(row.correct[i]))));
  const bestIndex = singleAcc.indexOf(Math.max(...singleAcc));
  const avgAcc = mean(rows.map((row) => Number(row.correct[row.selected])));
  const randomAcc = mean(rows.map((row) => mean(row.correct.map(Number))));
  const oracleAcc = mean(rows.map((row) => Number(row.correct.includes(true))));
  const avgCost = hasCosts ? mean(rows.map((row) => row.costs![row.selected]!)) : null;
  const singleCost = hasCosts
    ? Array.from({ length: size }, (_, i) => mean(rows.map((row) => row.costs![i]!)))
    : null;
  return { count: rows.length, avgAcc, singleAcc, bestIndex, randomAcc, oracleAcc, avgCost, singleCost };
}

function computeParetoFrontier(points: readonly ParetoPoint[]): ParetoPoint[] {
  const nonDominated = points.filter(
    (candidate, idx) =>
      !points.some(
        (other, otherIdx) =>
          otherIdx !== idx &&
          other.avgAcc >= candidate.avgAcc &&
          other.avgCost <= candidate.avgCost &&
          (other.avgAcc > candidate.avgAcc || other.avgCost < candidate.avgCost),
      ),
  );
  return nonDominated.sort((a, b) => {
    if (a.avgCost !== b.avgCost) return a.avgCost - b.avgCost;
    if (a.avgAcc !== b.avgAcc) return b.avgAcc - a.avgAcc;
    if (a.kind !== b.kind) return a.kind === "router" ? -1 : 1;
    return (a.modelIndex ?? -1) - (b.modelIndex ?? -1);
  });
}

/** Evaluates offline routing accuracy, cost-weighted utility, stratified breakdowns, and Pareto frontier. */
export function benchmarkRouting(trials: readonly RoutingTrial[], options?: RoutingBenchmarkOptions) {
  const size = trials[0]?.correct.length;
  if (!size) throw new RangeError("Expected a nonempty outcome matrix");
  const costWeight = options?.costWeight ?? DEFAULT_COST_WEIGHT;
  if (!Number.isFinite(costWeight) || costWeight < 0) throw new RangeError("Invalid cost weight");

  const hasCosts = trials.some((row) => row.costs !== undefined);
  const hasDifficulty = trials.some((row) => row.difficulty !== undefined);
  const groups = new Map<string, RoutingTrial[]>();
  const difficultyGroups = new Map<string, RoutingTrial[]>();

  for (const row of trials) {
    validateRoutingTrial(row, size, hasCosts);
    const rows = groups.get(row.dataset) ?? [];
    rows.push(row);
    groups.set(row.dataset, rows);
    if (hasDifficulty) {
      const diffKey = row.difficulty?.trim() || "unspecified";
      const diffRows = difficultyGroups.get(diffKey) ?? [];
      diffRows.push(row);
      difficultyGroups.set(diffKey, diffRows);
    }
  }

  const datasets = [...groups.values()];
  const scores = (score: (row: RoutingTrial) => number) => datasets.map((rows) => mean(rows.map(score)));
  const singles = Array.from({ length: size }, (_, i) => scores((row) => Number(row.correct[i])));
  const averages = singles.map(mean);
  const bestIndex = averages.indexOf(Math.max(...averages));
  const selected = scores((row) => Number(row.correct[row.selected]));
  const avgAcc = mean(selected);
  // Exact expected accuracy under uniform random selection, without sampling noise.
  const random = scores((row) => mean(row.correct.map(Number)));
  const oracle = scores((row) => Number(row.correct.includes(true)));
  const relative = (base: number[], sign = 1) =>
    base.includes(0) ? null : mean(base.map((value, i) => sign * (selected[i]! / value - 1)));

  const byDataset: Record<string, RoutingStratumSummary> = {};
  for (const [datasetKey, rows] of groups.entries()) {
    byDataset[datasetKey] = summarizeStratum(rows, size, hasCosts);
  }
  const byDifficulty: Record<string, RoutingStratumSummary> = {};
  if (hasDifficulty) {
    for (const [diffKey, rows] of difficultyGroups.entries()) {
      byDifficulty[diffKey] = summarizeStratum(rows, size, hasCosts);
    }
  }

  let avgCost: number | null = null;
  let singleCost: number[] | null = null;
  let bestCost: number | null = null;
  let costSavingsVsBest: number | null = null;
  let costWeightedScore: number | null = null;
  let singleCostWeightedScore: number[] | null = null;
  let paretoFrontier: ParetoPoint[] = [];
  let routerOnParetoFrontier: boolean | null = null;

  if (hasCosts) {
    avgCost = mean(scores((row) => row.costs![row.selected]!));
    singleCost = Array.from({ length: size }, (_, i) => mean(scores((row) => row.costs![i]!)));
    bestCost = singleCost[bestIndex]!;
    costSavingsVsBest = bestCost > 0 ? 1 - avgCost / bestCost : null;
    const maxCost = Math.max(avgCost, ...singleCost);
    const normCost = (c: number) => (maxCost > 0 ? c / maxCost : 0);
    costWeightedScore = avgAcc - costWeight * normCost(avgCost);
    singleCostWeightedScore = averages.map((acc, i) => acc - costWeight * normCost(singleCost![i]!));
    const points: ParetoPoint[] = [
      ...averages.map((acc, i) => ({ kind: "model" as const, modelIndex: i, avgAcc: acc, avgCost: singleCost![i]! })),
      { kind: "router" as const, avgAcc, avgCost },
    ];
    paretoFrontier = computeParetoFrontier(points);
    routerOnParetoFrontier = paretoFrontier.some((point) => point.kind === "router");
  }

  return {
    avgAcc,
    bestIndex,
    singleAcc: averages,
    randomAcc: mean(random),
    oracleAcc: mean(oracle),
    gainAtR: relative(random),
    gainAtB: relative(singles[bestIndex]!),
    gapAtO: relative(oracle, -1),
    byDataset,
    byDifficulty,
    avgCost,
    singleCost,
    bestCost,
    costSavingsVsBest,
    costWeightedScore,
    singleCostWeightedScore,
    paretoFrontier,
    routerOnParetoFrontier,
  };
}

/** Independent fixed windows. A pool may represent several models sharing an account. */
export interface QuotaWindow {
  pool: string;
  reserve?: number;
  capacity: number;
  remaining: number;
  resetsAt: number;
  periodMs: number;
}

export interface ReplayChoice {
  model: string;
  pool: string;
  units: number;
  /** Optional relative or monetary cost per invocation used for headroom cost-penalty ranking. */
  cost?: number;
}

export interface ReplayTask {
  critical?: boolean;
  at: number;
  /** Ordered model candidates, with demand in the pool's own integer units. */
  choices: readonly ReplayChoice[];
}

export interface ReplayQuotaOptions {
  /** Relative cost penalty weight subtracted from normalized headroom score under `"headroom"` policy. Default `0.25`. */
  costPenaltyWeight?: number;
  /** Optional fixed cost denominator for stable IIA headroom ranking across tasks. */
  referenceMaxCost?: number;
}

function resolveHeadroomMaxCost(
  candidates: ReadonlyArray<{ choice: ReplayChoice }>,
  eligible: ReadonlyArray<{ choice: ReplayChoice }>,
  referenceMaxCost: number | undefined,
): number {
  if (!eligible.every((candidate) => candidate.choice.cost !== undefined)) return 0;
  if (referenceMaxCost !== undefined) return referenceMaxCost;
  if (candidates.every((candidate) => candidate.choice.cost !== undefined)) {
    return Math.max(...candidates.map((candidate) => candidate.choice.cost!));
  }
  return Math.max(...eligible.map((candidate) => candidate.choice.cost!));
}

function validateWindow(w: QuotaWindow, start: number) {
  const reserve = w.reserve ?? 0;
  if (!Number.isSafeInteger(reserve) || reserve < 0 || reserve > w.capacity) {
    throw new RangeError("Invalid reserve");
  }
  if (!w.pool.trim() || ![w.capacity, w.remaining, w.resetsAt, w.periodMs].every(Number.isSafeInteger) ||
      w.capacity <= 0 || w.remaining < 0 || w.remaining > w.capacity ||
      w.periodMs <= 0 || w.resetsAt <= start || w.resetsAt - start > w.periodMs) {
    throw new RangeError("Invalid quota snapshot");
  }
}

function advance(window: QuotaWindow, at: number) {
  if (at < window.resetsAt) return;
  const periods = Math.floor((at - window.resetsAt) / window.periodMs) + 1;
  window.resetsAt += periods * window.periodMs;
  if (!Number.isSafeInteger(window.resetsAt)) throw new RangeError("Reset time overflow");
  window.remaining = window.capacity;
}

/** Charge at arrival. A blocked request is recorded once and never silently retried. */
export function replayQuota(
  start: number,
  initial: readonly QuotaWindow[],
  tasks: readonly ReplayTask[],
  policy: "ordered" | "headroom" = "ordered",
  options?: ReplayQuotaOptions,
) {
  if (!Number.isSafeInteger(start) || start < 0) throw new RangeError("Invalid start");
  if (policy !== "ordered" && policy !== "headroom") throw new RangeError("Invalid quota policy");
  const costPenaltyWeight = options?.costPenaltyWeight ?? DEFAULT_COST_WEIGHT;
  if (!Number.isFinite(costPenaltyWeight) || costPenaltyWeight < 0) {
    throw new RangeError("Invalid cost penalty weight");
  }
  const referenceMaxCost = options?.referenceMaxCost;
  if (referenceMaxCost !== undefined && (!Number.isFinite(referenceMaxCost) || referenceMaxCost <= 0)) {
    throw new RangeError("Invalid reference max cost");
  }
  const windows = initial.map((w) => ({ ...w }));
  const pools = new Map<string, QuotaWindow[]>();
  for (const window of windows) {
    validateWindow(window, start);
    const pool = pools.get(window.pool) ?? [];
    if (pool.some((w) => w.periodMs === window.periodMs)) throw new RangeError("Duplicate window");
    pool.push(window);
    pools.set(window.pool, pool);
  }
  let clock = start;
  let hasAnyCost = false;
  let missingSelectedCost = false;
  let totalCost = 0;
  const decisions = tasks.map((task) => {
    if (!Number.isSafeInteger(task.at) || task.at < clock || !task.choices.length) {
      throw new RangeError("Expected ordered requests with candidates");
    }
    clock = task.at;
    for (const w of windows) advance(w, clock);
    const candidates = task.choices.map((choice) => {
      const pool = pools.get(choice.pool);
      if (!pool || !choice.model.trim() || !Number.isSafeInteger(choice.units) || choice.units <= 0) {
        throw new RangeError("Invalid quota candidate");
      }
      if (choice.cost !== undefined && (typeof choice.cost !== "number" || !Number.isFinite(choice.cost) || choice.cost < 0)) {
        throw new RangeError("Invalid quota candidate cost");
      }
      if (choice.cost !== undefined) hasAnyCost = true;
      const headroom = Math.min(
        ...pool.map((w) => {
          const floor = task.critical === true ? 0 : (w.reserve ?? 0);
          return (w.remaining - choice.units - floor) / w.capacity;
        }),
      );
      return { choice, pool, headroom };
    });
    const eligible = candidates.filter((candidate) => candidate.headroom >= 0);
    if (policy === "headroom" && eligible.length > 1) {
      // Apply cost-penalty ranking only when every eligible candidate in the round has an explicit cost;
      // use referenceMaxCost (or full candidate set maxCost when all candidates are priced) for IIA stability.
      const maxCost = resolveHeadroomMaxCost(candidates, eligible, referenceMaxCost);
      const scored = eligible.map((candidate) => ({
        candidate,
        effectiveScore:
          maxCost > 0
            ? candidate.headroom - costPenaltyWeight * (candidate.choice.cost! / maxCost)
            : candidate.headroom,
      }));
      scored.sort((a, b) => b.effectiveScore - a.effectiveScore);
      eligible.splice(0, eligible.length, ...scored.map((entry) => entry.candidate));
    }
    const match = eligible[0];
    if (!match) return null;
    for (const w of match.pool) w.remaining -= match.choice.units;
    // Total cost is reported only when every executed decision has a defined cost; missing cost stays unknown (null).
    if (match.choice.cost === undefined) {
      missingSelectedCost = true;
    } else {
      totalCost += match.choice.cost;
    }
    return match.choice.model;
  });
  return {
    decisions,
    blocked: decisions.filter((model) => model === null).length,
    totalCost: hasAnyCost && !missingSelectedCost ? totalCost : null,
    windows,
  };
}
