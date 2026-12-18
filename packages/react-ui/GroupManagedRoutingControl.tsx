import { Sparkles } from "lucide-react";
import { normalizeRoutingStrategy } from "../shared/managed-routing";
import type { RoutingStrategy } from "../shared/policy-schema";
import { tLifecycle, useLifecycleLocale, type LifecycleLocaleKey } from "./i18n";

export interface GroupManagedRoutingValue {
  enabled: boolean;
  strategy?: RoutingStrategy;
}

export interface GroupManagedRoutingControlProps {
  value?: GroupManagedRoutingValue | null;
  onChange: (next: GroupManagedRoutingValue) => void;
  disabled?: boolean;
  className?: string;
}

const STRATEGY_OPTIONS: ReadonlyArray<{
  id: RoutingStrategy;
  labelKey: LifecycleLocaleKey;
  hintKey: LifecycleLocaleKey;
}> = [
  {
    id: "balanced",
    labelKey: "routing.strategy.balanced",
    hintKey: "routing.strategy.balancedHint",
  },
  {
    id: "quality",
    labelKey: "routing.strategy.quality",
    hintKey: "routing.strategy.qualityHint",
  },
  {
    id: "speed",
    labelKey: "routing.strategy.speed",
    hintKey: "routing.strategy.speedHint",
  },
];

/**
 * Controlled group/department managed routing switch plus a 3-choice strategy selector
 * (`balanced` / `quality` / `speed`) rendered only when group orchestration is enabled.
 */
export function GroupManagedRoutingControl({
  value,
  onChange,
  disabled = false,
  className = "",
}: Readonly<GroupManagedRoutingControlProps>) {
  useLifecycleLocale();
  const enabled = Boolean(value?.enabled);
  const strategy = normalizeRoutingStrategy(value?.strategy, "balanced");
  const title = tLifecycle("groupRouting.title");

  return (
    <section
      data-testid="group-managed-routing-control"
      className={`flex flex-col gap-2.5 rounded-xl border border-hairline/60 bg-panel/60 p-3 ${className}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[13px] font-medium leading-[18px] text-ink">
            <Sparkles size={15} className={enabled ? "text-accent" : "text-ink-secondary"} aria-hidden="true" />
            <span>{title}</span>
          </div>
          <p className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{tLifecycle("groupRouting.description")}</p>
          <p className="mt-0.5 text-[11px] leading-4 text-ink-tertiary">{tLifecycle("groupRouting.liveEffectHint")}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={title}
          data-testid="group-managed-routing-toggle"
          disabled={disabled}
          onClick={() => onChange({ enabled: !enabled, strategy })}
          className="mt-0.5 shrink-0 rounded-full p-0.5 outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span
            aria-hidden="true"
            className={`relative block h-4 w-7 rounded-full transition-colors ${enabled ? "bg-accent" : "bg-control"}`}
          >
            <span
              className={`absolute top-0.5 size-3 rounded-full bg-white transition-[left] ${enabled ? "left-3.5" : "left-0.5"}`}
            />
          </span>
        </button>
      </div>

      {enabled && (
        <div className="flex flex-col gap-1.5 border-t border-hairline/40 pt-2">
          <span className="text-[11px] font-medium text-ink-secondary">{tLifecycle("routing.strategy.label")}</span>
          <div
            role="radiogroup"
            aria-label={tLifecycle("routing.strategy.label")}
            data-testid="group-routing-strategy-picker"
            className="grid grid-cols-1 gap-1.5"
          >
            {STRATEGY_OPTIONS.map((option) => {
              const selected = strategy === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-testid={`group-routing-strategy-${option.id}`}
                  disabled={disabled}
                  onClick={() => onChange({ enabled: true, strategy: option.id })}
                  className={`flex flex-col rounded-lg border px-2.5 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                    selected
                      ? "border-accent bg-accent/10 text-ink"
                      : "border-hairline/50 bg-transparent text-ink-secondary hover:bg-ink/[0.04]"
                  }`}
                >
                  <span className="text-[12px] font-medium leading-4 text-ink">{tLifecycle(option.labelKey)}</span>
                  <span className="mt-0.5 text-[11px] leading-4 text-ink-tertiary">{tLifecycle(option.hintKey)}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
