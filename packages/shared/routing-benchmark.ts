/** Offline, fully observed outcomes. Model indices follow one fixed pool order. */
export interface RoutingTrial {
  dataset: string;
  correct: readonly boolean[];
  selected: number;
}

const mean = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;

export function benchmarkRouting(trials: readonly RoutingTrial[]) {
  const size = trials[0]?.correct.length;
  if (!size) throw new RangeError("Expected a nonempty outcome matrix");
  const groups = new Map<string, RoutingTrial[]>();
  for (const row of trials) {
    if (!row.dataset.trim() || row.correct.length !== size || !Number.isInteger(row.selected) ||
        typeof row.correct[row.selected] !== "boolean" ||
        Array.from(row.correct).some(value => typeof value !== "boolean")) {
      throw new RangeError("Incomplete routing trial");
    }
    const rows = groups.get(row.dataset) ?? [];
    rows.push(row);
    groups.set(row.dataset, rows);
  }
  const datasets = [...groups.values()];
  const scores = (score: (row: RoutingTrial) => number) =>
    datasets.map(rows => mean(rows.map(score)));
  const singles = Array.from({ length: size }, (_, i) => scores(row => Number(row.correct[i])));
  const averages = singles.map(mean);
  const bestIndex = averages.indexOf(Math.max(...averages));
  const selected = scores(row => Number(row.correct[row.selected]));
  // Exact expected accuracy under uniform random selection, without sampling noise.
  const random = scores(row => mean(row.correct.map(Number)));
  const oracle = scores(row => Number(row.correct.includes(true)));
  const relative = (base: number[], sign = 1) => base.includes(0) ? null :
    mean(base.map((value, i) => sign * (selected[i] / value - 1)));
  return {
    avgAcc: mean(selected), bestIndex, singleAcc: averages,
    randomAcc: mean(random), oracleAcc: mean(oracle),
    gainAtR: relative(random), gainAtB: relative(singles[bestIndex]), gapAtO: relative(oracle, -1),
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

export interface ReplayTask {
  critical?: boolean;
  at: number;
  /** Ordered model candidates, with demand in the pool's own integer units. */
  choices: readonly { model: string; pool: string; units: number }[];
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
export function replayQuota(start: number, initial: readonly QuotaWindow[], tasks: readonly ReplayTask[], policy: "ordered" | "headroom" = "ordered") {
  if (!Number.isSafeInteger(start) || start < 0) throw new RangeError("Invalid start");
  if (policy !== "ordered" && policy !== "headroom") throw new RangeError("Invalid quota policy");
  const windows = initial.map(w => ({ ...w }));
  const pools = new Map<string, QuotaWindow[]>();
  for (const window of windows) {
    validateWindow(window, start);
    const pool = pools.get(window.pool) ?? [];
    if (pool.some(w => w.periodMs === window.periodMs)) throw new RangeError("Duplicate window");
    pool.push(window);
    pools.set(window.pool, pool);
  }
  let clock = start;
  const decisions = tasks.map(task => {
    if (!Number.isSafeInteger(task.at) || task.at < clock || !task.choices.length) {
      throw new RangeError("Expected ordered requests with candidates");
    }
    clock = task.at;
    for (const w of windows) advance(w, clock);
    const candidates = task.choices.map(choice => {
      const pool = pools.get(choice.pool);
      if (!pool || !choice.model.trim() || !Number.isSafeInteger(choice.units) || choice.units <= 0) {
        throw new RangeError("Invalid quota candidate");
      }
      const score = Math.min(...pool.map(w => {
        const floor = task.critical === true ? 0 : (w.reserve ?? 0);
        return (w.remaining - choice.units - floor) / w.capacity;
      }));
      return { choice, pool, score };
    });
    const eligible = candidates.filter(candidate => candidate.score >= 0);
    if (policy === "headroom") eligible.sort((a, b) => b.score - a.score);
    const match = eligible[0];
    if (!match) return null;
    for (const w of match.pool) w.remaining -= match.choice.units;
    return match.choice.model;
  });
  return { decisions, blocked: decisions.filter(model => model === null).length, windows };
}
