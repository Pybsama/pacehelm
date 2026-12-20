import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateTraceDataset, formatTraceReportMarkdown } from "./schema.ts";

const DEFAULT_SAMPLE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "sample-synthetic.trace.json",
);

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const fileArg = args.find((arg) => !arg.startsWith("--"));
  const tracePath = fileArg ? path.resolve(fileArg) : DEFAULT_SAMPLE;

  const raw = fs.readFileSync(tracePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  const report = evaluateTraceDataset(parsed);

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(formatTraceReportMarkdown(report));
}

main();
