import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  SessionLifecycleEngine,
  SessionLifecycleJudgeClient,
  SessionLifecycleStore,
} from "../../packages/core/index.ts";
import { evaluateOptimalThinking, type ThinkingEvalSample } from "../../packages/shared/index.ts";

async function main(): Promise<void> {
  const rootDir = mkdtempSync(path.join(tmpdir(), "pacehelm-demo-"));
  const dataDir = path.join(rootDir, "data");
  const workspaceDir = path.join(rootDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });

  try {
    const store = new SessionLifecycleStore(dataDir);
    const exchanges: Array<{ role: "user" | "assistant"; text: string }> = [];
    const notices: string[] = [];
    let workerCreated = 0;

    // Local zero-cloud decider simulating fast intent & difficulty signals without external keys.
    const judge = new SessionLifecycleJudgeClient({
      gatewayBaseUrl: () => null,
      gatewayToken: () => null,
      localDecide: async ({ state, phase }) => {
        const msg = String(state.currentMessage ?? "");
        if (/pomodoro/i.test(msg) && phase === "direct" && !/confirmed|go ahead/i.test(msg)) {
          return {
            ok: true,
            provider: "demo-local",
            model: "rule-demo",
            answers: {
              intentClarity: { choice: "ambiguous_needs_plan", pTop: 0.91 },
              topicShift: { p: 0.05 },
              needsIsolatedExec: { p: 0.1 },
              taskDifficulty: { choice: "complex", pTop: 0.85 },
              verificationTier: { choice: "none", pTop: 0.9 },
            },
          };
        }
        if (/dvh/i.test(msg)) {
          return {
            ok: true,
            provider: "demo-local",
            model: "rule-demo",
            answers: {
              intentClarity: { choice: "clear_small", pTop: 0.94 },
              topicShift: { p: 0.25 },
              needsIsolatedExec: { p: 0.02 },
              taskDifficulty: { choice: "trivial", pTop: 0.96 },
              clarifyAction: { choice: "exit_to_direct", continueP: 0.04, exitP: 0.92 },
            },
          };
        }
        return {
          ok: true,
          provider: "demo-local",
          model: "rule-demo",
          answers: {
            intentClarity: { choice: "clear_actionable", pTop: 0.95 },
            topicShift: { p: 0.05 },
            planConfirmed: { p: 0.96 },
            needsIsolatedExec: { p: 0.92 },
            taskDifficulty: { choice: "deep_reasoning", pTop: 0.9 },
            verificationTier: { choice: "checkpoint", pTop: 0.9 },
          },
        };
      },
    });

    const engine = new SessionLifecycleEngine({
      store,
      judge,
      getRecentExchanges: () => exchanges,
      getContextUsagePct: () => ({ pct: 8, tokens: 12_000, instanceId: "openai" }),
      getWorkspaceDir: () => workspaceDir,
      getThreadRuntime: () => ({
        driverKind: "codex",
        instanceId: "openai",
        model: "gpt-4.1",
        place: "local",
        contextPct: 8,
        offeredEffortLevels: ["low", "medium", "high", "xhigh"],
        catalogModels: [
          { id: "gpt-5", provider: "openai", effortLevels: ["low", "medium", "high", "xhigh"] },
          { id: "gpt-4.1", provider: "openai", effortLevels: ["low", "medium", "high"] },
          { id: "gpt-5-mini", provider: "openai", effortLevels: ["low", "medium", "high"] },
        ],
      }),
      hasWorkspaceDiff: () => false,
      startFresh: () => ({ id: "fresh-1" }),
      spawnEphemeralWorker: async ({ policy, onWorkerCreated }) => {
        workerCreated += 1;
        const workerThreadId = `worker-${workerCreated}`;
        onWorkerCreated?.(workerThreadId);
        console.log(
          `[3] Spawned isolated worker ${workerThreadId}: model=${policy?.modelOverride?.model ?? "gpt-4.1"}, effort=${policy?.effortOverride ?? "default"}`,
        );
        return { workerThreadId };
      },
      sendToWorker: async () => true,
      deleteWorkerTask: () => {},
      appendMainNotice: (_b, _t, text) => notices.push(text),
      scheduleWarmCompact: () => {},
      interruptWorker: async () => {},
      replayWithPriorContext: async () => {},
      broadcastState: () => {},
    });

    // Turn 1: Underspecified prompt enters read-only planning with low effort.
    const t1 = await engine.beforeUserTurn({
      botId: "demo-bot",
      threadId: "main-1",
      text: "Build me a clean Pomodoro web app.",
    });
    exchanges.push({ role: "user", text: "Build me a clean Pomodoro web app." });
    exchanges.push({
      role: "assistant",
      text: "Proposal:\n### Acceptance Criteria\n- Countdown timer in single `index.html`\n- Pause and reset controls",
    });
    await engine.afterTurn({
      botId: "demo-bot",
      threadId: "main-1",
      ok: true,
      stopped: false,
      replyText: exchanges[1]!.text,
    });
    console.log(
      `[1] Broad prompt -> phase=${store.getThread("main-1").phase}, planReadOnly=${t1.planReadOnly}, effort=${t1.policy?.effortOverride}, modelOverride=${t1.policy?.modelOverride?.model ?? "none (KV cache safe)"}`,
    );

    // Turn 2: Side question exits clarifying cleanly while keeping planAnchor intact.
    const t2 = await engine.beforeUserTurn({
      botId: "demo-bot",
      threadId: "main-1",
      text: "Quick question: what is CSS dvh vs vh?",
    });
    exchanges.push({ role: "user", text: "Quick question: what is CSS dvh vs vh?" });
    exchanges.push({ role: "assistant", text: "dvh tracks the dynamic viewport height as browser bars resize." });
    await engine.afterTurn({
      botId: "demo-bot",
      threadId: "main-1",
      ok: true,
      stopped: false,
      replyText: exchanges[3]!.text,
    });
    console.log(
      `[2] Side question -> action=${t2.decision?.action}, effort=${t2.policy?.effortOverride}, planAnchorPreserved=${Boolean(store.getThread("main-1").planAnchor)}`,
    );

    // Turn 3: Plan confirmation spawns isolated worker upgraded to flagship tier + L1 verification.
    const t3 = await engine.beforeUserTurn({
      botId: "demo-bot",
      threadId: "main-1",
      text: "Confirmed, go ahead and build the Pomodoro app now.",
    });
    writeFileSync(
      path.join(workspaceDir, "index.html"),
      "<!doctype html><html><body><script>const timer = 1500;</script></body></html>",
    );
    await engine.afterTurn({
      botId: "demo-bot",
      threadId: t3.workerThreadId!,
      ok: true,
      stopped: false,
      replyText: "Built `index.html` and verified countdown logic.",
    });
    console.log(
      `[4] Verification settled -> finalPhase=${store.getThread("main-1").phase}, status=${store.getThread("main-1").isolatedTask?.status}, verdict=${store.getThread("main-1").isolatedTask?.verificationReport?.verdict}`,
    );

    // OptimalThinkingBench + LLMRouterBench evaluation example:
    const evalSamples: ThinkingEvalSample[] = [
      {
        id: "trivial-lookup",
        bucket: "overthinking_check",
        completion: 1,
        outputTokens: 210,
        baselineCompletion: 1,
        costUsd: 0.0004,
        baselineCostUsd: 0.0032,
      },
      {
        id: "simple-json-edit",
        bucket: "overthinking_check",
        completion: 1,
        outputTokens: 160,
        baselineCompletion: 1,
        costUsd: 0.0003,
        baselineCostUsd: 0.0021,
      },
      {
        id: "concurrent-cache-bugfix",
        bucket: "underthinking_check",
        completion: 0.96,
        outputTokens: 1_850,
        baselineCompletion: 0.72,
        costUsd: 0.018,
        baselineCostUsd: 0.022,
      },
      {
        id: "multi-cycle-fsm",
        bucket: "underthinking_check",
        completion: 0.92,
        outputTokens: 2_100,
        baselineCompletion: 0.78,
        costUsd: 0.019,
        baselineCostUsd: 0.024,
      },
    ];
    const summary = evaluateOptimalThinking(evalSamples);
    console.log("[5] OptimalThinkingBench Eval Summary:", JSON.stringify(summary));
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

void main();
