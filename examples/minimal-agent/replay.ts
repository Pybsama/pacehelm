import { benchmarkRouting, replayQuota } from "../../packages/shared/routing-benchmark.ts";

const models = ["small", "large"];
const modelCosts = [1, 5] as const;
const tasks = [
  { at: 0, agent: 0, hard: false, correct: [true, true] },
  { at: 1, agent: 1, hard: true, correct: [false, true] },
  { at: 2, agent: 0, hard: true, correct: [false, true] },
  { at: 10, agent: 1, hard: false, correct: [true, true] },
];
const windows = models.map(pool => ({
  pool, capacity: 2, remaining: 2, periodMs: 10, resetsAt: 10,
}));
const policies: Record<string, (task: typeof tasks[number], i: number) => number[]> = {
  headroom: task => task.hard ? [1] : [1, 0],
  fixed: () => [1],
  byAgent: task => [task.agent],
  roundRobin: (_, i) => [i % 2],
  fallback: () => [1, 0],
  difficulty: task => [Number(task.hard)],
};

console.log("Synthetic replay | blocked tasks count as unsuccessful");
for (const [name, order] of Object.entries(policies)) {
  const requests = tasks.map((task, i) => ({
    at: task.at, critical: task.hard,
    choices: order(task, i).map(index => ({
      model: models[index]!,
      pool: models[index]!,
      units: 1,
      cost: modelCosts[index]!,
    })),
  }));
  const dynamic = name === "headroom";
  const snapshot = windows.map(w => ({ ...w, reserve: Number(dynamic && w.pool === "large") }));
  const { decisions, blocked, totalCost } = replayQuota(0, snapshot, requests, dynamic ? "headroom" : "ordered");
  const successes = tasks.filter((task, i) => task.correct[models.indexOf(decisions[i] ?? "")]).length;
  console.log(name, { blocked, successes, totalCost, decisions });
}

console.log("Unconstrained difficulty benchmark", benchmarkRouting(tasks.map(task => ({
  dataset: "synthetic",
  difficulty: task.hard ? "complex" : "trivial",
  correct: task.correct,
  costs: modelCosts,
  selected: Number(task.hard),
}))));
