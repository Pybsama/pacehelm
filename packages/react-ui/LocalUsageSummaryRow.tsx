import { ExternalLink } from "lucide-react";
import { isSafeExternalUsageUrl, type InstanceLocalUsageSnapshot } from "../shared/local-usage";
import { tLifecycle, useLifecycleLocale } from "./i18n";

export interface LocalUsageSummaryRowProps {
  snapshot?: InstanceLocalUsageSnapshot | null;
  externalUsageUrl?: string;
  now?: number;
  className?: string;
}

/** Formats a positive cooldown duration in compact units (`45s`, `12m`, `1h 15m`). */
export function formatCooldownDuration(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return "0m";
  const totalSeconds = Math.ceil(remainingMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.ceil(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `${totalMinutes}m`;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function resolveCooldownRemainingMs(snapshot: InstanceLocalUsageSnapshot, now?: number): number | null {
  const { cooldown } = snapshot;
  if (!cooldown.active) return null;
  if (typeof now === "number" && Number.isFinite(now) && cooldown.retryAfterAt !== null) {
    return Math.max(0, cooldown.retryAfterAt - now);
  }
  if (cooldown.remainingMs !== null) {
    return Math.max(0, cooldown.remainingMs);
  }
  if (cooldown.retryAfterAt !== null) {
    return Math.max(0, cooldown.retryAfterAt - snapshot.collectedAt);
  }
  return null;
}

function resolveCooldownLabel(snapshot: InstanceLocalUsageSnapshot | null | undefined, now?: number): string | null {
  if (!snapshot?.cooldown.active) return null;
  const remainingMs = resolveCooldownRemainingMs(snapshot, now);
  if (remainingMs !== null) {
    if (remainingMs <= 0) return null;
    return tLifecycle("localUsage.cooldownActive", { time: formatCooldownDuration(remainingMs) });
  }
  return tLifecycle("localUsage.cooldownActiveUnknown");
}

/**
 * Compact 272px-safe local call summary, rate-limit cooldown countdown, and optional
 * HTTPS external usage link for engines without official percentage APIs.
 */
export function LocalUsageSummaryRow({
  snapshot,
  externalUsageUrl,
  now,
  className = "",
}: Readonly<LocalUsageSummaryRowProps>) {
  useLifecycleLocale();
  const safeUrl = isSafeExternalUsageUrl(externalUsageUrl) ? externalUsageUrl.trim() : null;
  if (!snapshot && !safeUrl) return null;

  const hasCalls = Boolean(
    snapshot && (snapshot.windows.fiveHour.turnCount > 0 || snapshot.windows.twentyFourHour.turnCount > 0),
  );
  const cooldownLabel = resolveCooldownLabel(snapshot, now);

  return (
    <div
      data-testid="local-usage-summary-row"
      className={`flex w-full min-w-0 flex-col gap-1.5 text-[12px] leading-4 text-ink-secondary ${className}`}
    >
      {snapshot && (
        <div className="flex flex-col gap-1">
          <span className="truncate text-[11px] font-medium text-ink-tertiary">{tLifecycle("localUsage.title")}</span>
          {hasCalls ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
              <div data-testid="local-usage-5h" className="flex items-center gap-1">
                <span className="text-ink-tertiary">{tLifecycle("localUsage.window5h")}</span>
                <span className="font-medium text-ink">
                  {tLifecycle("localUsage.turnsCount", { count: snapshot.windows.fiveHour.turnCount })}
                </span>
              </div>
              <div data-testid="local-usage-24h" className="flex items-center gap-1">
                <span className="text-ink-tertiary">{tLifecycle("localUsage.window24h")}</span>
                <span className="font-medium text-ink">
                  {tLifecycle("localUsage.turnsCount", { count: snapshot.windows.twentyFourHour.turnCount })}
                </span>
              </div>
            </div>
          ) : (
            <span data-testid="local-usage-empty" className="text-[11px] text-ink-tertiary">
              {tLifecycle("localUsage.noCalls")}
            </span>
          )}

          {cooldownLabel && (
            <div className="flex flex-col gap-0.5">
              <span
                data-testid="local-usage-cooldown"
                className="inline-flex w-fit max-w-full items-center truncate rounded-md bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-warning"
              >
                {cooldownLabel}
              </span>
              {snapshot.cooldown.confidence === "estimated" && (
                <span data-testid="local-usage-cooldown-estimated" className="text-[11px] text-ink-tertiary">
                  {tLifecycle("localUsage.cooldownEstimated")}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {safeUrl && (
        <a
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="local-usage-external-link"
          className="inline-flex w-fit max-w-full items-center gap-1 truncate text-[12px] font-medium text-ink underline underline-offset-2 hover:text-ink-secondary"
        >
          <span className="truncate">{tLifecycle("localUsage.externalLink")}</span>
          <ExternalLink size={12} className="shrink-0" aria-hidden="true" />
        </a>
      )}
    </div>
  );
}
