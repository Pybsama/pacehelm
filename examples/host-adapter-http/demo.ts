import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPaceHelmHost } from "../../packages/core/host-adapter.ts";
import type { HarnessHostAdapter } from "../../packages/shared/contracts.ts";

const BOT_ID = "demo-bot";
const THREAD_ID = "main-1";
const PASS = Symbol("pass");
const LOCAL_AUTH = { user: "local-demo" } as const;

const STUB_JUDGE_JSON = JSON.stringify({
  intentClarity: "ambiguous_needs_plan",
  clarityP: 0.92,
  topicShiftP: 0.05,
  planConfirmedP: 0,
  needsIsolatedExecP: 0.1,
  taskDifficulty: "complex",
  taskDifficultyP: 0.85,
  executionKind: "workspace_build",
  executionKindP: 0.9,
  verificationTier: "none",
  verificationTierP: 0.9,
});

async function readBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) throw new Error("Request body too large.");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? (JSON.parse(raw) as unknown) : {};
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

const adapter: HarnessHostAdapter = {
  getAuthContext: () => ({ gatewayBaseUrl: null, controlPlaneUrl: null, userToken: null }),
  getThreadContext: () => ({
    driverKind: "demo",
    model: "gpt-4.1",
    place: "local",
    contextPct: 8,
    offeredEffortLevels: ["low", "medium", "high"],
  }),
  getRecentExchanges: () => [],
  hasWorkspaceDiff: () => false,
  startFresh: () => ({ id: "fresh-1" }),
  spawnIsolatedWorker: async () => null,
  sendToWorker: async () => false,
  deleteWorkerTask: () => {},
  interruptWorker: async () => {},
  scheduleWarmCompact: () => {},
  appendMainNotice: () => {},
  broadcastLifecycle: () => {},
};

async function main(): Promise<void> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "pacehelm-http-"));
  const { lifecycle, routeHandler } = createPaceHelmHost({
    dataDir,
    adapter,
    ownEngineJudge: () => ({ lightweight: true, generateText: () => Promise.resolve(STUB_JUDGE_JSON) }),
    botIdForMainThread: (threadId) => (threadId === THREAD_ID ? BOT_ID : undefined),
    runTurn: (_b, _t, text) => Promise.resolve({ id: "msg-1", at: Date.now(), role: "assistant", kind: "text", text }),
    readBody,
    json,
    pass: PASS,
    mayChat: (auth, botId) => auth === LOCAL_AUTH && botId === BOT_ID,
    isOwnerOrAdmin: (auth) => auth === LOCAL_AUTH,
  });

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = req.method ?? "GET";

      if (method === "POST" && url.pathname === "/turn") {
        const body = (await readBody(req)) as Record<string, unknown> | null;
        const text = typeof body?.text === "string" ? body.text.trim() : "";
        if (!text) return json(res, 400, { error: "Missing text." });
        const botId = BOT_ID;
        const threadId = THREAD_ID;
        const outcome = await lifecycle.beforeUserTurn({ botId, threadId, text });
        return json(res, 200, { botId, threadId, outcome });
      }

      const routeResult = await routeHandler({ req, res, path: url.pathname, url, method, auth: LOCAL_AUTH });
      if (routeResult === PASS) json(res, 404, { error: "Not found." });
    })().catch((err: unknown) => {
      if (res.headersSent) res.destroy();
      else if (err instanceof SyntaxError) json(res, 400, { error: "Invalid JSON." });
      else json(res, 500, { error: "Turn or lifecycle request failed." });
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const turnRes = await fetch(`${baseUrl}/turn`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Build a small status dashboard web app." }),
    });
    const turnBody = (await turnRes.json()) as {
      outcome: { kind: string; planReadOnly?: boolean; decision?: { layer?: string; provider?: string } };
    };
    assert.equal(turnRes.status, 200);
    assert.equal(turnBody.outcome.kind, "proceed");
    assert.equal(turnBody.outcome.planReadOnly, true);
    assert.equal(turnBody.outcome.decision?.layer, "layer2_harness");
    assert.equal(turnBody.outcome.decision?.provider, "own_harness");

    const stateRes = await fetch(`${baseUrl}/api/ext/session-lifecycle/state?botId=${BOT_ID}&threadId=${THREAD_ID}`);
    const stateBody = (await stateRes.json()) as {
      botId: string;
      botEnabled: boolean;
      snapshot: { threadId: string; phase: string };
    };
    assert.equal(stateRes.status, 200);
    assert.equal(stateBody.botId, BOT_ID);
    assert.equal(stateBody.botEnabled, true);
    assert.equal(stateBody.snapshot.threadId, THREAD_ID);
    assert.equal(stateBody.snapshot.phase, "clarifying");

    console.log(JSON.stringify({
      ok: true,
      turn: {
        kind: turnBody.outcome.kind,
        planReadOnly: turnBody.outcome.planReadOnly,
        judgeLayer: turnBody.outcome.decision?.layer,
        judgeProvider: turnBody.outcome.decision?.provider,
      },
      state: { botId: stateBody.botId, botEnabled: stateBody.botEnabled, phase: stateBody.snapshot.phase },
    }));
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    lifecycle.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (err: unknown) {
  console.error(err);
  process.exitCode = 1;
}
