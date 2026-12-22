import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("examples/host-adapter-http", () => {
  it("runs the local HTTP host example end-to-end and verifies POST /turn plus GET state", () => {
    const cliPath = path.resolve("examples/host-adapter-http/demo.ts");
    const stdout = execFileSync(process.execPath, [cliPath], { encoding: "utf8", timeout: 10_000 });
    const summary = JSON.parse(stdout) as Record<string, unknown>;

    expect(summary).toEqual({
      ok: true,
      turn: {
        kind: "proceed",
        planReadOnly: true,
        judgeLayer: "layer2_harness",
        judgeProvider: "own_harness",
      },
      state: {
        botId: "demo-bot",
        botEnabled: true,
        phase: "clarifying",
      },
    });
  });
});
