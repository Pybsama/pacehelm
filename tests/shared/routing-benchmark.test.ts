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
