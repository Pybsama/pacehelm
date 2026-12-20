import { existsSync } from "node:fs";
import {
  redactSensitiveText,
  type ClarifyingPlanAnchor,
  type IsolatedTaskCardState,
  type ModelTier,
  type VerificationCheckItem,
  type VerificationReport,
  type VerificationTier,
} from "../shared/contracts.ts";
import { stripForbiddenPrefixTokens } from "../shared/execution-trace.ts";
import {
  diffWorkspaceBaselineDetailed,
  readBoundedGitDiffStat,
  readGroundedFileExcerpts,
  type WorkspaceBaseline,
} from "./verification-engine.ts";

export interface CascadeHandoffFileExcerpt {
  path: string;
  excerpt: string;
}

export interface CascadeHandoffPacket {
  hop: number;
  fromModel: string;
  fromTier: ModelTier;
  toModel: string;
  toTier: ModelTier;
  verificationTier: VerificationTier;
  verificationRound: number;
  originalUserGoal: string;
  acceptanceCriteria: string[];
  changedFiles: string[];
  deletedFiles?: string[];
  diffStatSummary?: string;
  fileExcerpts: CascadeHandoffFileExcerpt[];
  failedChecks: VerificationCheckItem[];
  residualGaps: string[];
  continuationDirective: string;
}

export interface BuildCascadeHandoffInput {
  hop: number;
  cwd?: string;
  baseline?: WorkspaceBaseline;
  fromModel: string;
  fromTier: ModelTier;
  toModel: string;
  toTier: ModelTier;
  card: IsolatedTaskCardState;
  planAnchor?: ClarifyingPlanAnchor | null;
  report: VerificationReport;
  acceptanceCriteria: readonly string[];
  maxExcerptFiles?: number;
  forbiddenIdPrefixes?: readonly string[];
}

const DEFAULT_MAX_HANDOFF_BYTES = 12_288;
const MIN_HANDOFF_BYTES = 2_048;
const MAX_HANDOFF_BYTES = 24_576;
const MAX_HANDOFF_CHANGED_FILES = 24;
const DEFAULT_MAX_EXCERPT_FILES = 6;
const HANDOFF_CONTINUATION_DIRECTIVE =
  "Continue incrementally from the partial workspace edits already on disk. Preserve valid prior work, do not discard or restart finished files, and focus on fixing every failed verification check and residual gap listed below.";

function sanitizeHandoffText(
  raw: string,
  maxChars: number,
  forbiddenIdPrefixes?: readonly string[],
): string {
  const stripped = stripForbiddenPrefixTokens(raw, forbiddenIdPrefixes);
  return redactSensitiveText(stripped).trim().slice(0, maxChars);
}

function extractOriginalGoal(
  card: IsolatedTaskCardState,
  planAnchor: ClarifyingPlanAnchor | null | undefined,
  forbiddenIdPrefixes?: readonly string[],
): string {
  const anchoredReqs = (planAnchor?.userRequirements ?? [])
    .map((req) => sanitizeHandoffText(req, 300, forbiddenIdPrefixes))
    .filter(Boolean);
  if (anchoredReqs.length > 0) {
    return anchoredReqs.join("; ").slice(0, 800).trim();
  }
  const trigger = card.triggerText?.trim();
  if (trigger) {
    return sanitizeHandoffText(trigger, 600, forbiddenIdPrefixes) || "Complete the assigned workspace task.";
  }
  const cleanBrief = sanitizeHandoffText(card.brief, 800, forbiddenIdPrefixes);
  return cleanBrief || "Complete the assigned workspace task.";
}

function prioritizeFilesForFailures(
  changedFiles: readonly string[],
  failedChecks: readonly VerificationCheckItem[],
  gaps: readonly string[],
  maxFiles: number,
): string[] {
  if (changedFiles.length === 0) return [];
  const failureCorpus = [
    ...failedChecks.map((c) => `${c.label} ${c.detail ?? ""}`),
    ...gaps,
  ]
    .join("\n")
    .toLowerCase();

  const mentioned: string[] = [];
  const rest: string[] = [];
  for (const rel of changedFiles) {
    const base = rel.split("/").pop()?.toLowerCase() ?? "";
    if (failureCorpus.includes(rel.toLowerCase()) || (base && failureCorpus.includes(base))) {
      mentioned.push(rel);
    } else {
      rest.push(rel);
    }
  }
  return [...mentioned, ...rest].slice(0, Math.max(1, Math.min(8, maxFiles)));
}

function sanitizeExcerptList(
  rawExcerpts: readonly { path: string; excerpt: string }[],
  forbiddenIdPrefixes?: readonly string[],
): CascadeHandoffFileExcerpt[] {
  const sanitized: CascadeHandoffFileExcerpt[] = [];
  for (const entry of rawExcerpts) {
    const cleanedExcerpt = sanitizeHandoffText(entry.excerpt, 3_200, forbiddenIdPrefixes);
    if (!cleanedExcerpt) continue;
    sanitized.push({
      path: entry.path,
      excerpt: cleanedExcerpt,
    });
  }
  return sanitized;
}

function sliceUtf8ToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const rawBuf = Buffer.from(text, "utf8").subarray(0, Math.max(0, maxBytes));
  let decoded = rawBuf.toString("utf8");
  // Trim trailing replacement char if a multi-byte UTF-8 sequence was cut mid-character.
  while (decoded.endsWith("\uFFFD")) {
    decoded = decoded.slice(0, -1);
  }
  return decoded;
}

/**
 * Collects a sanitized, pre-baseline-grounded handoff packet when escalating an
 * isolated task from a weaker tier to a clean `flagship` boundary.
 */
export async function buildCascadeHandoffPacket(
  input: BuildCascadeHandoffInput,
): Promise<CascadeHandoffPacket> {
  const prefixes = input.forbiddenIdPrefixes;
  const maxExcerptFiles = Math.max(1, Math.min(8, input.maxExcerptFiles ?? DEFAULT_MAX_EXCERPT_FILES));
  const cwd = input.cwd && existsSync(input.cwd) ? input.cwd : undefined;

  let changedFiles: string[] = [];
  let deletedFiles: string[] = [];
  let hasRootGit = false;
  if (cwd) {
    const diff = await diffWorkspaceBaselineDetailed(input.baseline, cwd);
    changedFiles = diff.changedFiles.slice(0, MAX_HANDOFF_CHANGED_FILES);
    deletedFiles = diff.deletedFiles.slice(0, MAX_HANDOFF_CHANGED_FILES);
    hasRootGit = diff.hasRootGit;
  }

  const failedOnly = input.report.checks.filter((c) => c.status === "fail");
  const warnOnly = input.report.checks.filter((c) => c.status === "warn");
  const failedChecks = [...failedOnly, ...warnOnly]
    .slice(0, 10)
    .map((c) => ({
      ...c,
      label: sanitizeHandoffText(c.label, 120, prefixes) || c.id,
      ...(c.detail ? { detail: sanitizeHandoffText(c.detail, 240, prefixes) } : {}),
    }));

  const residualGaps = input.report.gaps
    .map((g) => sanitizeHandoffText(g, 240, prefixes))
    .filter(Boolean)
    .slice(0, 8);

  const acceptanceCriteria = input.acceptanceCriteria
    .map((c) => sanitizeHandoffText(c, 220, prefixes))
    .filter(Boolean)
    .slice(0, 8);

  const diffStatRaw =
    cwd && hasRootGit ? await readBoundedGitDiffStat(cwd, input.baseline?.gitHead, changedFiles) : undefined;
  const diffStatSummary = diffStatRaw ? sanitizeHandoffText(diffStatRaw, 1_200, prefixes) : undefined;

  const prioritizedPaths = prioritizeFilesForFailures(changedFiles, failedChecks, residualGaps, maxExcerptFiles);
  const rawExcerpts =
    cwd && prioritizedPaths.length > 0
      ? readGroundedFileExcerpts(cwd, prioritizedPaths, 9_000, { preserveOrder: true })
      : [];

  return {
    hop: Math.max(1, Math.floor(input.hop)),
    fromModel: sanitizeHandoffText(input.fromModel, 160, prefixes) || "unknown",
    fromTier: input.fromTier,
    toModel: sanitizeHandoffText(input.toModel, 160, prefixes) || "unknown",
    toTier: input.toTier,
    verificationTier: input.report.tier,
    verificationRound: input.report.round,
    originalUserGoal: extractOriginalGoal(input.card, input.planAnchor, prefixes),
    acceptanceCriteria,
    changedFiles,
    ...(deletedFiles.length > 0 ? { deletedFiles } : {}),
    ...(diffStatSummary ? { diffStatSummary } : {}),
    fileExcerpts: sanitizeExcerptList(rawExcerpts, prefixes),
    failedChecks,
    residualGaps,
    continuationDirective: HANDOFF_CONTINUATION_DIRECTIVE,
  };
}

function formatFailedCheckLine(chk: VerificationCheckItem): string {
  const statusTag = chk.status.toUpperCase();
  const detailSuffix = chk.detail ? `: ${chk.detail}` : "";
  return `[${statusTag}] ${chk.label}${detailSuffix}`;
}

function appendBulletSection(
  lines: string[],
  heading: string,
  items: readonly string[],
  emptyFallback?: string,
): void {
  if (items.length === 0 && !emptyFallback) return;
  lines.push("", heading);
  if (items.length === 0 && emptyFallback) {
    lines.push(`- ${emptyFallback}`);
    return;
  }
  for (const item of items) {
    lines.push(`- ${item}`);
  }
}

function computeCodeFence(content: string): string {
  let maxRun = 0;
  let currentRun = 0;
  for (const ch of content) {
    if (ch === "`") {
      currentRun += 1;
      if (currentRun > maxRun) maxRun = currentRun;
    } else {
      currentRun = 0;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function appendExcerptSection(lines: string[], excerpts: readonly CascadeHandoffFileExcerpt[]): void {
  if (excerpts.length === 0) return;
  lines.push("", "### Grounded File Excerpts");
  for (const item of excerpts) {
    const fence = computeCodeFence(item.excerpt);
    lines.push(`#### ${item.path}`, `${fence}text`, item.excerpt, fence);
  }
}

function renderHandoffText(params: {
  packet: CascadeHandoffPacket;
  excerpts: readonly CascadeHandoffFileExcerpt[];
  diffStatSummary?: string;
  goal: string;
  criteria: readonly string[];
  changedFiles: readonly string[];
}): string {
  const { packet, excerpts, diffStatSummary, goal, criteria, changedFiles } = params;
  const lines: string[] = [
    `[Stateful Cascade Handoff — Hop ${packet.hop}: ${packet.fromTier} (${packet.fromModel}) -> ${packet.toTier} (${packet.toModel})]`,
    "",
    "### Continuation Directive",
    packet.continuationDirective,
  ];

  appendBulletSection(
    lines,
    `### Failed Verification Checks (${packet.verificationTier}, round ${packet.verificationRound})`,
    packet.failedChecks.map(formatFailedCheckLine),
    "Verification failed without structured check items.",
  );
  appendBulletSection(
    lines,
    "### Residual Gaps",
    packet.residualGaps,
    "Resolve the failing verification items listed above.",
  );
  appendBulletSection(lines, "### Workspace Changed Files (since task start)", changedFiles);
  appendBulletSection(lines, "### Workspace Deleted Files (since task start)", packet.deletedFiles ?? []);
  appendBulletSection(lines, "### Acceptance Criteria", criteria);

  if (goal) {
    lines.push("", "### Original Task Goal", goal);
  }
  if (diffStatSummary) {
    const fence = computeCodeFence(diffStatSummary);
    lines.push("", "### Git Diff Summary", `${fence}text`, diffStatSummary, fence);
  }
  appendExcerptSection(lines, excerpts);

  return lines.join("\n").trim();
}

/**
 * Formats a `CascadeHandoffPacket` into a bounded, redacted prompt while
 * preserving failing checks, residual gaps, and continuation guidance first.
 */
export function formatCascadeHandoffBrief(
  packet: CascadeHandoffPacket,
  options?: { maxBytes?: number; forbiddenIdPrefixes?: readonly string[] },
): string {
  const rawMax = options?.maxBytes ?? DEFAULT_MAX_HANDOFF_BYTES;
  const maxBytes = Math.max(MIN_HANDOFF_BYTES, Math.min(MAX_HANDOFF_BYTES, Math.floor(rawMax)));
  const prefixes = options?.forbiddenIdPrefixes;

  let excerpts = packet.fileExcerpts.map((e) => ({ ...e }));
  let diffStatSummary = packet.diffStatSummary;
  let goal = packet.originalUserGoal;
  let criteria = [...packet.acceptanceCriteria];
  let changedFiles = [...packet.changedFiles];

  const renderCurrent = () =>
    sanitizeHandoffText(
      renderHandoffText({ packet, excerpts, diffStatSummary, goal, criteria, changedFiles }),
      MAX_HANDOFF_BYTES,
      prefixes,
    );

  // Stage 1: trim individual excerpts down then drop trailing excerpts.
  excerpts = excerpts.map((e) => ({ path: e.path, excerpt: e.excerpt.slice(0, 1_400) }));
  let text = renderCurrent();
  while (excerpts.length > 0 && Buffer.byteLength(text, "utf8") > maxBytes) {
    excerpts.pop();
    text = renderCurrent();
  }

  // Stage 2: drop git diff summary if still above budget.
  if (Buffer.byteLength(text, "utf8") > maxBytes && diffStatSummary) {
    diffStatSummary = undefined;
    text = renderCurrent();
  }

  // Stage 3: compact original user goal then acceptance criteria then changed files.
  if (Buffer.byteLength(text, "utf8") > maxBytes && goal.length > 240) {
    goal = `${goal.slice(0, 237)}...`;
    text = renderCurrent();
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes && criteria.length > 4) {
    criteria = criteria.slice(0, 4);
    text = renderCurrent();
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes && changedFiles.length > 8) {
    changedFiles = [...changedFiles.slice(0, 8), `... (+${changedFiles.length - 8} more)`];
    text = renderCurrent();
  }

  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return sliceUtf8ToBytes(text, maxBytes).trim();
  }
  return text;
}
