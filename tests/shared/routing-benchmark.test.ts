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
