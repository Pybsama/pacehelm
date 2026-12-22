import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  convertCodexManifestFiles,
  convertCodexSessionsToTraceDataset,
  parseCodexRolloutJsonl,
} from "../../examples/trace-benchmark/converters/codex-jsonl.ts";
import { evaluateTraceDataset, TraceDatasetSchema } from "../../examples/trace-benchmark/schema.ts";

const dir = "examples/trace-benchmark/converters";
const cli = path.resolve(dir, "codex-jsonl.ts");
const fixture = path.join(dir, "sample-synthetic-codex.manifest.json");
const manifest = JSON.parse(fs.readFileSync(fixture, "utf8"));
const load = (file: string) => fs.readFileSync(path.join(dir, file), "utf8");
const tempDirs: string[] = [];
function temporaryDir() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-converter-"));
  tempDirs.push(temp);
  return temp;
}

afterEach(() => {
  for (const temp of tempDirs.splice(0)) fs.rmSync(temp, { recursive: true, force: true });
});

const usage = { input_tokens: 40, cached_input_tokens: 20, output_tokens: 10 };
function event(last: unknown, total?: unknown) {
  const info = { last_token_usage: last, total_token_usage: total };
  return JSON.stringify({ type: "event_msg", payload: { type: "token_count", info } });
}

describe("Codex usage snapshots", () => {
  it("deduplicates a repeated snapshot but counts equal usage when the total advances", () => {
    const first = event(usage, usage);
    const next = event(usage, { input_tokens: 80, cached_input_tokens: 40, output_tokens: 20 });
    const turns = parseCodexRolloutJsonl([first, first, "", next].join("\r\n"));
    expect(turns).toEqual(Array(2).fill({ promptTokens: 40, stablePrefixTokens: 20, outputTokens: 10 }));
    expect(parseCodexRolloutJsonl([event(usage), event(usage)].join("\n"))).toEqual(turns);
  });

  it.each([
    -1, 2.5, "4", Number.MAX_SAFE_INTEGER + 1, null,
  ])("rejects invalid output counts (%s)", (output_tokens) => {
    expect(() => parseCodexRolloutJsonl(event({ ...usage, output_tokens }))).toThrow(/line 1/);
  });

  it.each([
    "[]", "{", event(null), event(usage, null), event({ ...usage, cached_input_tokens: 41 }),
    event({ ...usage, reasoning_output_tokens: 11 }), event({ ...usage, total_tokens: 99 }),
    event({ ...usage, input_tokens: Number.MAX_SAFE_INTEGER }),
  ])("rejects malformed or inconsistent records", (line) => {
    expect(() => parseCodexRolloutJsonl(line)).toThrow(/line 1/);
  });

  it.each([
    event(usage), event({ ...usage, input_tokens: 41 }, usage),
    event(usage, { ...usage, input_tokens: 30 }),
    event(usage, { input_tokens: 80, cached_input_tokens: 30, output_tokens: 20 }),
  ])("rejects missing, repeated or regressing totals with conflicting deltas", (line) => {
    expect(() => parseCodexRolloutJsonl(event(usage, usage) + "\n" + line)).toThrow(/line 2/);
  });

  it("requires at least one measurement", () => {
    expect(() => parseCodexRolloutJsonl('{"type":"session_meta"}')).toThrow(/no token_count/i);
  });
});

describe("offline trace conversion", () => {
  it("includes only annotations and numeric usage in the trace", () => {
    const result = convertCodexManifestFiles(fixture);
    expect(result.sessions.map((s) => s.turns.length)).toEqual([2, 3]);
    expect(result.sessions[0]!.turns[1]).toMatchObject({
      turnIndex: 1, promptTokens: 4600, stablePrefixTokens: 3800, outputTokens: 140, thinkingTokens: 40,
    });
    expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC_.*MUST_NOT_LEAK|synthetic-raw|inputPath|\/synthetic\/|\.jsonl/);
    expect(result.provenance).toBe("synthetic");
  });

  it("requires real-trace provenance metadata and preserves reviewed labels", () => {
    const real = { ...manifest, provenance: "real-trace" };
    const annotated = { ...real, providers: ["test"] };
    expect(() => convertCodexSessionsToTraceDataset(real, load)).toThrow(/provider/);
    expect(() => convertCodexSessionsToTraceDataset(annotated, load)).toThrow(/methodology/);
    const result = convertCodexSessionsToTraceDataset({ ...annotated, methodology: "Schema test only" }, load);
    expect(result.provenance).toBe("real-trace");
    expect(result.sessions[0]!.modelOutcomes).toEqual(manifest.sessions[0].modelOutcomes);
  });

  it("rejects unknown metadata, secret-like strings, duplicate sessions and misaligned annotations", () => {
    const convert = (fields: object) => convertCodexSessionsToTraceDataset({ ...manifest, ...fields }, load);
    expect(() => convert({ prompt: "private" })).toThrow();
    expect(() => convert({ name: "sk-" + "x".repeat(20) })).toThrow(/secret/);
    const [first] = manifest.sessions;
    expect(() => convert({ sessions: [first, first] })).toThrow(/Duplicate session/);
    expect(() => convert({ sessions: [{ ...first, turns: first.turns.slice(1) }] })).toThrow(/Turn count/);
  });

  it("does not echo raw lines or paths on CLI errors", () => {
    const temp = temporaryDir();
    const file = path.join(temp, "manifest.json");
    fs.writeFileSync(file, JSON.stringify(manifest));
    fs.writeFileSync(path.resolve(temp, manifest.sessions[0].inputPath), '{"sensitive":private-text}');
    const result = spawnSync(process.execPath, [cli, "--manifest", "manifest.json"], { cwd: temp, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("line 1");
    expect(result.stderr).not.toMatch(/sensitive|private-text/);
    expect(result.stderr).not.toContain(temp);
  });

  it("rejects inputs outside the working directory or the manifest directory", () => {
    const cwd = temporaryDir();
    const subdir = path.join(cwd, "bundle");
    fs.mkdirSync(subdir);
    const name = "bundle/manifest.json";
    const first = manifest.sessions[0];
    fs.writeFileSync(path.join(cwd, "outside.jsonl"), load(first.inputPath));
    fs.symlinkSync("../outside.jsonl", path.join(subdir, "alias.jsonl"));
    for (const inputPath of ["../outside.jsonl", "alias.jsonl"]) {
      const data = { ...manifest, sessions: [{ ...first, inputPath }] };
      fs.writeFileSync(path.join(cwd, name), JSON.stringify(data));
      const result = spawnSync(process.execPath, [cli, "--manifest", name], { cwd, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("within the input directory");
      expect(result.stderr).not.toContain(inputPath);
    }
    expect(() => convertCodexManifestFiles(path.resolve(fixture))).toThrow(/relative/);
  });

  it("round-trips through the CLI and benchmark without replacing an existing file", () => {
    const cwd = temporaryDir();
    const out = path.join(cwd, "trace.json");
    fs.writeFileSync(path.join(cwd, "manifest.json"), JSON.stringify(manifest));
    for (const { inputPath } of manifest.sessions) {
      fs.writeFileSync(path.join(cwd, inputPath), load(inputPath));
    }
    const args = [cli, "--manifest", "manifest.json", "--out", "trace.json"];
    execFileSync(process.execPath, args, { cwd });
    const dataset = TraceDatasetSchema.parse(JSON.parse(fs.readFileSync(out, "utf8")));
    const json = execFileSync(process.execPath, ["examples/trace-benchmark/run.ts", out, "--json"], { encoding: "utf8" });
    expect(JSON.parse(json)).toEqual(evaluateTraceDataset(dataset));
    expect(JSON.parse(json)).toMatchObject({ isEmpirical: false, sessionCount: 2, turnCount: 5 });
    const outside = path.join(temporaryDir(), "outside.json");
    expect(spawnSync(process.execPath, [...args.slice(0, -1), outside], { cwd }).status).toBe(1);
    expect(fs.existsSync(outside)).toBe(false);
    fs.writeFileSync(out, "preserve me");
    expect(spawnSync(process.execPath, args, { cwd }).status).toBe(1);
    expect(fs.readFileSync(out, "utf8")).toBe("preserve me");
  });
});
