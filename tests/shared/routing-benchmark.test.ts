import { expect, it } from "vitest";
import { benchmarkRouting, replayQuota } from "../../packages/shared/routing-benchmark.ts";

const a = { dataset: "a", correct: [true, false], selected: 0 };
const b = { dataset: "b", correct: [false, true], selected: 1 };

it("weights datasets equally and selects one global best model", () => {
  const report = benchmarkRouting([a, b, { ...a, dataset: "b", selected: 1 }]);
  expect(report).toMatchObject({
    avgAcc: 0.75, singleAcc: [0.75, 0.25], bestIndex: 0, randomAcc: 0.5,
    oracleAcc: 1, gainAtR: 0.5, gainAtB: 0, gapAtO: 0.25,
  });
  expect(benchmarkRouting([a, b]).gainAtB).toBeNull();
  expect(benchmarkRouting([{ ...a, correct: [false, false] }])).toMatchObject({
    gainAtR: null, gainAtB: null, gapAtO: null,
  });
});

it("rejects missing outcomes and invalid selections", () => {
  expect(() => benchmarkRouting([])).toThrow();
  expect(() => benchmarkRouting([a, { ...b, correct: [true] }])).toThrow();
  expect(() => benchmarkRouting([{ ...a, selected: -1 }])).toThrow();
});

const short = { pool: "x", capacity: 2, remaining: 1, periodMs: 10, resetsAt: 10 };
const long = { ...short, remaining: 2, periodMs: 30, resetsAt: 30 };
const x = { model: "one", pool: "x", units: 1 };
const y = { model: "two", pool: "y", units: 1 };

it("shares windows across models and debits all windows atomically", () => {
  const report = replayQuota(0, [short, long, { ...short, pool: "y" }], [
    { at: 0, choices: [x] },
    { at: 0, choices: [{ ...x, model: "other" }, y] },
    { at: 10, choices: [x] },
    { at: 11, choices: [x] },
  ]);
  expect(report.decisions).toEqual(["one", "two", "one", null]);
  expect(report.blocked).toBe(1);
  expect(report.windows.map(w => w.remaining)).toEqual([1, 0, 2]);
  expect(short.remaining).toBe(1);
});

it("advances across idle periods including an exact reset", () => {
  const result = replayQuota(0, [short], [{ at: 100, choices: [{ ...x, units: 2 }] }]);
  expect(result.windows[0]).toMatchObject({ remaining: 0, resetsAt: 110 });
});

it("rejects stale snapshots, invalid demand, unknown pools and time reversal", () => {
  expect(() => replayQuota(10, [short], [])).toThrow();
  expect(() => replayQuota(0, [short], [{ at: 1, choices: [x, y] }])).toThrow();
  expect(() => replayQuota(0, [short], [{ at: 1, choices: [{ ...x, units: 0 }] }])).toThrow();
  expect(() => replayQuota(0, [short], [2, 1].map(at => ({ at, choices: [x] })))).toThrow();
});

it("balances by bottleneck fraction, preserves ties and protects critical work", () => {
  const windows = [long, { ...short, reserve: 1 }, { ...short, pool: "y" }];
  const choices = [x, y];
  const result = replayQuota(0, windows, [
    { at: 0, choices }, { at: 0, choices }, { at: 0, choices, critical: true },
    { at: 10, choices }, { at: 10, choices },
  ], "headroom");
  expect(result.decisions).toEqual(["two", null, "one", "two", "one"]);
  expect(result.windows.map(w => w.remaining)).toEqual([0, 1, 1]);
  expect(replayQuota(0, windows, [{ at: 0, choices: [x] }]).blocked).toBe(1);
});

it("validates window identity, bounds and complete inputs", () => {
  for (const patch of [{ reserve: -1 }, { reserve: 3 }, { reserve: 0.1 }, { remaining: 3 },
    { resetsAt: 11 }, { pool: " " }, { capacity: NaN }]) {
    expect(() => replayQuota(0, [{ ...short, ...patch }], [])).toThrow(RangeError);
  }
  expect(() => replayQuota(0, [short, short], [])).toThrow(RangeError);
  for (const choices of [[], [{ ...x, model: " " }], [{ ...x, units: 0.5 }]]) {
    expect(() => replayQuota(0, [short], [{ at: 0, choices }])).toThrow(RangeError);
  }
  for (const patch of [{ dataset: " " }, { selected: 2 }, { correct: Array<boolean>(2) }]) {
    expect(() => benchmarkRouting([{ ...a, ...patch }])).toThrow(RangeError);
  }
  const run = (at: number) => replayQuota(0, [short], [{ at, choices: [x] }]);
  expect(run(103).windows[0].resetsAt).toBe(110);
  expect(() => run(Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
});

it("rejects invalid policy values and enforces reserve=capacity, low remaining, and ordered critical bypass", () => {
  expect(() => replayQuota(0, [short], [], "invalid" as never)).toThrow(RangeError);

  const fullReserve = { pool: "x", capacity: 3, reserve: 3, remaining: 3, periodMs: 10, resetsAt: 10 };
  const lowRemaining = { pool: "x", capacity: 4, reserve: 2, remaining: 1, periodMs: 10, resetsAt: 10 };
  const nonCritical = replayQuota(0, [fullReserve], [{ at: 0, choices: [x] }], "ordered");
  expect(nonCritical.decisions).toEqual([null]);
  expect(nonCritical.blocked).toBe(1);

  const critical = replayQuota(0, [fullReserve], [{ at: 0, choices: [x], critical: true }], "ordered");
  expect(critical.decisions).toEqual(["one"]);
  expect(critical.windows[0].remaining).toBe(2);

  const belowReserve = replayQuota(
    0,
    [lowRemaining],
    [{ at: 0, choices: [x] }, { at: 0, choices: [x], critical: true }],
    "ordered",
  );
  expect(belowReserve.decisions).toEqual([null, "one"]);
  expect(belowReserve.windows[0].remaining).toBe(0);
});

it("computes cost-weighted utility, stratified breakdowns, and Pareto frontier in benchmarkRouting", () => {
  const trials = [
    { dataset: "ds1", difficulty: "trivial", correct: [true, true], costs: [1, 5], selected: 0 },
    { dataset: "ds1", difficulty: "complex", correct: [false, true], costs: [1, 5], selected: 1 },
    { dataset: "ds2", difficulty: "trivial", correct: [true, true], costs: [1, 5], selected: 0 },
    { dataset: "ds2", difficulty: "complex", correct: [false, true], costs: [1, 5], selected: 1 },
  ];
  const report = benchmarkRouting(trials, { costWeight: 0.25 });
  expect(report.avgAcc).toBe(1);
  expect(report.avgCost).toBe(3);
  expect(report.singleCost).toEqual([1, 5]);
  expect(report.bestIndex).toBe(1);
  expect(report.bestCost).toBe(5);
  expect(report.costSavingsVsBest).toBeCloseTo(0.4, 6);
  expect(report.costWeightedScore).toBeCloseTo(1 - 0.25 * (3 / 5), 6);
  expect(report.singleCostWeightedScore?.[0]).toBeCloseTo(0.5 - 0.25 * (1 / 5), 6);
  expect(report.singleCostWeightedScore?.[1]).toBeCloseTo(1 - 0.25 * 1, 6);
  expect(report.routerOnParetoFrontier).toBe(true);
  expect(report.paretoFrontier.map((p) => p.kind)).toEqual(["model", "router"]);
  expect(report.byDataset.ds1?.avgCost).toBe(3);
  expect(report.byDifficulty.trivial?.avgAcc).toBe(1);
  expect(report.byDifficulty.trivial?.avgCost).toBe(1);
  expect(report.byDifficulty.complex?.avgCost).toBe(5);

  // Dominated router is excluded from Pareto frontier
  const dominated = benchmarkRouting([
    { dataset: "ds1", correct: [true, true], costs: [1, 5], selected: 1 },
  ]);
  expect(dominated.routerOnParetoFrontier).toBe(false);
  expect(dominated.paretoFrontier).toEqual([{ kind: "model", modelIndex: 0, avgAcc: 1, avgCost: 1 }]);

  // Validation guards
  expect(() => benchmarkRouting([{ ...a, costs: [1, 2] }, b])).toThrow(RangeError);
  expect(() => benchmarkRouting([{ ...a, costs: [-1, 2] }])).toThrow(RangeError);
  expect(() => benchmarkRouting([{ ...a, costs: [NaN, 2] }])).toThrow(RangeError);
  expect(() => benchmarkRouting([{ ...a, difficulty: "  " }])).toThrow(RangeError);
  expect(() => benchmarkRouting([a], { costWeight: -0.1 })).toThrow(RangeError);
});

it("applies cost penalty inside headroom policy without blocking quota-feasible choices", () => {
  const ample = [
    { pool: "cheap", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
    { pool: "pricey", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
  ];
  const choices = [
    { model: "flagship", pool: "pricey", units: 1, cost: 5 },
    { model: "fast", pool: "cheap", units: 1, cost: 1 },
  ];
  const withPenalty = replayQuota(0, ample, [{ at: 0, choices }], "headroom", { costPenaltyWeight: 0.25 });
  expect(withPenalty.decisions).toEqual(["fast"]);
  expect(withPenalty.totalCost).toBe(1);

  // When cheap pool headroom falls well below pricey pool beyond the penalty gap, switch to pricey
  const drained = [
    { pool: "cheap", capacity: 10, remaining: 2, periodMs: 10, resetsAt: 10 },
    { pool: "pricey", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
  ];
  const switched = replayQuota(0, drained, [{ at: 0, choices }], "headroom", { costPenaltyWeight: 0.25 });
  expect(switched.decisions).toEqual(["flagship"]);
  expect(switched.totalCost).toBe(5);

  // Zero penalty restores pure headroom tie-breaking (input order)
  const zeroPenalty = replayQuota(0, ample, [{ at: 0, choices }], "headroom", { costPenaltyWeight: 0 });
  expect(zeroPenalty.decisions).toEqual(["flagship"]);

  // Cost penalty never blocks a quota-feasible sole candidate
  const soleExpensive = replayQuota(
    0,
    [{ pool: "pricey", capacity: 1, remaining: 1, periodMs: 10, resetsAt: 10 }],
    [{ at: 0, choices: [{ model: "flagship", pool: "pricey", units: 1, cost: 100 }] }],
    "headroom",
    { costPenaltyWeight: 10 },
  );
  expect(soleExpensive.decisions).toEqual(["flagship"]);
  expect(soleExpensive.blocked).toBe(0);

  expect(() =>
    replayQuota(0, ample, [{ at: 0, choices: [{ model: "bad", pool: "cheap", units: 1, cost: -1 }] }], "headroom"),
  ).toThrow(RangeError);
  expect(() => replayQuota(0, ample, [], "headroom", { costPenaltyWeight: -1 })).toThrow(RangeError);
});

it("gates headroom cost penalty on all eligible candidates being priced and returns null totalCost when selected cost is missing (P2-4)", () => {
  const equalWindows = [
    { pool: "a", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
    { pool: "b", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
  ];

  // Equal headroom [priced, unpriced] -> input order tie-break picks priced (no spurious zero-cost bonus for unpriced).
  const pricedFirst = replayQuota(
    0,
    equalWindows,
    [
      {
        at: 0,
        choices: [
          { model: "priced", pool: "a", units: 1, cost: 5 },
          { model: "unpriced", pool: "b", units: 1 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.25 },
  );
  expect(pricedFirst.decisions).toEqual(["priced"]);
  expect(pricedFirst.totalCost).toBe(5);

  // Equal headroom [unpriced, priced] -> input order tie-break picks unpriced; totalCost stays null (not 0).
  const unpricedFirst = replayQuota(
    0,
    equalWindows,
    [
      {
        at: 0,
        choices: [
          { model: "unpriced", pool: "a", units: 1 },
          { model: "priced", pool: "b", units: 1, cost: 5 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.25 },
  );
  expect(unpricedFirst.decisions).toEqual(["unpriced"]);
  expect(unpricedFirst.totalCost).toBeNull();

  // Higher-headroom unpriced beats lower-headroom priced purely by headroom.
  const unpricedMoreHeadroom = replayQuota(
    0,
    [
      { pool: "a", capacity: 10, remaining: 6, periodMs: 10, resetsAt: 10 },
      { pool: "b", capacity: 10, remaining: 9, periodMs: 10, resetsAt: 10 },
    ],
    [
      {
        at: 0,
        choices: [
          { model: "priced", pool: "a", units: 1, cost: 5 },
          { model: "unpriced", pool: "b", units: 1 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.25 },
  );
  expect(unpricedMoreHeadroom.decisions).toEqual(["unpriced"]);
  expect(unpricedMoreHeadroom.totalCost).toBeNull();

  // Higher-headroom priced beats lower-headroom unpriced purely by headroom.
  const pricedMoreHeadroom = replayQuota(
    0,
    [
      { pool: "a", capacity: 10, remaining: 9, periodMs: 10, resetsAt: 10 },
      { pool: "b", capacity: 10, remaining: 6, periodMs: 10, resetsAt: 10 },
    ],
    [
      {
        at: 0,
        choices: [
          { model: "unpriced", pool: "b", units: 1 },
          { model: "priced", pool: "a", units: 1, cost: 5 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.25 },
  );
  expect(pricedMoreHeadroom.decisions).toEqual(["priced"]);
  expect(pricedMoreHeadroom.totalCost).toBe(5);

  // Multi-task replay mixing priced selection and unpriced selection -> totalCost is null.
  const mixedTasks = replayQuota(
    0,
    equalWindows,
    [
      { at: 0, choices: [{ model: "priced", pool: "a", units: 1, cost: 5 }] },
      { at: 1, choices: [{ model: "unpriced", pool: "b", units: 1 }] },
    ],
    "headroom",
  );
  expect(mixedTasks.decisions).toEqual(["priced", "unpriced"]);
  expect(mixedTasks.totalCost).toBeNull();

  // Ineligible unpriced candidate does not suppress cost penalty among eligible priced candidates.
  const ineligibleUnpriced = replayQuota(
    0,
    [
      { pool: "empty", capacity: 10, remaining: 0, periodMs: 10, resetsAt: 10 },
      { pool: "pricey", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
      { pool: "cheap", capacity: 10, remaining: 10, periodMs: 10, resetsAt: 10 },
    ],
    [
      {
        at: 0,
        choices: [
          { model: "unpriced-exhausted", pool: "empty", units: 1 },
          { model: "pricey", pool: "pricey", units: 1, cost: 5 },
          { model: "cheap", pool: "cheap", units: 1, cost: 1 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.25 },
  );
  expect(ineligibleUnpriced.decisions).toEqual(["cheap"]);
  expect(ineligibleUnpriced.totalCost).toBe(1);
});

it("keeps headroom cost-penalty ranking IIA-invariant when a pricey third pool exhausts (NEW-P2-4)", () => {
  // Pool A: headroom=0.5, cost=1; Pool B: headroom=0.6, cost=5; Pool C: headroom=0.8, cost=10 (exhausts on task 2).
  // With costPenaltyWeight=0.5 and full-candidate/reference maxCost=10:
  //   A = 0.5 - 0.5*(1/10) = 0.45; B = 0.6 - 0.5*(5/10) = 0.35 -> A beats B even after C exhausts.
  // Under old eligible-only maxCost=5: B = 0.6 - 0.5*(5/5) = 0.10, A = 0.5 - 0.5*(1/5) = 0.40 (or flip with different weights).
  // Specifically pick A=(0.7, cost=1), B=(0.9, cost=2), C=(0.2, cost=10), weight=0.5:
  //   maxCost=10 -> A=0.65, B=0.80 (B wins); old maxCost=2 -> A=0.45, B=0.40 (A flipped over B!).
  const windows = [
    { pool: "a", capacity: 10, remaining: 8, periodMs: 100, resetsAt: 100 },
    { pool: "b", capacity: 10, remaining: 10, periodMs: 100, resetsAt: 100 },
    { pool: "c", capacity: 10, remaining: 0, periodMs: 100, resetsAt: 100 },
  ];
  const resDefault = replayQuota(
    0,
    windows,
    [
      {
        at: 0,
        choices: [
          { model: "a", pool: "a", units: 1, cost: 1 },
          { model: "b", pool: "b", units: 1, cost: 2 },
          { model: "c", pool: "c", units: 1, cost: 10 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.5 },
  );
  expect(resDefault.decisions).toEqual(["b"]);

  // Explicit referenceMaxCost overrides candidate maxCost cleanly and validates positivity.
  const resRef = replayQuota(
    0,
    [
      { pool: "a", capacity: 10, remaining: 8, periodMs: 100, resetsAt: 100 },
      { pool: "b", capacity: 10, remaining: 10, periodMs: 100, resetsAt: 100 },
    ],
    [
      {
        at: 0,
        choices: [
          { model: "a", pool: "a", units: 1, cost: 1 },
          { model: "b", pool: "b", units: 1, cost: 2 },
        ],
      },
    ],
    "headroom",
    { costPenaltyWeight: 0.5, referenceMaxCost: 10 },
  );
  expect(resRef.decisions).toEqual(["b"]);

  expect(() => replayQuota(0, windows, [], "headroom", { referenceMaxCost: 0 })).toThrow(RangeError);
  expect(() => replayQuota(0, windows, [], "headroom", { referenceMaxCost: -5 })).toThrow(RangeError);
});
