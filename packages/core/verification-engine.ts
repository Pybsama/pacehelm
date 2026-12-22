import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import {
  redactSensitiveText,
  type ExecutionKind,
  type VerificationCheckItem,
  type VerificationDegradedReason,
  type VerificationReport,
  type VerificationTier,
} from "../shared/contracts.ts";
import { buildVerificationAuditPrompt, type WorkspaceProjectState } from "./readonly-policy.ts";

export type { WorkspaceProjectState };

const execFileAsync = promisify(execFile);

export type WorkspaceSnapshot = Map<string, { size: number; mtimeMs: number }>;

export interface GitDirtyEntry {
  status: string;
  size: number;
  mtimeMs: number;
  deleted?: boolean;
}

export interface GitRepoBaseline {
  relRoot: string;
  gitHead?: string;
  gitDirty?: Map<string, GitDirtyEntry>;
}

export interface WorkspaceBaseline {
  files: WorkspaceSnapshot;
  truncated?: boolean;
  truncateReason?: string;
  gitHead?: string;
  gitDirty?: Map<string, GitDirtyEntry>;
  nestedRepos?: GitRepoBaseline[];
}

export interface WorkspaceSnapshotResult {
  files: WorkspaceSnapshot;
  truncated: boolean;
  truncateReason?: string;
}

const SKIP_DIRS = new Set([
  ".git",
  ".worktrees",
  "node_modules",
  "dist",
  "dist-server",
  ".next",
  ".wrangler",
  ".cache",
  "build",
  "coverage",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".turbo",
]);
const WORKSPACE_PROBE_IGNORE = new Set([
  ".git",
  ".worktrees",
  ".hg",
  ".svn",
  ".DS_Store",
  "Thumbs.db",
  "node_modules",
  ".cache",
  ".next",
  ".wrangler",
  "dist",
  "dist-server",
  "build",
  "coverage",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".turbo",
]);
const EXCERPT_EXTS = new Set([".html", ".htm", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".css", ".json", ".py", ".md"]);
const FILE_EXT_TOKEN_RE =
  /^[\w./@-]+\.(?:html?|js|mjs|cjs|ts|tsx|jsx|css|json|py|md|txt|csv|svg|ya?ml|sh)$/i;
const BACKTICK_SPAN_RE = /`([^`\n\s]{1,240})`/g;
const BARE_TOKEN_RE = /(?:^|[\s([])([^\s()[\]`"']{1,240})/g;
const FENCED_CODE_RE = /```[\s\S]*?```/g;
const BACKTICK_SHELL_CMD_RE =
  /`(?:node|npx|npm|pnpm|yarn|bun|deno|python3?|bash|sh|zsh|chmod|ls|cat|curl|git|rm|cp|mv|mkdir|cd|tsx|ts-node|vitest|jest|pytest|tsc|oxlint|eslint|prettier|wrangler|gh|docker|kubectl|tar|unzip|zip|make|cargo|go)\s+[^`\n]+`/gi;
const ARCHIVE_REF_CONTEXT_RE =
  /(?:解压|压缩包|归档|打包产物|\.zip|\.tar(?:\.gz)?|\.tgz|\bextract(?:ed)?\b|\bunzip\b|\barchive\b)/i;
const RESPONSIVE_HINT_RE = /(?:移动|手机|响应式|多端|多终端|390|mobile|responsive|viewport|desktop)/i;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/;
const AUTH_WAIT_RE =
  /(?:github\.com\/login\/device|\b(?:device|verification|one-time|user)\s+code\b|设备码|一次性验证码|授权码|登录验证码|请(?:你|您)?(?:先)?(?:打开|访问|点击|前往|完成)[^\n]{0,30}(?:授权|登录|认证|验证)|(?:打开|点击|访问|使用)[^\n]{0,20}(?:授权|登录)链接|请(?:先)?提供[^\n]{0,20}(?:密钥|token|凭证|密码|账号|api\s*key)|\b(?:sign|log)\s+in\s+(?:to|via|at)\b|\bcomplete\s+(?:the\s+)?(?:login|auth|oauth|authorization)\b|\bauthorize\s+(?:at|via|with)\s+https?:\/\/|\brequires?\s+(?:your\s+)?(?:login|authentication|authorization|credentials|2fa|mfa)\b)/i;
const DECISION_WAIT_RE =
  /(?:需要(?:你|您)(?:先)?(?:确认|拍板|决定|选择|授权|审批|批准)|请(?:你|您)?(?:确认|拍板|选择|决定)(?:后|以下|方案|是否)|等待(?:你|您)(?:的)?(?:确认|拍板|授权|回复|决定)|无法继续[^\n]{0,30}(?:确认|授权|决策)|\bneeds?\s+your\s+(?:approval|decision|confirmation|input|sign-?off)\s+(?:before|to\s+proceed)\b|\bwaiting\s+for\s+(?:your\s+)?(?:approval|decision|confirmation|authorization)\b|\bplease\s+(?:choose|confirm|decide|approve)\s+(?:before|which|whether|to\s+proceed)\b)/i;
const DEFAULT_MAX_SNAPSHOT_FILES = 5_000;
const DEFAULT_SYNC_SNAPSHOT_BUDGET_MS = 250;
const DEFAULT_ASYNC_SNAPSHOT_BUDGET_MS = 600;
const MAX_NESTED_REPOS = 24;
const NESTED_REPO_MAX_DEPTH = 2;
const POSIX_GIT_CANDIDATE_PATHS = ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git", "/bin/git"];
const WIN32_GIT_CANDIDATE_PATHS = [
  "C:\\Program Files\\Git\\cmd\\git.exe",
  "C:\\Program Files\\Git\\bin\\git.exe",
  "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
];

let cachedGitExecutable: string | null | undefined;

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform !== "win32") {
      accessSync(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function stripOuterQuotes(dir: string): string {
  if (dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
    return dir.slice(1, -1).trim();
  }
  return dir;
}

/** Resolves the git executable by scanning `PATH` first, then falling back to standard install locations. */
export function resolveGitExecutable(options?: {
  envPath?: string;
  platform?: NodeJS.Platform;
  bypassCache?: boolean;
}): string | null {
  const useCache =
    !options?.bypassCache && options?.envPath === undefined && options?.platform === undefined;
  if (useCache && cachedGitExecutable !== undefined) return cachedGitExecutable;

  const platform = options?.platform ?? process.platform;
  const envPath = options?.envPath ?? process.env.PATH ?? "";
  const binNames = platform === "win32" ? ["git.exe"] : ["git"];
  const pathSep = platform === "win32" ? ";" : path.delimiter;

  for (const rawDir of envPath.split(pathSep)) {
    const dir = stripOuterQuotes(rawDir.trim());
    if (!dir) continue;
    for (const binName of binNames) {
      const candidate = path.join(dir, binName);
      if (isExecutableFile(candidate, platform)) {
        if (useCache) cachedGitExecutable = candidate;
        return candidate;
      }
    }
  }

  const fallbacks = platform === "win32" ? WIN32_GIT_CANDIDATE_PATHS : POSIX_GIT_CANDIDATE_PATHS;
  for (const candidate of fallbacks) {
    if (isExecutableFile(candidate, platform)) {
      if (useCache) cachedGitExecutable = candidate;
      return candidate;
    }
  }

  if (useCache) cachedGitExecutable = null;
  return null;
}

function readSortedEntries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return null;
  }
}

function statRegularFile(absPath: string): { size: number; mtimeMs: number } | null {
  try {
    const st = statSync(absPath);
    return st.isFile() ? { size: st.size, mtimeMs: Math.trunc(st.mtimeMs) } : null;
  } catch {
    return null;
  }
}

function isSameFileMeta(a?: { size: number; mtimeMs: number }, b?: { size: number; mtimeMs: number }): boolean {
  if (!a || !b) return false;
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function safeRealpath(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

function isWithinRealRoot(realPath: string, realRoot: string): boolean {
  return realPath === realRoot || realPath.startsWith(`${realRoot}${path.sep}`);
}

function resolveUnderWorkspace(cwd: string, relOrAbs: string): { abs: string; rel: string } | null {
  const root = path.resolve(cwd);
  const abs = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(root, relOrAbs);
  if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) return null;
  const rel = toPosix(path.relative(root, abs));
  if (!rel || rel === "." || rel.startsWith("..")) return null;

  const realRoot = safeRealpath(root) ?? root;
  let existsLexically = false;
  try {
    lstatSync(abs);
    existsLexically = true;
  } catch {
    existsLexically = false;
  }
  if (existsLexically) {
    const realTarget = safeRealpath(abs);
    if (!realTarget || !isWithinRealRoot(realTarget, realRoot)) return null;
    return { abs, rel };
  }

  let parent = path.dirname(abs);
  while (parent !== root && parent.startsWith(`${root}${path.sep}`)) {
    try {
      lstatSync(parent);
      break;
    } catch {
      const next = path.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
  }
  const realParent = safeRealpath(parent);
  if (!realParent || !isWithinRealRoot(realParent, realRoot)) return null;
  return { abs, rel };
}

function probeDirectoryEntries(dir: string, depth: number, budget: { visited: number }): "existing" | "unknown" | null {
  if (depth > 3) return null;
  const entries = readSortedEntries(dir);
  if (!entries) return null;
  for (const entry of entries.filter((item) => !WORKSPACE_PROBE_IGNORE.has(item.name))) {
    if (budget.visited >= 100) return "unknown";
    budget.visited += 1;
    if (entry.isFile()) return "existing";
    if (!entry.isDirectory()) continue;
    const nested = probeDirectoryEntries(path.join(dir, entry.name), depth + 1, budget);
    if (nested) return nested;
  }
  return null;
}

/** Quickly detects whether cwd contains an existing project, is empty, or is unavailable. */
export function detectWorkspaceProjectState(cwd?: string): WorkspaceProjectState {
  if (!cwd || !existsSync(cwd)) return "unknown";
  const root = path.resolve(cwd);
  if (!readSortedEntries(root)) return "unknown";
  return probeDirectoryEntries(root, 0, { visited: 0 }) ?? "empty";
}

/** Detects whether an isolated worker reply is waiting on human login/device-code auth or a user decision. */
export function detectWorkerAwaitingUserInput(replyText: string): { awaiting: boolean; reason?: string } {
  const trimmed = replyText.trim();
  if (!trimmed) return { awaiting: false };
  const isZh = CJK_CHAR_RE.test(trimmed);
  if (AUTH_WAIT_RE.test(trimmed)) {
    return {
      awaiting: true,
      reason: isZh ? "等待用户完成授权或登录" : "Waiting for user authorization or login",
    };
  }
  if (DECISION_WAIT_RE.test(trimmed)) {
    return {
      awaiting: true,
      reason: isZh ? "等待用户确认或决策" : "Waiting for user confirmation or decision",
    };
  }
  return { awaiting: false };
}

function walkSnapshotSync(params: {
  root: string;
  dir: string;
  depth: number;
  maxFiles: number;
  deadline: number;
  out: WorkspaceSnapshot;
}): void {
  const { root, dir, depth, maxFiles, deadline, out } = params;
  if (depth > 8 || out.size >= maxFiles || Date.now() >= deadline) return;
  const entries = readSortedEntries(dir);
  if (!entries) return;
  for (const entry of entries) {
    if (out.size >= maxFiles || Date.now() >= deadline) return;
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSnapshotSync({ root, dir: abs, depth: depth + 1, maxFiles, deadline, out });
    } else if (entry.isFile()) {
      const meta = statRegularFile(abs);
      if (meta) out.set(toPosix(path.relative(root, abs)), meta);
    }
  }
}

/** Captures a lightweight size/mtime snapshot of files under cwd (depth <= 8, bounded count & time). */
export function snapshotWorkspaceFiles(
  cwd?: string,
  options?: { maxFiles?: number; timeBudgetMs?: number },
): WorkspaceSnapshot {
  const out: WorkspaceSnapshot = new Map();
  if (!cwd || !existsSync(cwd)) return out;
  const root = path.resolve(cwd);
  walkSnapshotSync({
    root,
    dir: root,
    depth: 0,
    maxFiles: options?.maxFiles ?? DEFAULT_MAX_SNAPSHOT_FILES,
    deadline: Date.now() + (options?.timeBudgetMs ?? DEFAULT_SYNC_SNAPSHOT_BUDGET_MS),
    out,
  });
  return out;
}

async function readSortedEntriesAsync(dir: string) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return null;
  }
}

async function statRegularFileAsync(absPath: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const st = await stat(absPath);
    return st.isFile() ? { size: st.size, mtimeMs: Math.trunc(st.mtimeMs) } : null;
  } catch {
    return null;
  }
}

interface AsyncSnapshotState {
  root: string;
  maxFiles: number;
  budgetMs: number;
  deadline: number;
  files: WorkspaceSnapshot;
  truncated: boolean;
  truncateReason?: string;
}

function checkSnapshotBudget(state: AsyncSnapshotState): boolean {
  if (state.files.size >= state.maxFiles) {
    state.truncated = true;
    state.truncateReason = `Workspace scan exceeded ${state.maxFiles} file limit`;
    return false;
  }
  if (Date.now() >= state.deadline) {
    state.truncated = true;
    state.truncateReason = `Workspace scan exceeded ${state.budgetMs}ms budget`;
    return false;
  }
  return true;
}

async function walkSnapshotAsync(state: AsyncSnapshotState, dir: string, depth: number): Promise<void> {
  if (depth > 8 || state.truncated || !checkSnapshotBudget(state)) return;
  const entries = await readSortedEntriesAsync(dir);
  if (!entries) return;
  for (const entry of entries) {
    if (!checkSnapshotBudget(state)) return;
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkSnapshotAsync(state, abs, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    const meta = await statRegularFileAsync(abs);
    if (meta) state.files.set(toPosix(path.relative(state.root, abs)), meta);
  }
}

/** Captures a bounded async workspace file snapshot without blocking the host event loop. */
export async function snapshotWorkspaceFilesAsync(
  cwd?: string,
  options?: { maxFiles?: number; timeBudgetMs?: number },
): Promise<WorkspaceSnapshotResult> {
  const files: WorkspaceSnapshot = new Map();
  if (!cwd || !existsSync(cwd)) return { files, truncated: false };
  const budgetMs = options?.timeBudgetMs ?? DEFAULT_ASYNC_SNAPSHOT_BUDGET_MS;
  const state: AsyncSnapshotState = {
    root: path.resolve(cwd),
    maxFiles: options?.maxFiles ?? DEFAULT_MAX_SNAPSHOT_FILES,
    budgetMs,
    deadline: Date.now() + budgetMs,
    files,
    truncated: false,
  };
  await walkSnapshotAsync(state, state.root, 0);
  return {
    files: state.files,
    truncated: state.truncated,
    ...(state.truncateReason ? { truncateReason: state.truncateReason } : {}),
  };
}

function parseGitPorcelain(stdout: string): Array<{ status: string; path: string }> {
  const out: Array<{ status: string; path: string }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    let candidate = rawLine.slice(3).trim();
    const arrowIdx = candidate.indexOf(" -> ");
    if (arrowIdx >= 0) candidate = candidate.slice(arrowIdx + 4).trim();
    candidate = candidate.replace(/^"(.*)"$/, "$1");
    if (candidate) out.push({ status, path: toPosix(candidate) });
  }
  return out;
}

function prefixRepoRel(repoRel: string, fileRel: string): string {
  return repoRel ? `${repoRel}/${fileRel}` : fileRel;
}

function walkNestedGitReposSync(
  root: string,
  dir: string,
  depth: number,
  deadline: number,
  repos: string[],
): void {
  if (depth > NESTED_REPO_MAX_DEPTH || repos.length >= MAX_NESTED_REPOS || Date.now() >= deadline) return;
  const entries = readSortedEntries(dir);
  if (!entries) return;
  for (const entry of entries) {
    if (repos.length >= MAX_NESTED_REPOS || Date.now() >= deadline) return;
    if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (existsSync(path.join(abs, ".git"))) {
      repos.push(toPosix(path.relative(root, abs)));
    } else if (depth < NESTED_REPO_MAX_DEPTH) {
      walkNestedGitReposSync(root, abs, depth + 1, deadline, repos);
    }
  }
}

function discoverNestedGitReposSync(cwd: string): string[] {
  const root = path.resolve(cwd);
  if (existsSync(path.join(root, ".git"))) return [""];
  const repos: string[] = [];
  walkNestedGitReposSync(root, root, 1, Date.now() + 150, repos);
  return repos.sort((a, b) => a.localeCompare(b));
}

async function walkNestedGitReposAsync(
  root: string,
  dir: string,
  depth: number,
  deadline: number,
  repos: string[],
): Promise<void> {
  if (depth > NESTED_REPO_MAX_DEPTH || repos.length >= MAX_NESTED_REPOS || Date.now() >= deadline) return;
  const entries = await readSortedEntriesAsync(dir);
  if (!entries) return;
  for (const entry of entries) {
    if (repos.length >= MAX_NESTED_REPOS || Date.now() >= deadline) return;
    if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (existsSync(path.join(abs, ".git"))) {
      repos.push(toPosix(path.relative(root, abs)));
    } else if (depth < NESTED_REPO_MAX_DEPTH) {
      await walkNestedGitReposAsync(root, abs, depth + 1, deadline, repos);
    }
  }
}

async function discoverNestedGitReposAsync(cwd: string): Promise<string[]> {
  const root = path.resolve(cwd);
  if (existsSync(path.join(root, ".git"))) return [""];
  const repos: string[] = [];
  await walkNestedGitReposAsync(root, root, 1, Date.now() + 250, repos);
  return repos.sort((a, b) => a.localeCompare(b));
}

async function listGitChangedEntries(repoCwd: string): Promise<Array<{ status: string; path: string }>> {
  const gitBin = resolveGitExecutable();
  if (!gitBin || !existsSync(path.join(repoCwd, ".git"))) return [];
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      ["-C", repoCwd, "-c", "core.quotepath=false", "status", "--porcelain", "-uall"],
      { timeout: 2_500 },
    );
    return parseGitPorcelain(stdout);
  } catch {
    return [];
  }
}

function readGitHeadSync(gitBin: string, repoCwd: string): string | undefined {
  try {
    const headOut = execFileSync(gitBin, ["-C", repoCwd, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return headOut || undefined;
  } catch {
    return undefined;
  }
}

async function readGitHeadAsync(gitBin: string, repoCwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(gitBin, ["-C", repoCwd, "rev-parse", "HEAD"], { timeout: 1_500 });
    const headOut = stdout.trim();
    return headOut || undefined;
  } catch {
    return undefined;
  }
}

function readGitDirtySync(
  gitBin: string,
  repoCwd: string,
  relRoot = "",
): Map<string, GitDirtyEntry> | undefined {
  try {
    const statusOut = execFileSync(
      gitBin,
      ["-C", repoCwd, "-c", "core.quotepath=false", "status", "--porcelain", "-uall"],
      {
        encoding: "utf8",
        timeout: 1_500,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const gitDirty = new Map<string, GitDirtyEntry>();
    for (const entry of parseGitPorcelain(statusOut)) {
      const resolved = resolveUnderWorkspace(repoCwd, entry.path);
      if (!resolved) continue;
      const meta = statRegularFile(resolved.abs);
      if (meta) {
        gitDirty.set(prefixRepoRel(relRoot, resolved.rel), { status: entry.status, ...meta });
      } else if (entry.status.includes("D")) {
        gitDirty.set(prefixRepoRel(relRoot, resolved.rel), {
          status: entry.status,
          size: -1,
          mtimeMs: -1,
          deleted: true,
        });
      }
    }
    return gitDirty;
  } catch {
    return undefined;
  }
}

async function readGitDirtyAsync(
  gitBin: string,
  repoCwd: string,
  relRoot = "",
): Promise<Map<string, GitDirtyEntry> | undefined> {
  try {
    const { stdout } = await execFileAsync(
      gitBin,
      ["-C", repoCwd, "-c", "core.quotepath=false", "status", "--porcelain", "-uall"],
      { timeout: 1_500 },
    );
    const gitDirty = new Map<string, GitDirtyEntry>();
    for (const entry of parseGitPorcelain(stdout)) {
      const resolved = resolveUnderWorkspace(repoCwd, entry.path);
      if (!resolved) continue;
      const meta = await statRegularFileAsync(resolved.abs);
      if (meta) {
        gitDirty.set(prefixRepoRel(relRoot, resolved.rel), { status: entry.status, ...meta });
      } else if (entry.status.includes("D")) {
        gitDirty.set(prefixRepoRel(relRoot, resolved.rel), {
          status: entry.status,
          size: -1,
          mtimeMs: -1,
          deleted: true,
        });
      }
    }
    return gitDirty;
  } catch {
    return undefined;
  }
}

/** Captures both a bounded file snapshot and pre-existing git HEAD / dirty baseline before execution. */
export function captureWorkspaceBaseline(cwd?: string): WorkspaceBaseline {
  const files = snapshotWorkspaceFiles(cwd);
  const gitBin = resolveGitExecutable();
  if (!cwd || !gitBin) {
    return { files };
  }
  const root = path.resolve(cwd);
  if (existsSync(path.join(root, ".git"))) {
    const gitHead = readGitHeadSync(gitBin, root);
    const gitDirty = readGitDirtySync(gitBin, root);
    return {
      files,
      ...(gitHead ? { gitHead } : {}),
      ...(gitDirty ? { gitDirty } : {}),
    };
  }
  const repoRoots = discoverNestedGitReposSync(root);
  if (repoRoots.length === 0) return { files };
  const nestedRepos: GitRepoBaseline[] = repoRoots.map((relRoot) => {
    const repoAbs = path.join(root, relRoot);
    const gitHead = readGitHeadSync(gitBin, repoAbs);
    const gitDirty = readGitDirtySync(gitBin, repoAbs, relRoot);
    return {
      relRoot,
      ...(gitHead ? { gitHead } : {}),
      ...(gitDirty ? { gitDirty } : {}),
    };
  });
  return { files, nestedRepos };
}

/** Non-blocking async baseline capture supporting root git repos and shallow multi-repo directories. */
export async function captureWorkspaceBaselineAsync(
  cwd?: string,
  options?: { maxFiles?: number; timeBudgetMs?: number },
): Promise<WorkspaceBaseline> {
  const snap = await snapshotWorkspaceFilesAsync(cwd, options);
  const gitBin = resolveGitExecutable();
  const base: WorkspaceBaseline = {
    files: snap.files,
    ...(snap.truncated ? { truncated: true, truncateReason: snap.truncateReason } : {}),
  };
  if (!cwd || !gitBin) return base;
  const root = path.resolve(cwd);
  if (existsSync(path.join(root, ".git"))) {
    const [gitHead, gitDirty] = await Promise.all([readGitHeadAsync(gitBin, root), readGitDirtyAsync(gitBin, root)]);
    return {
      ...base,
      ...(gitHead ? { gitHead } : {}),
      ...(gitDirty ? { gitDirty } : {}),
    };
  }
  const repoRoots = await discoverNestedGitReposAsync(root);
  if (repoRoots.length === 0) return base;
  const nestedRepos: GitRepoBaseline[] = [];
  for (let i = 0; i < repoRoots.length; i += 4) {
    const chunk = repoRoots.slice(i, i + 4);
    const results = await Promise.all(
      chunk.map(async (relRoot): Promise<GitRepoBaseline> => {
        const repoAbs = path.join(root, relRoot);
        const [gitHead, gitDirty] = await Promise.all([
          readGitHeadAsync(gitBin, repoAbs),
          readGitDirtyAsync(gitBin, repoAbs, relRoot),
        ]);
        return {
          relRoot,
          ...(gitHead ? { gitHead } : {}),
          ...(gitDirty ? { gitDirty } : {}),
        };
      }),
    );
    nestedRepos.push(...results);
  }
  return { ...base, nestedRepos };
}

function collectSnapshotDiffs(
  before: WorkspaceSnapshot | undefined,
  after: WorkspaceSnapshot,
  changed: Set<string>,
  deleted: Set<string>,
  afterTruncated = false,
): void {
  for (const [rel, meta] of after.entries()) {
    if (!isSameFileMeta(before?.get(rel), meta)) {
      changed.add(rel);
    }
  }
  if (before && !afterTruncated) {
    for (const rel of before.keys()) {
      if (!after.has(rel)) {
        deleted.add(rel);
      }
    }
  }
}

async function collectSnapshotGitFallback(
  cwd: string,
  before: WorkspaceSnapshot | undefined,
  after: WorkspaceSnapshot,
  changed: Set<string>,
  deleted?: Set<string>,
): Promise<void> {
  for (const entry of await listGitChangedEntries(cwd)) {
    const resolved = resolveUnderWorkspace(cwd, entry.path);
    if (!resolved) continue;
    const meta = statRegularFile(resolved.abs);
    if (!meta) {
      if (deleted && entry.status.includes("D")) {
        deleted.add(resolved.rel);
      }
      continue;
    }
    if (isSameFileMeta(before?.get(resolved.rel), after.get(resolved.rel))) continue;
    changed.add(resolved.rel);
  }
}

/** Computes relative workspace files added or modified since baseline snapshot. */
export async function diffWorkspaceSnapshots(
  before: WorkspaceSnapshot | undefined,
  cwd?: string,
  options?: { maxFiles?: number; timeBudgetMs?: number },
): Promise<string[]> {
  if (!cwd || !existsSync(cwd)) return [];
  const after = await snapshotWorkspaceFilesAsync(cwd, options);
  const changed = new Set<string>();
  const deleted = new Set<string>();
  if (before) {
    collectSnapshotDiffs(before, after.files, changed, deleted, after.truncated);
  }
  if (!before || changed.size === 0) {
    await collectSnapshotGitFallback(cwd, before, after.files, changed, deleted);
  }
  return [...changed].sort((a, b) => a.localeCompare(b));
}

function isUnchangedGitDirtyEntry(
  fullRel: string,
  status: string,
  meta: { size: number; mtimeMs: number },
  dirtyMap?: Map<string, GitDirtyEntry>,
  fileMap?: WorkspaceSnapshot,
): boolean {
  const prevGit = dirtyMap?.get(fullRel);
  if (prevGit) {
    return !prevGit.deleted && prevGit.status === status && isSameFileMeta(prevGit, meta);
  }
  if (dirtyMap) return false;
  return isSameFileMeta(fileMap?.get(fullRel), meta);
}

async function collectGitDirtyDiffsForRepo(params: {
  repoCwd: string;
  relRoot: string;
  dirtyMap?: Map<string, GitDirtyEntry>;
  fileMap?: WorkspaceSnapshot;
  changed: Set<string>;
  deleted: Set<string>;
}): Promise<void> {
  for (const entry of await listGitChangedEntries(params.repoCwd)) {
    const resolved = resolveUnderWorkspace(params.repoCwd, entry.path);
    if (!resolved) continue;
    const meta = await statRegularFileAsync(resolved.abs);
    const fullRel = prefixRepoRel(params.relRoot, resolved.rel);
    if (!meta) {
      if (entry.status.includes("D")) {
        const prev = params.dirtyMap?.get(fullRel);
        if (prev?.deleted && prev.status === entry.status) continue;
        params.deleted.add(fullRel);
      }
      continue;
    }
    if (isUnchangedGitDirtyEntry(fullRel, entry.status, meta, params.dirtyMap, params.fileMap)) {
      continue;
    }
    params.changed.add(fullRel);
  }
}

async function collectGitCommittedDiffsForRepo(
  repoCwd: string,
  relRoot: string,
  baseHead: string,
  changed: Set<string>,
  deleted: Set<string>,
): Promise<void> {
  const gitBin = resolveGitExecutable();
  if (!gitBin) return;
  try {
    const currentHead = await readGitHeadAsync(gitBin, repoCwd);
    if (!currentHead || currentHead === baseHead) return;
    const { stdout: diffOut } = await execFileAsync(
      gitBin,
      ["-C", repoCwd, "-c", "core.quotepath=false", "diff", "--name-status", baseHead, "HEAD"],
      { timeout: 2_500 },
    );
    for (const rawLine of diffOut.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const parts = trimmed.split("\t");
      const status = parts[0] ?? "";
      if (status.startsWith("R") && parts.length >= 3) {
        const oldPath = parts[1]!.replace(/^"(.*)"$/, "$1");
        const newPath = parts[2]!.replace(/^"(.*)"$/, "$1");
        const oldResolved = resolveUnderWorkspace(repoCwd, toPosix(oldPath));
        if (oldResolved && !(await statRegularFileAsync(oldResolved.abs))) {
          deleted.add(prefixRepoRel(relRoot, oldResolved.rel));
        }
        const newResolved = resolveUnderWorkspace(repoCwd, toPosix(newPath));
        if (newResolved && (await statRegularFileAsync(newResolved.abs))) {
          changed.add(prefixRepoRel(relRoot, newResolved.rel));
        }
        continue;
      }
      if (status.startsWith("C") && parts.length >= 3) {
        const newPath = parts[2]!.replace(/^"(.*)"$/, "$1");
        const resolved = resolveUnderWorkspace(repoCwd, toPosix(newPath));
        if (resolved && (await statRegularFileAsync(resolved.abs))) {
          changed.add(prefixRepoRel(relRoot, resolved.rel));
        }
        continue;
      }
      if (parts.length < 2) continue;
      const candidate = parts[1]!.replace(/^"(.*)"$/, "$1");
      if (!candidate) continue;
      const resolved = resolveUnderWorkspace(repoCwd, toPosix(candidate));
      if (!resolved) continue;
      const exists = Boolean(await statRegularFileAsync(resolved.abs));
      if (status.startsWith("D")) {
        if (!exists) deleted.add(prefixRepoRel(relRoot, resolved.rel));
      } else if (exists) {
        changed.add(prefixRepoRel(relRoot, resolved.rel));
      }
    }
  } catch {
    // Ignore git commit comparison errors.
  }
}

export async function readBoundedGitDiffStat(
  cwd: string,
  baseGitHead?: string,
  relPaths?: readonly string[],
): Promise<string | undefined> {
  const gitBin = resolveGitExecutable();
  if (!gitBin || !existsSync(path.join(path.resolve(cwd), ".git"))) return undefined;
  const safeHead = baseGitHead && /^[0-9a-f]{7,64}$/i.test(baseGitHead) ? baseGitHead : "HEAD";
  const pathSpecs = (relPaths ?? [])
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("-") && !p.startsWith(".worktrees/") && !p.startsWith("node_modules/"))
    .slice(0, 24);
  const args = ["-C", path.resolve(cwd), "-c", "core.quotepath=false", "diff", "--stat", safeHead];
  if (pathSpecs.length > 0) {
    args.push("--", ...pathSpecs);
  }
  try {
    const { stdout } = await execFileAsync(gitBin, args, { timeout: 1_500 });
    const trimmed = stdout.trim();
    return trimmed ? trimmed.slice(0, 1_200) : undefined;
  } catch {
    return undefined;
  }
}

export interface WorkspaceDiffDetails {
  changedFiles: string[];
  deletedFiles: string[];
  afterFiles: WorkspaceSnapshot;
  nestedRepoRoots: string[];
  hasRootGit: boolean;
  truncated: boolean;
  truncateReason?: string;
}

async function diffSingleNestedRepo(params: {
  root: string;
  relRoot: string;
  repoBaseline: GitRepoBaseline | undefined;
  baselineFiles: WorkspaceSnapshot | undefined;
  changed: Set<string>;
  deleted: Set<string>;
}): Promise<void> {
  const repoAbs = path.join(params.root, params.relRoot);
  if (!existsSync(path.join(repoAbs, ".git"))) return;
  await collectGitDirtyDiffsForRepo({
    repoCwd: repoAbs,
    relRoot: params.relRoot,
    dirtyMap: params.repoBaseline?.gitDirty,
    fileMap: params.baselineFiles,
    changed: params.changed,
    deleted: params.deleted,
  });
  if (params.repoBaseline?.gitHead) {
    await collectGitCommittedDiffsForRepo(
      repoAbs,
      params.relRoot,
      params.repoBaseline.gitHead,
      params.changed,
      params.deleted,
    );
  }
}

async function diffNestedRepos(params: {
  root: string;
  baseline: WorkspaceBaseline | undefined;
  changed: Set<string>;
  deleted: Set<string>;
}): Promise<string[]> {
  const baselineRepoMap = new Map((params.baseline?.nestedRepos ?? []).map((r) => [r.relRoot, r]));
  const discoveredRoots = await discoverNestedGitReposAsync(params.root);
  const nestedRepoRoots = [...new Set([...baselineRepoMap.keys(), ...discoveredRoots])].sort((a, b) =>
    a.localeCompare(b),
  );
  for (let i = 0; i < nestedRepoRoots.length; i += 4) {
    const chunk = nestedRepoRoots.slice(i, i + 4);
    await Promise.all(
      chunk.map((relRoot) =>
        diffSingleNestedRepo({
          root: params.root,
          relRoot,
          repoBaseline: baselineRepoMap.get(relRoot),
          baselineFiles: params.baseline?.files,
          changed: params.changed,
          deleted: params.deleted,
        }),
      ),
    );
  }
  return nestedRepoRoots;
}

export async function diffWorkspaceBaselineDetailed(
  baseline: WorkspaceBaseline | undefined,
  cwd: string,
  options?: { maxFiles?: number; timeBudgetMs?: number },
): Promise<WorkspaceDiffDetails> {
  const root = path.resolve(cwd);
  const after = await snapshotWorkspaceFilesAsync(root, options);
  const changed = new Set<string>();
  const deleted = new Set<string>();
  collectSnapshotDiffs(baseline?.files, after.files, changed, deleted, after.truncated);

  const hasRootGit = existsSync(path.join(root, ".git"));
  let nestedRepoRoots: string[] = [];
  if (hasRootGit) {
    await collectGitDirtyDiffsForRepo({
      repoCwd: root,
      relRoot: "",
      dirtyMap: baseline?.gitDirty,
      fileMap: baseline?.files,
      changed,
      deleted,
    });
    if (baseline?.gitHead) {
      await collectGitCommittedDiffsForRepo(root, "", baseline.gitHead, changed, deleted);
    }
  } else {
    nestedRepoRoots = await diffNestedRepos({ root, baseline, changed, deleted });
  }

  for (const rel of changed) {
    deleted.delete(rel);
  }

  return {
    changedFiles: [...changed].sort((a, b) => a.localeCompare(b)),
    deletedFiles: [...deleted].sort((a, b) => a.localeCompare(b)),
    afterFiles: after.files,
    nestedRepoRoots,
    hasRootGit,
    truncated: Boolean(after.truncated || baseline?.truncated),
    truncateReason: after.truncateReason ?? baseline?.truncateReason,
  };
}

/** Computes files added, modified, or committed since a WorkspaceBaseline without misattributing untouched dirty files. */
export async function diffWorkspaceBaseline(
  baseline: WorkspaceBaseline | undefined,
  cwd?: string,
  options?: { maxFiles?: number; timeBudgetMs?: number },
): Promise<string[]> {
  if (!cwd || !existsSync(cwd)) return [];
  const details = await diffWorkspaceBaselineDetailed(baseline, cwd, options);
  return details.changedFiles;
}

const CLAUSE_SEPARATORS = new Set([",", "，", ";", "；", "。", "!", "！", "?", "？", "\n"]);

function isInArchiveMentionContext(text: string, matchIndex: number): boolean {
  const start = Math.max(0, matchIndex - 48);
  let clauseStart = start;
  for (let i = matchIndex - 1; i >= start; i -= 1) {
    if (CLAUSE_SEPARATORS.has(text[i]!)) {
      clauseStart = i + 1;
      break;
    }
  }
  const clauseBefore = text.slice(clauseStart, matchIndex);
  const lineEndIdx = text.indexOf("\n", matchIndex);
  const lineEnd = lineEndIdx >= 0 ? lineEndIdx : text.length;
  const immediateNote = text.slice(matchIndex, Math.min(lineEnd, matchIndex + 40));
  return ARCHIVE_REF_CONTEXT_RE.test(clauseBefore) || /^\S+\s*[（(]\s*(?:解压|extracted|from\s+archive)/i.test(immediateNote);
}

function normalizeClaimedCandidate(
  raw: string,
  matchIndex: number,
  text: string,
  cwd?: string,
): string | null {
  const cleaned = raw.trim().replace(/[),.;:'"`]+$/, "");
  if (!cleaned || /\s/.test(cleaned) || cleaned.startsWith("-") || /^https?:\/\//i.test(cleaned)) return null;
  if (/(?:providers\/antigravity\/|\/antigravity-acp\/brain\/|node_modules\/)/i.test(cleaned)) return null;
  if (cleaned.startsWith("/api/") || cleaned.startsWith("/v1/")) return null;
  if (cwd && path.isAbsolute(cleaned)) {
    const resolved = resolveUnderWorkspace(cwd, cleaned);
    return resolved && FILE_EXT_TOKEN_RE.test(resolved.rel) ? resolved.rel : null;
  }
  if (path.isAbsolute(cleaned) || cleaned.startsWith("..")) return null;
  const relPosix = toPosix(cleaned.replace(/^\.\//, ""));
  if (!FILE_EXT_TOKEN_RE.test(relPosix) || isInArchiveMentionContext(text, matchIndex)) return null;
  return relPosix;
}

const TRAILING_PATH_PUNCTUATION = new Set([")", ",", ".", ";", ":", "'", '"', "`"]);
const MAX_EXTERNAL_HASH_BYTES = 2 * 1024 * 1024;

function trimTrailingPathPunctuation(raw: string): string {
  const trimmed = raw.trim();
  let end = trimmed.length;
  while (end > 0 && TRAILING_PATH_PUNCTUATION.has(trimmed[end - 1]!)) {
    end -= 1;
  }
  return trimmed.slice(0, end);
}

export interface ExternalFileFingerprint {
  size: number;
  mtimeMs: number;
  sha256?: string;
}

function readExternalFileFingerprint(absPath: string): ExternalFileFingerprint | null {
  try {
    const st = statSync(absPath);
    if (!st.isFile()) return null;
    const sha256 =
      st.size <= MAX_EXTERNAL_HASH_BYTES
        ? createHash("sha256").update(readFileSync(absPath)).digest("hex")
        : undefined;
    return {
      size: st.size,
      mtimeMs: st.mtimeMs,
      ...(sha256 ? { sha256 } : {}),
    };
  } catch {
    return null;
  }
}

/** Captures file fingerprints for external absolute paths outside `cwd` before a run or cascade hop. */
export function captureExternalFileFingerprints(
  paths: readonly string[],
): Record<string, ExternalFileFingerprint> {
  const out: Record<string, ExternalFileFingerprint> = {};
  for (const absPath of paths) {
    if (!absPath || !path.isAbsolute(absPath) || Object.hasOwn(out, absPath)) continue;
    const fp = readExternalFileFingerprint(absPath);
    if (fp) out[absPath] = fp;
  }
  return out;
}

/** Extracts absolute file paths outside `cwd` mentioned in text or worker summary. */
export function extractExternalClaimedFilePaths(replyText: string, cwd?: string): string[] {
  const found = new Set<string>();
  const sanitized = replyText
    .replace(FENCED_CODE_RE, " ")
    .replace(BACKTICK_SHELL_CMD_RE, " ");
  const inspect = (raw: string, matchIndex: number): void => {
    const cleaned = trimTrailingPathPunctuation(raw);
    if (!cleaned || /\s/.test(cleaned) || cleaned.startsWith("-") || /^https?:\/\//i.test(cleaned)) return;
    if (/(?:providers\/antigravity\/|\/antigravity-acp\/brain\/|node_modules\/)/i.test(cleaned)) return;
    if (cleaned.startsWith("/api/") || cleaned.startsWith("/v1/")) return;
    if (!path.isAbsolute(cleaned) || !FILE_EXT_TOKEN_RE.test(cleaned)) return;
    if (isInArchiveMentionContext(sanitized, matchIndex)) return;
    if (cwd && resolveUnderWorkspace(cwd, cleaned)) return;
    found.add(cleaned);
  };
  for (const match of sanitized.matchAll(BACKTICK_SPAN_RE)) {
    if (match[1] && match.index !== undefined) inspect(match[1], match.index);
  }
  for (const match of sanitized.matchAll(BARE_TOKEN_RE)) {
    if (match[1] && match.index !== undefined) inspect(match[1], match.index);
  }
  return [...found].slice(0, 8);
}

function isExternalFingerprintMutated(
  current: ExternalFileFingerprint,
  prior: ExternalFileFingerprint,
): boolean {
  if (current.sha256 && prior.sha256) {
    return current.sha256 !== prior.sha256;
  }
  return current.size !== prior.size || current.mtimeMs > prior.mtimeMs;
}

function computeExternalMtimeThreshold(minMtimeMs: number | undefined, strictMtime: boolean): number | null {
  if (typeof minMtimeMs !== "number" || !Number.isFinite(minMtimeMs)) {
    return null;
  }
  return strictMtime ? minMtimeMs : minMtimeMs - 1_000;
}

function isExternalPathModified(
  absPath: string,
  threshold: number | null,
  priorFingerprints: Readonly<Record<string, ExternalFileFingerprint>> | undefined,
  strictMtime: boolean,
): boolean {
  const current = readExternalFileFingerprint(absPath);
  if (!current || current.size <= 0) return false;
  if (priorFingerprints && Object.hasOwn(priorFingerprints, absPath)) {
    return isExternalFingerprintMutated(current, priorFingerprints[absPath]!);
  }
  if (threshold === null) return false;
  return strictMtime ? current.mtimeMs > threshold : current.mtimeMs >= threshold;
}

function evaluateExternalModifiedFiles(
  externalPaths: readonly string[],
  options: {
    minMtimeMs?: number;
    priorFingerprints?: Readonly<Record<string, ExternalFileFingerprint>>;
    strictMtime?: boolean;
  },
): string[] {
  const { minMtimeMs, priorFingerprints, strictMtime = false } = options;
  if (externalPaths.length === 0) return [];
  const threshold = computeExternalMtimeThreshold(minMtimeMs, strictMtime);
  const modified: string[] = [];
  for (const absPath of externalPaths) {
    if (isExternalPathModified(absPath, threshold, priorFingerprints, strictMtime)) {
      modified.push(absPath);
    }
  }
  return modified;
}

/** Extracts plausible file paths mentioned in the worker summary, ignoring URLs, shell cmds, and archive unpack hints. */
export function extractClaimedFilePaths(replyText: string, cwd?: string): string[] {
  const found = new Set<string>();
  const sanitized = replyText
    .replace(FENCED_CODE_RE, " ")
    .replace(BACKTICK_SHELL_CMD_RE, " ");

  for (const match of sanitized.matchAll(BACKTICK_SPAN_RE)) {
    if (!match[1] || match.index === undefined) continue;
    const candidate = normalizeClaimedCandidate(match[1], match.index, sanitized, cwd);
    if (candidate) found.add(candidate);
  }
  for (const match of sanitized.matchAll(BARE_TOKEN_RE)) {
    if (!match[1] || match.index === undefined) continue;
    const candidate = normalizeClaimedCandidate(match[1], match.index, sanitized, cwd);
    if (candidate) found.add(candidate);
  }
  return [...found].slice(0, 16);
}

function excerptPriority(rel: string): number {
  const ext = path.extname(rel).toLowerCase();
  if (ext === ".html" || ext === ".htm") return 0;
  if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".jsx" || ext === ".py") {
    return 1;
  }
  if (ext === ".css" || ext === ".json") return 2;
  return 3;
}

/** Reads redacted excerpts of changed code/UI files so independent L2 audit is grounded in disk state. */
export function readGroundedFileExcerpts(
  cwd: string,
  relPaths: readonly string[],
  maxTotalBytes = 18_000,
  options?: { preserveOrder?: boolean },
): Array<{ path: string; excerpt: string }> {
  const orderedPaths = options?.preserveOrder
    ? [...relPaths]
    : [...relPaths].sort((a, b) => excerptPriority(a) - excerptPriority(b) || a.localeCompare(b));
  const out: Array<{ path: string; excerpt: string }> = [];
  let remaining = maxTotalBytes;
  for (const rel of orderedPaths) {
    if (remaining <= 200) break;
    const ext = path.extname(rel).toLowerCase();
    if (!EXCERPT_EXTS.has(ext)) continue;
    const resolved = resolveUnderWorkspace(cwd, rel);
    if (!resolved || !existsSync(resolved.abs)) continue;
    try {
      const content = readFileSync(resolved.abs, "utf8");
      const perFileBudget = ext === ".md" ? 2_400 : 9_000;
      const maxSlice = Math.min(remaining, perFileBudget);
      const redacted = redactSensitiveText(content);
      const excerpt =
        redacted.length > maxSlice
          ? `${redacted.slice(0, Math.floor(maxSlice * 0.38))}\n/* ...truncated... */\n${redacted.slice(-Math.floor(maxSlice * 0.6))}`
          : redacted;
      out.push({ path: resolved.rel, excerpt });
      remaining -= Buffer.byteLength(excerpt, "utf8");
    } catch {
      // Skip binary or unreadable files.
    }
  }
  return out;
}

async function checkModuleScriptSyntax(code: string): Promise<string | null> {
  const tempDir = path.join(tmpdir(), "pacehelm-checks");
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const tempFile = path.join(tempDir, `mod-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}.mjs`);
  try {
    writeFileSync(tempFile, code, { mode: 0o600 });
    await execFileAsync("node", ["--check", tempFile], { timeout: 5_000 });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "Module script syntax error";
  } finally {
    rmSync(tempFile, { force: true });
  }
}

async function checkHtmlSyntax(absPath: string, relPath: string): Promise<string | null> {
  const html = readFileSync(absPath, "utf8");
  if (!html.trim()) return `${relPath}: HTML file is empty`;
  const openScripts = (html.match(/<script\b[^>]*>/gi) ?? []).length;
  const closeScripts = (html.match(/<\/script>/gi) ?? []).length;
  if (openScripts !== closeScripts) {
    return `${relPath}: unbalanced <script> tags (${openScripts} open vs ${closeScripts} close)`;
  }

  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let blockIndex = 0;
  for (const match of html.matchAll(scriptRe)) {
    blockIndex += 1;
    const attrs = match[1] ?? "";
    const code = match[2] ?? "";
    if (/\bsrc\s*=/i.test(attrs) || !code.trim()) continue;
    const typeMatch = /\btype\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const scriptType = (typeMatch?.[1] ?? "").trim().toLowerCase();
    if (
      scriptType &&
      scriptType !== "text/javascript" &&
      scriptType !== "application/javascript" &&
      scriptType !== "module"
    ) {
      continue;
    }
    if (scriptType === "module") {
      const modErr = await checkModuleScriptSyntax(code);
      if (modErr) return `${relPath} (module script #${blockIndex}): ${modErr.split("\n")[0]}`;
    } else {
      try {
        new vm.Script(code, { filename: `${relPath}#script-${blockIndex}` });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return `${relPath} (script #${blockIndex}): ${msg}`;
      }
    }
  }
  return null;
}

async function checkFileSyntax(absPath: string, relPath: string): Promise<string | null> {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(readFileSync(absPath, "utf8"));
      return null;
    } catch (err) {
      return `${relPath}: ${err instanceof Error ? err.message : "Invalid JSON"}`;
    }
  }
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    try {
      await execFileAsync("node", ["--check", absPath], { timeout: 5_000 });
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "JS syntax error";
      return `${relPath}: ${msg.split("\n").slice(0, 2).join(" ")}`;
    }
  }
  if (ext === ".html" || ext === ".htm") {
    return checkHtmlSyntax(absPath, relPath);
  }
  if (ext === ".py") {
    try {
      await execFileAsync("python3", ["-m", "py_compile", absPath], { timeout: 5_000 });
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      const msg = err instanceof Error ? err.message : "Python syntax error";
      return `${relPath}: ${msg.split("\n").slice(0, 2).join(" ")}`;
    }
  }
  return null;
}

function findMissingHtmlAssets(cwd: string, htmlAbsPath: string, htmlRelPath: string): string[] {
  const html = readFileSync(htmlAbsPath, "utf8");
  const missing: string[] = [];
  const attrRe = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  const htmlDir = path.dirname(htmlAbsPath);
  const root = path.resolve(cwd);

  for (const match of html.matchAll(attrRe)) {
    const rawRef = (match[1] ?? "").trim();
    if (
      !rawRef ||
      rawRef.startsWith("#") ||
      rawRef.startsWith("data:") ||
      rawRef.startsWith("mailto:") ||
      rawRef.startsWith("tel:") ||
      rawRef.startsWith("javascript:") ||
      rawRef.startsWith("//") ||
      /^https?:/i.test(rawRef) ||
      rawRef.includes("${") ||
      rawRef.includes("{{")
    ) {
      continue;
    }
    const cleanRef = rawRef.split(/[?#]/)[0] ?? "";
    if (!cleanRef) continue;
    const rawCandidate = cleanRef.startsWith("/") ? path.resolve(root, `.${cleanRef}`) : path.resolve(htmlDir, cleanRef);
    const resolved = resolveUnderWorkspace(root, rawCandidate);
    if (!resolved) continue;
    if (!existsSync(resolved.abs)) {
      missing.push(`${htmlRelPath} -> ${cleanRef}`);
    }
  }
  return missing.slice(0, 6);
}

function resolveClaimedCandidate(
  cwd: string,
  rel: string,
  diff: WorkspaceDiffDetails,
): { abs: string; rel: string } | null {
  const direct = resolveUnderWorkspace(cwd, rel);
  if (direct && existsSync(direct.abs)) return direct;

  const suffix = `/${rel}`;
  const changedMatch = diff.changedFiles.find((f) => f === rel || f.endsWith(suffix));
  if (changedMatch) {
    const resolved = resolveUnderWorkspace(cwd, changedMatch);
    if (resolved && existsSync(resolved.abs)) return resolved;
  }

  for (const repoRel of diff.nestedRepoRoots) {
    const candidate = resolveUnderWorkspace(cwd, prefixRepoRel(repoRel, rel));
    if (candidate && existsSync(candidate.abs)) return candidate;
  }

  for (const snapPath of diff.afterFiles.keys()) {
    if (snapPath === rel || snapPath.endsWith(suffix)) {
      const resolved = resolveUnderWorkspace(cwd, snapPath);
      if (resolved && existsSync(resolved.abs)) return resolved;
    }
  }
  return null;
}

function evaluateClaimedFiles(
  cwd: string,
  claimedPaths: readonly string[],
  diff: WorkspaceDiffDetails,
): { missingClaimed: string[]; emptyClaimed: string[]; existingClaimed: string[] } {
  const missingClaimed: string[] = [];
  const emptyClaimed: string[] = [];
  const existingClaimed: string[] = [];

  for (const rel of claimedPaths) {
    const resolved = resolveClaimedCandidate(cwd, rel, diff);
    if (!resolved) {
      const suffix = `/${rel}`;
      if (diff.deletedFiles.some((f) => f === rel || f.endsWith(suffix))) {
        continue;
      }
      missingClaimed.push(rel);
      continue;
    }
    try {
      const st = statSync(resolved.abs);
      if (st.isFile() && st.size === 0) {
        emptyClaimed.push(rel);
      } else {
        existingClaimed.push(resolved.rel);
      }
    } catch {
      missingClaimed.push(rel);
    }
  }
  return { missingClaimed, emptyClaimed, existingClaimed };
}

function formatArtifactDetail(targetFiles: readonly string[], deletedFiles: readonly string[]): string {
  if (targetFiles.length > 0 && deletedFiles.length > 0) {
    return `${targetFiles.length} file(s): ${targetFiles.slice(0, 4).join(", ")} (${deletedFiles.length} deleted: ${deletedFiles.slice(0, 4).join(", ")})`;
  }
  if (deletedFiles.length > 0) {
    return `${deletedFiles.length} deleted file(s): ${deletedFiles.slice(0, 4).join(", ")}`;
  }
  if (targetFiles.length > 0) {
    return `${targetFiles.length} file(s): ${targetFiles.slice(0, 4).join(", ")}`;
  }
  return "No workspace artifacts changed";
}

function buildArtifactCheck(params: {
  requireDiff: boolean;
  mutatedFiles: readonly string[];
  targetFiles: readonly string[];
  deletedFiles: readonly string[];
  emptyClaimed: readonly string[];
  missingClaimed: readonly string[];
  diff: WorkspaceDiffDetails;
  requireIncrementalMutation?: boolean;
  incrementalMutationCount?: number;
}): { check: VerificationCheckItem; failed: boolean } {
  const totalMutations = params.mutatedFiles.length + params.deletedFiles.length;
  const reportedFiles = params.requireDiff ? params.mutatedFiles : params.targetFiles;
  if (params.emptyClaimed.length > 0) {
    return {
      failed: true,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "fail",
        detail: `empty: ${params.emptyClaimed.join(", ")}`,
      },
    };
  }
  if (params.requireDiff && totalMutations === 0) {
    if (params.diff.truncated && !params.diff.hasRootGit) {
      return {
        failed: false,
        check: {
          id: "artifact",
          label: "Workspace artifacts",
          category: "artifact",
          status: "skipped",
          detail: params.diff.truncateReason ?? "Workspace scan exceeded file/time budget",
        },
      };
    }
    return {
      failed: true,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "fail",
        detail: "No created or modified files found in workspace",
      },
    };
  }
  if (params.requireIncrementalMutation && (params.incrementalMutationCount ?? 0) === 0) {
    return {
      failed: true,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "fail",
        detail: "No new created or modified files after previous verification failure",
      },
    };
  }
  if (params.missingClaimed.length > 0) {
    const detail = `unverified path mention(s): ${params.missingClaimed.join(", ")}`;
    return {
      failed: false,
      check: {
        id: "artifact",
        label: "Workspace artifacts",
        category: "artifact",
        status: "warn",
        detail,
      },
    };
  }
  return {
    failed: false,
    check: {
      id: "artifact",
      label: "Workspace artifacts",
      category: "artifact",
      status: reportedFiles.length + params.deletedFiles.length > 0 ? "pass" : "skipped",
      detail: formatArtifactDetail(reportedFiles, params.deletedFiles),
    },
  };
}

async function runSyntaxCheckItem(cwd: string, targetFiles: readonly string[]): Promise<{ check: VerificationCheckItem; failed: boolean }> {
  const syntaxTargets = targetFiles.filter((rel) => /\.(?:html?|js|mjs|cjs|json|py)$/i.test(rel));
  const syntaxErrors: string[] = [];
  for (const rel of syntaxTargets) {
    const resolved = resolveUnderWorkspace(cwd, rel);
    if (!resolved || !existsSync(resolved.abs)) continue;
    const err = await checkFileSyntax(resolved.abs, resolved.rel);
    if (err) syntaxErrors.push(err);
  }
  if (syntaxErrors.length > 0) {
    return {
      failed: true,
      check: {
        id: "syntax",
        label: "Syntax & script validation",
        category: "syntax",
        status: "fail",
        detail: syntaxErrors.slice(0, 3).join("; "),
      },
    };
  }
  return {
    failed: false,
    check: {
      id: "syntax",
      label: "Syntax & script validation",
      category: "syntax",
      status: syntaxTargets.length > 0 ? "pass" : "skipped",
      detail: syntaxTargets.length > 0 ? `Validated ${syntaxTargets.length} file(s)` : "No script/config files",
    },
  };
}

function runHtmlAssetCheckItem(cwd: string, htmlTargets: readonly string[]): { check: VerificationCheckItem; failed: boolean } | null {
  if (htmlTargets.length === 0) return null;
  const missingAssets: string[] = [];
  for (const rel of htmlTargets) {
    const resolved = resolveUnderWorkspace(cwd, rel);
    if (!resolved || !existsSync(resolved.abs)) continue;
    missingAssets.push(...findMissingHtmlAssets(cwd, resolved.abs, resolved.rel));
  }
  if (missingAssets.length > 0) {
    return {
      failed: true,
      check: {
        id: "html_assets",
        label: "HTML local asset references",
        category: "runtime",
        status: "fail",
        detail: `Missing referenced file(s): ${missingAssets.slice(0, 4).join(", ")}`,
      },
    };
  }
  return {
    failed: false,
    check: {
      id: "html_assets",
      label: "HTML local asset references",
      category: "runtime",
      status: "pass",
      detail: `Checked ${htmlTargets.length} HTML file(s)`,
    },
  };
}

function runViewportCheckItem(params: {
  cwd: string;
  htmlTargets: readonly string[];
  tier: VerificationTier;
  corpus: string;
}): { check: VerificationCheckItem; failed: boolean } | null {
  if (params.tier !== "full_signoff" || params.htmlTargets.length === 0 || !RESPONSIVE_HINT_RE.test(params.corpus)) {
    return null;
  }
  const viewportFailures: string[] = [];
  for (const rel of params.htmlTargets) {
    const resolved = resolveUnderWorkspace(params.cwd, rel);
    if (!resolved || !existsSync(resolved.abs)) continue;
    const html = readFileSync(resolved.abs, "utf8");
    const hasViewportMeta = /<meta\b[^>]*name=["']viewport["'][^>]*>/i.test(html);
    const hasResponsiveCss = /@media\b|flex-wrap\s*:|auto-fit|auto-fill|clamp\(/i.test(html);
    if (!hasViewportMeta) {
      viewportFailures.push(`${rel}: missing <meta name="viewport">`);
    } else if (!hasResponsiveCss) {
      viewportFailures.push(`${rel}: missing responsive layout CSS (@media / flex-wrap / auto-fit)`);
    }
  }
  if (viewportFailures.length > 0) {
    return {
      failed: true,
      check: {
        id: "viewport",
        label: "Mobile & responsive viewport setup",
        category: "viewport",
        status: "fail",
        detail: viewportFailures.join("; "),
      },
    };
  }
  return {
    failed: false,
    check: {
      id: "viewport",
      label: "Mobile & responsive viewport setup",
      category: "viewport",
      status: "pass",
      detail: `Verified viewport meta & responsive rules in ${params.htmlTargets.length} HTML file(s)`,
    },
  };
}

/** Runs low-latency deterministic L1 checks (artifacts, syntax, HTML assets, responsive viewport). */
export async function runL1DeterministicChecks(input: {
  cwd?: string;
  beforeSnapshot?: WorkspaceSnapshot;
  beforeBaseline?: WorkspaceBaseline;
  hopStartBaseline?: WorkspaceBaseline;
  beforeExternalFingerprints?: Readonly<Record<string, ExternalFileFingerprint>>;
  hopStartExternalFingerprints?: Readonly<Record<string, ExternalFileFingerprint>>;
  startedAtMs?: number;
  hopStartedAtMs?: number;
  replyText: string;
  tier: VerificationTier;
  acceptanceCriteria: readonly string[];
  userRequirements: readonly string[];
  requireDiff?: boolean;
  executionKind?: ExecutionKind;
  scanOptions?: { maxFiles?: number; timeBudgetMs?: number };
}): Promise<{ checks: VerificationCheckItem[]; changedFiles: string[]; deletedFiles: string[]; passed: boolean }> {
  const {
    cwd,
    beforeSnapshot,
    beforeBaseline,
    hopStartBaseline,
    beforeExternalFingerprints,
    hopStartExternalFingerprints,
    startedAtMs,
    hopStartedAtMs,
    replyText,
    tier,
    acceptanceCriteria,
    userRequirements,
    requireDiff = true,
    executionKind = "workspace_build",
    scanOptions,
  } = input;
  if (!cwd || !existsSync(cwd)) {
    return {
      checks: [
        {
          id: "artifact",
          label: "Workspace artifacts",
          category: "artifact",
          status: "skipped",
          detail: "No workspace path provided",
        },
      ],
      changedFiles: [],
      deletedFiles: [],
      passed: true,
    };
  }

  const effectiveBaseline: WorkspaceBaseline | undefined =
    beforeBaseline ?? (beforeSnapshot ? { files: beforeSnapshot } : undefined);
  const diff = await diffWorkspaceBaselineDetailed(effectiveBaseline, cwd, scanOptions);
  const claimedPaths = extractClaimedFilePaths(replyText, cwd);
  const { missingClaimed, emptyClaimed, existingClaimed } = evaluateClaimedFiles(cwd, claimedPaths, diff);
  const externalClaimedPaths = extractExternalClaimedFilePaths(replyText, cwd);
  const verifiedExternalModified = evaluateExternalModifiedFiles(externalClaimedPaths, {
    minMtimeMs: startedAtMs,
    priorFingerprints: beforeExternalFingerprints,
  });

  let incrementalMutationCount: number | undefined;
  if (requireDiff && hopStartBaseline) {
    const hopDiff = await diffWorkspaceBaselineDetailed(hopStartBaseline, cwd, scanOptions);
    const hopExternalModified = evaluateExternalModifiedFiles(externalClaimedPaths, {
      minMtimeMs: hopStartedAtMs ?? startedAtMs,
      priorFingerprints: hopStartExternalFingerprints,
      strictMtime: true,
    });
    incrementalMutationCount =
      hopDiff.changedFiles.length + hopDiff.deletedFiles.length + hopExternalModified.length;
  }

  const mutatedFiles = [...new Set([...diff.changedFiles, ...verifiedExternalModified])].slice(0, 12);
  let targetFiles = requireDiff
    ? [...diff.changedFiles].slice(0, 12)
    : [...new Set([...diff.changedFiles, ...existingClaimed])].slice(0, 12);
  if (!requireDiff && executionKind === "workspace_build" && targetFiles.length === 0 && diff.deletedFiles.length === 0) {
    targetFiles = [...diff.afterFiles.keys()]
      .filter((f) => /\.(?:html?|js|mjs|cjs|json|py|css|ts)$/i.test(f))
      .slice(0, 8);
  }

  const checks: VerificationCheckItem[] = [];
  const artifact = buildArtifactCheck({
    requireDiff,
    mutatedFiles,
    targetFiles,
    deletedFiles: diff.deletedFiles,
    emptyClaimed,
    missingClaimed,
    diff,
    requireIncrementalMutation: Boolean(requireDiff && hopStartBaseline),
    incrementalMutationCount,
  });
  checks.push(artifact.check);

  const syntax = await runSyntaxCheckItem(cwd, targetFiles);
  checks.push(syntax.check);

  const htmlTargets = targetFiles.filter((rel) => /\.html?$/i.test(rel));
  const htmlAssets = runHtmlAssetCheckItem(cwd, htmlTargets);
  if (htmlAssets) checks.push(htmlAssets.check);

  const viewport = runViewportCheckItem({
    cwd,
    htmlTargets,
    tier,
    corpus: [...userRequirements, ...acceptanceCriteria, replyText].join("\n"),
  });
  if (viewport) checks.push(viewport.check);

  const passed = !artifact.failed && !syntax.failed && !htmlAssets?.failed && !viewport?.failed;
  return { checks, changedFiles: requireDiff ? mutatedFiles : targetFiles, deletedFiles: diff.deletedFiles, passed };
}

/** Parses strict JSON returned by independent L2 verifier model. */
export function parseIndependentAuditResponse(raw: string): {
  verdict: "pass" | "fail";
  summary: string;
  checks: VerificationCheckItem[];
  gaps: string[];
} | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) return null;
    parsed = json as Record<string, unknown>;
  } catch {
    return null;
  }

  const verdict = parsed.verdict === "pass" || parsed.verdict === "fail" ? parsed.verdict : null;
  if (!verdict) return null;

  const summary =
    typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 300)
      : verdict === "pass"
        ? "Independent audit passed."
        : "Independent audit found missing requirements.";

  const validCats = new Set(["artifact", "syntax", "runtime", "requirement", "role_flow", "viewport"]);
  const validStatuses = new Set(["pass", "fail", "warn", "skipped"]);
  const rawChecks = Array.isArray(parsed.checks) ? parsed.checks : [];
  const checks: VerificationCheckItem[] = [];
  for (let i = 0; i < rawChecks.length && checks.length < 10; i += 1) {
    const item = rawChecks[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const label = typeof obj.label === "string" ? obj.label.trim().slice(0, 120) : "";
    if (!label) continue;
    const category =
      typeof obj.category === "string" && validCats.has(obj.category)
        ? (obj.category as VerificationCheckItem["category"])
        : "requirement";
    const status =
      typeof obj.status === "string" && validStatuses.has(obj.status)
        ? (obj.status as VerificationCheckItem["status"])
        : verdict === "pass"
          ? "pass"
          : "fail";
    const id =
      typeof obj.id === "string" && obj.id.trim() ? `audit_${obj.id.trim().slice(0, 40)}` : `audit_${i + 1}`;
    const detail = typeof obj.detail === "string" && obj.detail.trim() ? obj.detail.trim().slice(0, 220) : undefined;
    checks.push({ id, label, category, status, ...(detail ? { detail } : {}) });
  }

  const rawGaps = Array.isArray(parsed.gaps) ? parsed.gaps : [];
  const gaps = rawGaps
    .filter((g): g is string => typeof g === "string" && g.trim().length > 0)
    .map((g) => g.trim().slice(0, 220))
    .slice(0, 8);

  if (verdict === "fail" && gaps.length === 0) {
    for (const c of checks) {
      if (c.status === "fail") gaps.push(c.detail ? `${c.label}: ${c.detail}` : c.label);
    }
    if (gaps.length === 0) gaps.push(summary);
  }

  return { verdict, summary, checks, gaps };
}

function classifyAuditError(err: unknown): VerificationDegradedReason {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return "auditor_timeout";
    if (/timeout|timed\s*out|abort/i.test(err.message)) return "auditor_timeout";
  }
  return "auditor_error";
}

/** Executes tiered verification: L1 deterministic checks always, plus L2 read-only audit on full_signoff. */
export async function runVerificationPipeline(input: {
  botId: string;
  mainThreadId: string;
  tier: VerificationTier;
  round: number;
  maxAutoFixRounds: number;
  cwd?: string;
  beforeSnapshot?: WorkspaceSnapshot;
  beforeBaseline?: WorkspaceBaseline;
  hopStartBaseline?: WorkspaceBaseline;
  beforeExternalFingerprints?: Readonly<Record<string, ExternalFileFingerprint>>;
  hopStartExternalFingerprints?: Readonly<Record<string, ExternalFileFingerprint>>;
  startedAtMs?: number;
  hopStartedAtMs?: number;
  replyText: string;
  userRequirements: readonly string[];
  acceptanceCriteria: readonly string[];
  requireDiff?: boolean;
  executionKind?: ExecutionKind;
  scanOptions?: { maxFiles?: number; timeBudgetMs?: number };
  verifierTimeoutMs?: number;
  auditMaxRetries?: number;
  runIndependentAudit?: (args: {
    botId: string;
    threadId: string;
    prompt: string;
    timeoutMs: number;
  }) => Promise<{ text: string; provider: string; model?: string } | null>;
  now?: number;
}): Promise<VerificationReport> {
  const evaluatedAt = input.now ?? Date.now();
  const l1 = await runL1DeterministicChecks({
    cwd: input.cwd,
    beforeSnapshot: input.beforeSnapshot,
    beforeBaseline: input.beforeBaseline,
    hopStartBaseline: input.hopStartBaseline,
    beforeExternalFingerprints: input.beforeExternalFingerprints,
    hopStartExternalFingerprints: input.hopStartExternalFingerprints,
    startedAtMs: input.startedAtMs,
    hopStartedAtMs: input.hopStartedAtMs,
    replyText: input.replyText,
    tier: input.tier,
    acceptanceCriteria: input.acceptanceCriteria,
    userRequirements: input.userRequirements,
    requireDiff: input.requireDiff,
    executionKind: input.executionKind,
    scanOptions: input.scanOptions,
  });

  if (!l1.passed) {
    const gaps = l1.checks
      .filter((c) => c.status === "fail")
      .map((c) => (c.detail ? `${c.label}: ${c.detail}` : c.label));
    return {
      tier: input.tier,
      verdict: "fail",
      round: input.round,
      maxAutoFixRounds: input.maxAutoFixRounds,
      auditorProvider: "deterministic",
      summary: gaps[0] ?? "Deterministic verification failed.",
      checks: l1.checks,
      gaps,
      evaluatedAt,
    };
  }

  if (input.tier !== "full_signoff") {
    return {
      tier: input.tier,
      verdict: "pass",
      round: input.round,
      maxAutoFixRounds: input.maxAutoFixRounds,
      auditorProvider: "deterministic",
      summary: "Deterministic checkpoint checks passed.",
      checks: l1.checks,
      gaps: [],
      evaluatedAt,
    };
  }

  let degradedReason: VerificationDegradedReason = "auditor_unavailable";
  if (input.runIndependentAudit) {
    const fileExcerpts =
      input.cwd && l1.changedFiles.length > 0 ? readGroundedFileExcerpts(input.cwd, l1.changedFiles) : [];
    const prompt = buildVerificationAuditPrompt({
      userRequirements: input.userRequirements,
      acceptanceCriteria: input.acceptanceCriteria,
      changedFiles: l1.changedFiles,
      deletedFiles: l1.deletedFiles,
      fileExcerpts,
      l1Checks: l1.checks,
      workerReplyText: input.replyText,
      executionKind: input.executionKind,
    });
    const maxRetries = Math.max(0, Math.min(1, Math.floor(input.auditMaxRetries ?? 1)));
    const totalTimeoutMs = Math.max(1_000, input.verifierTimeoutMs ?? 25_000);
    const deadline = Date.now() + totalTimeoutMs;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const remainingMs = Math.max(1_000, deadline - Date.now());
      try {
        const auditResult = await input.runIndependentAudit({
          botId: input.botId,
          threadId: input.mainThreadId,
          prompt,
          timeoutMs: remainingMs,
        });
        if (!auditResult?.text) {
          degradedReason = "auditor_unavailable";
        } else {
          const parsed = parseIndependentAuditResponse(auditResult.text);
          if (parsed) {
            const seenIds = new Set(l1.checks.map((c) => c.id));
            const mergedChecks = [...l1.checks];
            for (const item of parsed.checks) {
              const uniqueId = seenIds.has(item.id) ? `${item.id}_${mergedChecks.length}` : item.id;
              seenIds.add(uniqueId);
              mergedChecks.push({ ...item, id: uniqueId });
            }
            return {
              tier: input.tier,
              verdict: parsed.verdict,
              round: input.round,
              maxAutoFixRounds: input.maxAutoFixRounds,
              auditorProvider: auditResult.provider,
              ...(auditResult.model ? { auditorModel: auditResult.model } : {}),
              summary: parsed.summary,
              checks: mergedChecks,
              gaps: parsed.gaps,
              evaluatedAt,
            };
          }
          degradedReason = "auditor_malformed";
        }
      } catch (err) {
        degradedReason = classifyAuditError(err);
      }
      if (attempt < maxRetries && deadline - Date.now() < 1_000) {
        break;
      }
    }
  }

  return {
    tier: input.tier,
    verdict: "degraded",
    degradedReason,
    round: input.round,
    maxAutoFixRounds: input.maxAutoFixRounds,
    auditorProvider: "deterministic_fallback",
    summary: `Deterministic L1 checks passed; independent L2 audit degraded (${degradedReason}).`,
    checks: [
      ...l1.checks,
      {
        id: "independent_audit",
        label: "Independent requirement audit",
        category: "requirement",
        status: "warn",
        detail: `Audit degraded (${degradedReason}) — manual review required`,
      },
    ],
    gaps: [],
    evaluatedAt,
  };
}
