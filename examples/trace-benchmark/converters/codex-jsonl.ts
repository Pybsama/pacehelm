import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  TraceDatasetSchema, TraceModelPricingSchema, TraceSessionSchema, TraceTurnSchema,
  type TraceDataset,
} from "../schema.ts";

// Trace labels and counterfactual outcomes must come from the experimenter.
const annotation = TraceTurnSchema.omit({
  turnIndex: true, promptTokens: true, stablePrefixTokens: true, outputTokens: true, thinkingTokens: true,
}).strict();

const manifestSchema = z.strictObject({
  ...TraceDatasetSchema.shape,
  models: z.array(TraceModelPricingSchema.strict()).min(2),
  sessions: z.array(TraceSessionSchema.extend({
    inputPath: z.string().trim().min(1),
    turns: z.array(annotation).min(1),
  }).strict()).min(1),
});

/** Benchmark annotations with an explicit local JSONL file per session. */
type CodexManifest = z.infer<typeof manifestSchema>;

const count = z.int().nonnegative();
const usage = z.object({
  input_tokens: count,
  cached_input_tokens: count.default(0),
  output_tokens: count,
  reasoning_output_tokens: count.optional(),
  total_tokens: count.optional(),
}).refine((u) =>
  u.cached_input_tokens <= u.input_tokens &&
  (u.reasoning_output_tokens ?? 0) <= u.output_tokens &&
  Number.isSafeInteger(u.input_tokens + u.output_tokens) &&
  (u.total_tokens === undefined || u.total_tokens === u.input_tokens + u.output_tokens)
);

const snapshot = z.object({ last_token_usage: usage, total_token_usage: usage.optional() });
type Snapshot = z.infer<typeof snapshot>;
const counters = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"] as const;

function parseJson(text: string, message: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Native parse errors can quote the prompt or tool output.
    throw new Error(message);
  }
}

/** Extract numerical usage only. Each fresh response counts as one benchmark turn. */
export function parseCodexRolloutJsonl(text: string) {
  const turns = [];
  let previous: Snapshot | undefined;
  let tokens = 0;
  for (const [i, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    const error = `Invalid or inconsistent Codex usage at line ${i + 1}.`;
    const event = parseJson(line, error);
    if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error(error);
    if (!("type" in event) || event.type !== "event_msg" || !("payload" in event)) continue;
    const p = event.payload;
    if (!p || typeof p !== "object" || !("type" in p) || p.type !== "token_count") continue;
    if (!("info" in p)) throw new Error(error);
    if (p.info === null) continue;

    const result = snapshot.safeParse(p.info);
    if (!result.success) throw new Error(error);
    const { last_token_usage: last, total_token_usage: total } = result.data;
    const prior = previous?.total_token_usage;
    if (previous && Boolean(total) !== Boolean(prior)) throw new Error(error);
    if (total) {
      // A rate-limit refresh may repeat the entire usage snapshot.
      if (previous && prior && counters.every((key) => total[key] === prior[key])) {
        const priorLast = previous.last_token_usage;
        if (counters.some((key) => last[key] !== priorLast[key])) throw new Error(error);
        continue;
      }
      if (counters.some((key) => (total[key] ?? 0) - (prior?.[key] ?? 0) !== (last[key] ?? 0))) {
        throw new Error(error);
      }
    }
    previous = result.data;
    tokens += last.input_tokens + last.output_tokens;
    if (!Number.isSafeInteger(tokens)) throw new Error(error);
    turns.push({
      promptTokens: last.input_tokens,
      stablePrefixTokens: last.cached_input_tokens,
      outputTokens: last.output_tokens,
      ...(last.reasoning_output_tokens === undefined ? {} : { thinkingTokens: last.reasoning_output_tokens }),
    });
  }
  if (!turns.length) throw new Error("No token_count turns found.");
  return turns;
}

function parseManifest(raw: unknown): CodexManifest {
  const manifest = manifestSchema.safeParse(raw);
  if (!manifest.success) throw new Error("Invalid Codex accounting manifest.");
  const { sessions } = manifest.data;
  if (new Set(sessions.map((s) => s.id)).size !== sessions.length) {
    throw new Error("Duplicate session id.");
  }
  return manifest.data;
}

/** Combine reviewed labels with numeric usage, then apply the benchmark's provenance and secret checks. */
export function convertCodexSessionsToTraceDataset(
  raw: unknown,
  readLog: (inputPath: string) => string,
): TraceDataset {
  const manifest = parseManifest(raw);
  const sessions = manifest.sessions.map(({ inputPath, turns, ...session }, index) => {
    const usage = parseCodexRolloutJsonl(readLog(inputPath));
    if (turns.length !== usage.length) throw new Error(`Turn count mismatch in session ${index + 1}.`);
    return {
      ...session,
      turns: turns.map((labels, turnIndex) => ({ ...labels, turnIndex, ...usage[turnIndex] })),
    };
  });
  const result = TraceDatasetSchema.safeParse({ ...manifest, sessions });
  if (!result.success) {
    throw new Error("Invalid trace. Check model references, providers, methodology and secret-like strings.");
  }
  return result.data;
}

// Work in a dedicated directory. Each component is a plain name. Check the
// real path as well, since an intermediate directory could be a symlink.
function inputFile(root: string, relative: string, extension: string): string {
  const parts = relative.replace(/^\.\//, "").split("/");
  if (!relative.endsWith(extension) || parts.some((part) => !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(part))) {
    throw new Error("Expected a relative " + extension + " path within the input directory.");
  }
  try {
    const resolved = fs.realpathSync(path.resolve(root, ...parts));
    if (resolved.startsWith(root + path.sep) && fs.statSync(resolved).isFile()) return resolved;
  } catch {
    // Filesystem errors can include identifying paths.
  }
  throw new Error("Expected a regular file within the input directory.");
}

function readFile(file: string): string {
  try {
    return fs.readFileSync(file, { encoding: "utf8", flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
  } catch {
    throw new Error("Could not read input file.");
  }
}

/** Read a manifest below the working directory and JSONL files below its own directory. */
export function convertCodexManifestFiles(file: string): TraceDataset {
  const manifestFile = inputFile(fs.realpathSync("."), file, ".json");
  const manifest = parseJson(readFile(manifestFile), "Invalid manifest JSON.");
  const seen = new Set<string>();
  return convertCodexSessionsToTraceDataset(manifest, (input) => {
    const resolved = inputFile(path.dirname(manifestFile), input, ".jsonl");
    if (seen.has(resolved)) throw new Error("Duplicate input file.");
    seen.add(resolved);
    return readFile(resolved);
  });
}

const help = "node codex-jsonl.ts --manifest <manifest.json> [--out <new-file.json>]";
function main(): void {
  let args;
  try {
    args = parseArgs({ options: {
      manifest: { type: "string" }, out: { type: "string" }, help: { type: "boolean", short: "h" },
    } }).values;
  } catch {
    throw new Error(`Unsupported CLI argument. Usage: ${help}`);
  }
  if (args.help) return console.log(help);
  if (!args.manifest) throw new Error(help);
  const data = JSON.stringify(convertCodexManifestFiles(args.manifest), null, 2) + "\n";
  if (args.out === undefined) {
    process.stdout.write(data);
    return;
  }
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.json$/.test(args.out)) {
    throw new Error("Output must be a new .json filename in the working directory.");
  }
  try {
    fs.writeFileSync(args.out, data, { flag: "wx", mode: 0o600 });
  } catch {
    throw new Error("Cannot create output. Choose a new writable file.");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Conversion failed.");
    process.exitCode = 1;
  }
}
