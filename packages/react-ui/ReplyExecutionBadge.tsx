import { useEffect, useId, useRef, useState } from "react";
import {
  formatExecutionTraceLabel,
  shouldShowExecutionTraceTag,
  type ExecutionTraceSummary,
  type RouteSelectionSource,
} from "../shared/execution-trace";
import { sanitizeChannelLabel } from "../shared/route-scoring";
import { tLifecycle, useLifecycleLocale } from "./i18n";

export interface ReplyExecutionBadgeProps {
  execution?: ExecutionTraceSummary | null;
  managedRoutingEnabled?: boolean;
  autoRouted?: boolean;
  failoverOccurred?: boolean;
  hasDuplicateModelChannels?: boolean;
  className?: string;
}

function formatLatencyMs(ms: number | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  return `${Number((ms / 1_000).toFixed(2))} s`;
}

function formatTokenSummary(execution: ExecutionTraceSummary): string | null {
  const parts: string[] = [];
  if (typeof execution.inputTokens === "number" && Number.isFinite(execution.inputTokens) && execution.inputTokens >= 0) {
    parts.push(tLifecycle("execution.tokensInput", { count: Math.round(execution.inputTokens).toLocaleString("en-US") }));
  }
  if (typeof execution.outputTokens === "number" && Number.isFinite(execution.outputTokens) && execution.outputTokens >= 0) {
    parts.push(tLifecycle("execution.tokensOutput", { count: Math.round(execution.outputTokens).toLocaleString("en-US") }));
  }
  if (
    typeof execution.cachedInputTokens === "number" &&
    Number.isFinite(execution.cachedInputTokens) &&
    execution.cachedInputTokens >= 0
  ) {
    parts.push(
      tLifecycle("execution.tokensCached", { count: Math.round(execution.cachedInputTokens).toLocaleString("en-US") }),
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function resolveSourceLabel(source: RouteSelectionSource | undefined): string | null {
  switch (source) {
    case "harness":
      return tLifecycle("execution.source.harness");
    case "failover":
      return tLifecycle("execution.source.failover");
    case "user":
      return tLifecycle("execution.source.user");
    default:
      return null;
  }
}

/**
 * Subtle execution footer shown only when managed routing or auto/failover routing applied.
 * Collapsed shows `model` (plus sanitized `channelLabel` when duplicated); click opens latency, tokens & reason.
 */
export function ReplyExecutionBadge({
  execution,
  managedRoutingEnabled = false,
  autoRouted,
  failoverOccurred,
  hasDuplicateModelChannels,
  className = "",
}: Readonly<ReplyExecutionBadgeProps>) {
  useLifecycleLocale();
  const detailsId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const visible = Boolean(
    execution &&
      shouldShowExecutionTraceTag({
        managedRoutingEnabled,
        selectionSource: execution.selectionSource,
        autoRouted,
        failoverOccurred,
      }),
  );

  useEffect(() => {
    if (!visible) setOpen(false);
  }, [visible]);

  useEffect(() => {
    if (!open || !visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current && !rootRef.current.contains(target)) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open, visible]);

  if (!visible || !execution) return null;

  const label = formatExecutionTraceLabel(execution, {
    hasDuplicateModelChannels: hasDuplicateModelChannels ?? Boolean(execution.channelLabel),
  });
  const durationLabel = formatLatencyMs(execution.durationMs);
  const ttftLabel = formatLatencyMs(execution.ttftMs);
  const tokenSummary = formatTokenSummary(execution);
  const sourceLabel = resolveSourceLabel(execution.selectionSource);
  const safeReason = sanitizeChannelLabel(execution.reason, 160);
  const hasDetails = Boolean(sourceLabel || durationLabel || ttftLabel || tokenSummary || safeReason);

  return (
    <div ref={rootRef} data-testid="reply-execution-badge" className={`relative mt-1 inline-flex flex-col items-start ${className}`}>
      <button
        type="button"
        data-testid="reply-execution-toggle"
        aria-expanded={open}
        aria-controls={open ? detailsId : undefined}
        aria-label={tLifecycle("execution.detailsTitle")}
        title={tLifecycle("execution.detailsTitle")}
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex items-center gap-1 rounded text-left text-[11px] leading-4 text-ink-tertiary transition-colors hover:text-ink-secondary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
      >
        <span>{label}</span>
      </button>
      {open && (
        <section
          id={detailsId}
          aria-label={tLifecycle("execution.detailsTitle")}
          data-testid="reply-execution-details"
          className="mt-1.5 min-w-[220px] max-w-[340px] rounded-xl border border-hairline/60 bg-panel/95 px-3 py-2 text-[11px] text-ink-secondary shadow-lg"
        >
          <div className={`${hasDetails ? "mb-1.5 " : ""}flex items-center justify-between gap-2 text-[11px] font-medium text-ink`}>
            <span>{tLifecycle("execution.detailsTitle")}</span>
            <span className="truncate font-mono text-[10px] text-ink-tertiary">{label}</span>
          </div>
          {hasDetails && (
            <dl className="space-y-1">
              {sourceLabel && (
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="shrink-0 text-ink-tertiary">{tLifecycle("execution.source")}</dt>
                  <dd data-testid="reply-execution-source" className="text-right text-ink">
                    {sourceLabel}
                  </dd>
                </div>
              )}
              {durationLabel && (
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="shrink-0 text-ink-tertiary">{tLifecycle("execution.duration")}</dt>
                  <dd data-testid="reply-execution-duration" className="font-mono text-right text-ink">
                    {durationLabel}
                  </dd>
                </div>
              )}
              {ttftLabel && (
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="shrink-0 text-ink-tertiary">{tLifecycle("execution.ttft")}</dt>
                  <dd data-testid="reply-execution-ttft" className="font-mono text-right text-ink">
                    {ttftLabel}
                  </dd>
                </div>
              )}
              {tokenSummary && (
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="shrink-0 text-ink-tertiary">{tLifecycle("execution.tokens")}</dt>
                  <dd data-testid="reply-execution-tokens" className="font-mono text-right text-ink">
                    {tokenSummary}
                  </dd>
                </div>
              )}
              {safeReason && (
                <div className="flex flex-col gap-0.5 pt-1 border-t border-hairline/40">
                  <dt className="text-ink-tertiary">{tLifecycle("execution.reason")}</dt>
                  <dd data-testid="reply-execution-reason" className="break-words text-ink">
                    {safeReason}
                  </dd>
                </div>
              )}
            </dl>
          )}
        </section>
      )}
    </div>
  );
}
