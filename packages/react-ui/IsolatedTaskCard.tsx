import { useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  PauseCircle,
  RotateCcw,
  ShieldCheck,
  Square,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import type { IsolatedTaskCardState, VerificationCheckItem } from "../shared/contracts";
import { abandonIsolatedTask, acceptIsolatedTask, reverifyIsolatedTask, stopIsolatedTask } from "./api";
import { FeatureEvalTrigger } from "./FeatureEvalTrigger";
import { activeLifecycleLocale, tLifecycle, useLifecycleLocale } from "./i18n";
import { setThreadLifecycleSnapshot, useThreadLifecycle } from "./state";

function statusLabel(task: IsolatedTaskCardState): string {
  switch (task.status) {
    case "running":
      return tLifecycle("isolated.running");
    case "verifying":
      return task.verificationTier === "full_signoff"
        ? tLifecycle("isolated.verifyingFull")
        : tLifecycle("isolated.verifyingCheckpoint");
    case "awaiting_acceptance":
      return task.verificationReport?.verdict === "degraded"
        ? tLifecycle("isolated.awaitingAcceptanceDegraded")
        : tLifecycle("isolated.awaitingAcceptance");
    case "awaiting_fix":
      return tLifecycle("isolated.awaitingFix");
    case "completed":
      return task.verificationReport?.verdict === "pass"
        ? tLifecycle("isolated.completedVerified")
        : tLifecycle("isolated.completed");
    case "stopped":
    case "abandoned":
      return tLifecycle("isolated.stopped");
  }
}

function tierLabel(tier: IsolatedTaskCardState["verificationTier"]): string | null {
  if (tier === "checkpoint") return tLifecycle("isolated.verifyTier.checkpoint");
  if (tier === "full_signoff") return tLifecycle("isolated.verifyTier.full_signoff");
  return null;
}

function localizedModelTierLabel(tier: string | undefined): string | null {
  if (tier === "fast") return tLifecycle("isolated.tier.fast");
  if (tier === "balanced") return tLifecycle("isolated.tier.balanced");
  if (tier === "flagship") return tLifecycle("isolated.tier.flagship");
  return null;
}

function cascadeBadgeLabel(task: IsolatedTaskCardState): string | null {
  if ((task.cascadeHops ?? 0) <= 0) return null;
  const fromTier = localizedModelTierLabel(task.cascadedFromTier);
  const toTier = localizedModelTierLabel(task.routeTier) ?? tLifecycle("isolated.tier.flagship");
  if (fromTier && toTier) {
    return tLifecycle("isolated.cascadedBadge", { fromTier, toTier });
  }
  return tLifecycle("isolated.cascadedShort");
}

function checkStatusIcon(status: VerificationCheckItem["status"]) {
  if (status === "pass") return <Check size={12} className="mt-0.5 shrink-0 text-emerald-500" />;
  if (status === "fail") return <XCircle size={12} className="mt-0.5 shrink-0 text-red-500" />;
  if (status === "warn") return <AlertTriangle size={12} className="mt-0.5 shrink-0 text-amber-500" />;
  return <span className="mt-1.5 inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-ink-secondary/50" />;
}

function localizedCheckLabel(c: VerificationCheckItem): string {
  switch (c.id) {
    case "artifact":
      return tLifecycle("isolated.check.artifact");
    case "syntax":
      return tLifecycle("isolated.check.syntax");
    case "html_assets":
      return tLifecycle("isolated.check.htmlAssets");
    case "viewport":
      return tLifecycle("isolated.check.viewport");
    case "independent_audit":
      return tLifecycle("isolated.check.audit");
    default:
      return c.label;
  }
}

function localizedReportSummary(report: NonNullable<IsolatedTaskCardState["verificationReport"]>): string {
  if (report.auditorProvider === "deterministic" && report.verdict === "pass" && report.tier === "checkpoint") {
    return tLifecycle("isolated.summary.checkpointPass");
  }
  if (
    report.auditorProvider === "deterministic_fallback" &&
    (report.verdict === "pass" || report.verdict === "degraded")
  ) {
    return tLifecycle("isolated.summary.fallbackPass");
  }
  return report.summary;
}

const SHELL_PREFIX_RE = /^(?:\/bin\/)?(?:bash|sh|zsh)\s+-(?:lc|c)\s+/i;
const ENV_ASSIGN_PREFIX_RE = /^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/;
const RAW_COMMAND_RE =
  /^(?:node|pnpm|npm|vitest|npx|chromium|chromium-browser|google-chrome|playwright|python3?|git|rg|cat|cd|ls|curl|command|which|sleep)\b/i;

function unwrapShellCommand(trimmed: string): string | null {
  if (SHELL_PREFIX_RE.test(trimmed)) {
    const rest = trimmed.replace(SHELL_PREFIX_RE, "").trim();
    if ((rest.startsWith('"') && rest.endsWith('"')) || (rest.startsWith("'") && rest.endsWith("'"))) {
      const inner = rest.slice(1, -1);
      return rest.startsWith('"') ? inner.replace(/\\"/g, '"') : inner;
    }
    return rest;
  }
  const withoutEnv = trimmed.replace(ENV_ASSIGN_PREFIX_RE, "").trim();
  if (withoutEnv !== trimmed && RAW_COMMAND_RE.test(withoutEnv)) {
    return trimmed;
  }
  return RAW_COMMAND_RE.test(trimmed) ? trimmed : null;
}

function stepSeparator(): string {
  return activeLifecycleLocale() === "en" ? ": " : "：";
}

/** Converts verbose multi-provider (Codex, Antigravity, Grok, Claude) step strings into short localized summaries. */
export function formatIsolatedStep(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;

  // Antigravity ACP file preview format: "File <path>"
  const fileMatch = /^File\s+(.+)$/i.exec(trimmed);
  if (fileMatch) {
    const filePath = fileMatch[1]!.trim();
    if (/(?:^|\/)(?:\.\.\/)*providers\/antigravity\/|\/antigravity-acp\/brain\//i.test(filePath)) {
      return tLifecycle("isolated.step.notes");
    }
    const base = filePath.split(/[\\/]/).filter(Boolean).pop();
    return base ? `${tLifecycle("isolated.step.edit")}${stepSeparator()}${base}` : tLifecycle("isolated.step.edit");
  }

  if (/^(?:write|edit|edit_file|write_file|apply_patch|patch_file)$/i.test(trimmed)) {
    return tLifecycle("isolated.step.edit");
  }
  if (/^(?:read|read_file|view_file|view_file_outline|view_code_item)$/i.test(trimmed)) {
    return tLifecycle("isolated.step.read");
  }
  if (/^agent_browser_/i.test(trimmed)) {
    return tLifecycle("isolated.step.browserCheck");
  }
  if (/^(?:rg|grep|grep_search|find_by_name|find_files|glob|list_dir|search_tool)$/i.test(trimmed)) {
    return tLifecycle("isolated.step.search");
  }
  if (/^todo_write$/i.test(trimmed)) {
    return tLifecycle("isolated.step.todo");
  }
  if (/^kill_command_or_subagent$/i.test(trimmed)) {
    return tLifecycle("isolated.step.cleanup");
  }
  if (/^use_tool$/i.test(trimmed)) {
    return tLifecycle("isolated.step.tool");
  }
  if (/^trigger_info$/i.test(trimmed)) {
    return tLifecycle("isolated.step.trigger");
  }

  const cmd = unwrapShellCommand(trimmed);
  if (!cmd) return trimmed;

  if (/agent[-_]browser|chromium|google-chrome|playwright|http\.server|--dump-dom|--remote-debugging-port/i.test(cmd)) {
    return tLifecycle("isolated.step.browserCheck");
  }
  if (
    /\bnode\s+(?:--check\b|--input-type=module\s+-e\b|-e\b|(?:-\s*)?<<\s*['"]?[A-Z_]+)|new\s+Function|oxlint|eslint|\bpython3?\s+.*(?:html\.parser|ast\.parse|HTMLParser|script|syntax)/i.test(
      cmd,
    ) ||
    /\bpython3?\s+-\s*<<\s*['"]?PY\b/i.test(cmd)
  ) {
    return tLifecycle("isolated.step.syntaxCheck");
  }
  if (/\b(?:vitest|jest|pytest)\b|\bpnpm\s+test\b|\bnpm\s+test\b/i.test(cmd)) {
    return tLifecycle("isolated.step.runTests");
  }
  if (/\b(?:vite\s+build|pnpm\s+build|npm\s+run\s+build|tsc)\b/i.test(cmd)) {
    return tLifecycle("isolated.step.build");
  }
  if (/\bgit\s+(?:status|diff|log|rev-parse)\b/i.test(cmd)) {
    return tLifecycle("isolated.step.gitCheck");
  }
  if (/\b(?:cat\s*>|tee\b|sed\s+-i|writeFileSync)\b/i.test(cmd)) {
    return tLifecycle("isolated.step.edit");
  }
  if (/\b(?:rg|grep|find)\b/i.test(cmd) || /^(?:cd\s+[^\n;]+[;\n]+\s*)?(?:ls|pwd)\b/i.test(cmd)) {
    return tLifecycle("isolated.step.search");
  }
  const normalized = cmd.replace(/\s+/g, " ").trim();
  const clipped = normalized.length > 40 ? `${normalized.slice(0, 40)}…` : normalized;
  return `${tLifecycle("isolated.step.shell")}${stepSeparator()}${clipped}`;
}

export function IsolatedTaskCard({ botId, threadId }: { botId: string; threadId: string }) {
  useLifecycleLocale();
  const snapshot = useThreadLifecycle(threadId);
  const task = snapshot?.isolatedTask;
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);

  if (!task || task.status === "abandoned") return null;
  if (task.status === "completed" && dismissedAt === task.updatedAt) return null;

  const isRunning = task.status === "running";
  const isVerifying = task.status === "verifying";
  const isAwaitingAcceptance = task.status === "awaiting_acceptance";
  const isRetained = task.status === "awaiting_fix" || task.status === "stopped";
  const report = task.verificationReport;
  const isDegradedAudit = isAwaitingAcceptance && report?.verdict === "degraded";
  const autoExpandForReport = isAwaitingAcceptance || (task.status === "awaiting_fix" && report?.verdict === "fail");
  const expanded = userExpanded ?? autoExpandForReport;

  const routeBadge =
    task.routeModel || task.routeEffort ? [task.routeModel, task.routeEffort].filter(Boolean).join(" · ") : null;
  const verifyTierBadge = tierLabel(report?.tier ?? task.verificationTier);
  const cascadeBadge = cascadeBadgeLabel(task);
  const nonSkippedChecks = report?.checks.filter((c) => c.status !== "skipped") ?? [];
  const passedChecksCount = nonSkippedChecks.filter((c) => c.status === "pass").length;

  const handleStop = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await stopIsolatedTask(botId, threadId);
      if (res?.snapshot) setThreadLifecycleSnapshot(res.snapshot);
    } finally {
      setBusy(false);
    }
  };

  const handleAbandon = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await abandonIsolatedTask(botId, threadId);
      if (res?.snapshot) setThreadLifecycleSnapshot(res.snapshot);
    } finally {
      setBusy(false);
    }
  };

  const handleAccept = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await acceptIsolatedTask(botId, threadId);
      if (res?.snapshot) setThreadLifecycleSnapshot(res.snapshot);
    } finally {
      setBusy(false);
    }
  };

  const handleReverify = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await reverifyIsolatedTask(botId, threadId);
      if (res?.snapshot) setThreadLifecycleSnapshot(res.snapshot);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="isolated-task-card"
      data-status={task.status}
      data-verdict={report?.verdict}
      className="mb-1.5 rounded-xl border border-hairline/50 bg-panel px-3 py-2 text-[12px] text-ink-secondary"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setUserExpanded((prev) => !(prev ?? autoExpandForReport))}
          data-testid="isolated-task-toggle"
          aria-expanded={expanded}
          title={expanded ? tLifecycle("isolated.collapse") : tLifecycle("isolated.expand")}
          className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-left font-medium text-ink hover:text-accent"
        >
          {expanded ? <ChevronDown size={14} className="shrink-0" /> : <ChevronRight size={14} className="shrink-0" />}
          {isRunning || isVerifying ? (
            <Loader2 size={13} className="shrink-0 animate-spin text-accent" />
          ) : isAwaitingAcceptance ? (
            isDegradedAudit ? (
              <AlertTriangle size={13} className="shrink-0 text-amber-500" />
            ) : (
              <ShieldCheck size={13} className="shrink-0 text-emerald-500" />
            )
          ) : task.status === "completed" ? (
            <CheckCircle2 size={13} className="shrink-0 text-accent" />
          ) : (
            <PauseCircle size={13} className="shrink-0 text-amber-500" />
          )}
          <span className="truncate">{statusLabel(task)}</span>
          {(isAwaitingAcceptance || (task.status === "completed" && report?.verdict === "pass")) &&
            nonSkippedChecks.length > 0 && (
              <span data-testid="isolated-checks-count" className="shrink-0 font-normal text-ink-secondary">
                · {tLifecycle("isolated.checksPassed", { passed: passedChecksCount, total: nonSkippedChecks.length })}
              </span>
            )}
          {task.status === "completed" && !report && !expanded && task.recentSteps.length > 0 && (
            <span data-testid="isolated-step-count" className="shrink-0 font-normal text-ink-secondary">
              · {tLifecycle("isolated.stepsCount", { count: task.recentSteps.length })}
            </span>
          )}
          {isRunning && !expanded && task.recentSteps.length > 0 && (
            <span data-testid="isolated-latest-step" className="truncate font-normal text-ink-secondary">
              · {formatIsolatedStep(task.recentSteps[task.recentSteps.length - 1]!)}
            </span>
          )}
        </button>

        <div className="flex flex-wrap items-center gap-1.5">
          {verifyTierBadge && (
            <span
              data-testid="isolated-verify-tier-pill"
              className="rounded border border-hairline/40 bg-well px-1.5 py-0.5 text-[10px] font-normal text-ink-secondary"
            >
              {verifyTierBadge}
            </span>
          )}
          {cascadeBadge && (
            <span
              data-testid="isolated-cascade-badge"
              className="rounded border border-accent/35 bg-accent/10 px-1.5 py-0.5 text-[10px] font-normal text-accent"
            >
              {cascadeBadge}
            </span>
          )}
          {routeBadge && (
            <span
              data-testid="isolated-route-badge"
              className="inline-block max-sm:hidden rounded border border-hairline/40 bg-well px-1.5 py-0.5 text-[10px] font-normal text-ink-secondary"
            >
              {tLifecycle("route.autoPrefix")} · {routeBadge}
            </span>
          )}
          {(isRunning || isVerifying) && (
            <button
              type="button"
              disabled={busy}
              onClick={handleStop}
              data-testid="isolated-stop-btn"
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-hairline/50 bg-well px-2 py-0.5 text-[11px] hover:text-ink disabled:opacity-50"
            >
              <Square size={10} />
              <span>{tLifecycle("isolated.stop")}</span>
            </button>
          )}
          {isAwaitingAcceptance && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={handleAccept}
                data-testid="isolated-accept-btn"
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-accent/40 bg-accent/15 px-2.5 py-0.5 text-[11px] font-medium text-accent hover:bg-accent/25 disabled:opacity-50"
              >
                <ShieldCheck size={11} />
                <span>{tLifecycle("isolated.accept")}</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleReverify}
                data-testid="isolated-reverify-btn"
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-hairline/50 bg-well px-2 py-0.5 text-[11px] hover:text-ink disabled:opacity-50"
              >
                <RotateCcw size={10} />
                <span>{tLifecycle("isolated.reverify")}</span>
              </button>
            </>
          )}
          {task.status === "awaiting_fix" && (
            <button
              type="button"
              disabled={busy}
              onClick={handleReverify}
              data-testid="isolated-reverify-btn"
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-hairline/50 bg-well px-2 py-0.5 text-[11px] hover:text-ink disabled:opacity-50"
            >
              <RotateCcw size={10} />
              <span>{tLifecycle("isolated.reverify")}</span>
            </button>
          )}
          {(isRetained || isAwaitingAcceptance) && (
            <button
              type="button"
              disabled={busy}
              onClick={handleAbandon}
              data-testid="isolated-abandon-btn"
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-hairline/50 bg-well px-2 py-0.5 text-[11px] hover:text-red-500 disabled:opacity-50"
            >
              <Trash2 size={10} />
              <span>{tLifecycle("isolated.abandon")}</span>
            </button>
          )}
          <FeatureEvalTrigger
            featureKey="session-lifecycle"
            targetKind="isolated_task"
            botId={botId}
            threadId={threadId}
          />
          {task.status === "completed" && (
            <button
              type="button"
              onClick={() => setDismissedAt(task.updatedAt)}
              aria-label={tLifecycle("isolated.dismiss")}
              className="rounded p-0.5 text-ink-secondary hover:text-ink"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {isAwaitingAcceptance && (
        <p
          data-testid="isolated-acceptance-hint"
          className={`mt-1 break-words text-[11px] ${isDegradedAudit ? "text-amber-500" : "text-emerald-500"}`}
        >
          {isDegradedAudit ? tLifecycle("isolated.degradedAcceptanceHint") : tLifecycle("isolated.acceptanceHint")}
        </p>
      )}

      {isRetained && (
        <p data-testid="isolated-reply-hint" className="mt-1 break-words text-[11px] text-amber-500">
          {task.blockerSummary ? `${task.blockerSummary} · ` : ""}
          {report?.verdict === "fail" ? tLifecycle("isolated.verifyFailedHint") : tLifecycle("isolated.replyHint")}
        </p>
      )}

      {expanded && (
        <div
          data-testid="isolated-task-details"
          className="mt-2 max-h-56 space-y-2 overflow-y-auto border-t border-hairline/40 pt-2 text-[11px]"
        >
          {report && (
            <div data-testid="isolated-verify-checks" className="space-y-1">
              <p className="break-words font-medium text-ink">{localizedReportSummary(report)}</p>
              {report.checks.length > 0 && (
                <ul className="space-y-0.5">
                  {report.checks.map((c) => (
                    <li key={c.id} className="flex min-w-0 items-start gap-1.5 text-ink-secondary">
                      {checkStatusIcon(c.status)}
                      <span className="min-w-0 break-words">
                        <span className="font-medium text-ink">{localizedCheckLabel(c)}</span>
                        {c.detail ? ` — ${c.detail}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {report.gaps.length > 0 && (
                <ul className="space-y-0.5 border-l-2 border-red-500/50 pl-2 text-red-400">
                  {report.gaps.map((gap, i) => (
                    <li key={`${i}-${gap.slice(0, 12)}`} className="break-words">
                      {gap}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {task.checklist && (
            <pre className="whitespace-pre-wrap break-words font-sans text-ink-secondary">{task.checklist}</pre>
          )}
          {task.recentSteps.length > 0 && (
            <ul className="space-y-0.5 text-ink-secondary">
              {task.recentSteps.map((step, idx) => (
                <li key={`${idx}-${step.slice(0, 16)}`} title={step} className="truncate">
                  · {formatIsolatedStep(step)}
                </li>
              ))}
            </ul>
          )}
          {!report && !task.checklist && task.recentSteps.length === 0 && (
            <pre className="whitespace-pre-wrap break-words font-sans text-ink-secondary">{task.brief}</pre>
          )}
        </div>
      )}
    </div>
  );
}
