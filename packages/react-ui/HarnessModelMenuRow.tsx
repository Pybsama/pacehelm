import { Sparkles } from "lucide-react";
import type { ManagedRoutingStateView } from "../shared/managed-routing";
import type { RoutingStrategy } from "../shared/policy-schema";
import { tLifecycle, useLifecycleLocale } from "./i18n";
import {
  resetBotLifecycleToGroup,
  toggleBotLifecycleEnabled,
  updateBotLifecycleStrategy,
  useBotLifecycleEnabled,
} from "./state";

const STRATEGY_CHOICES: ReadonlyArray<{
  value: RoutingStrategy;
  labelKey: "routing.strategy.balancedShort" | "routing.strategy.quality" | "routing.strategy.speed";
  hintKey: "routing.strategy.balancedHint" | "routing.strategy.qualityHint" | "routing.strategy.speedHint";
}> = [
  { value: "balanced", labelKey: "routing.strategy.balancedShort", hintKey: "routing.strategy.balancedHint" },
  { value: "quality", labelKey: "routing.strategy.quality", hintKey: "routing.strategy.qualityHint" },
  { value: "speed", labelKey: "routing.strategy.speed", hintKey: "routing.strategy.speedHint" },
];

/**
 * Resolves the model trigger Auto prefix so host model pills show "Auto · <model>"
 * immediately when Auto mode is enabled (or when a turn was auto-routed / failed over).
 */
export function resolveModelTriggerAutoPrefix(input: {
  managedEnabled?: boolean;
  selectionSource?: string;
  setsBotModel?: boolean;
}): string | undefined {
  if (input.setsBotModel) return undefined;
  if (input.selectionSource === "user") return undefined;
  if (input.managedEnabled || input.selectionSource === "harness" || input.selectionSource === "failover") {
    return "Auto";
  }
  return undefined;
}

function resolveStrategyShortLabel(strategy: RoutingStrategy): string {
  switch (strategy) {
    case "quality":
      return tLifecycle("routing.strategy.quality");
    case "speed":
      return tLifecycle("routing.strategy.speed");
    default:
      return tLifecycle("routing.strategy.balancedShort");
  }
}

function resolveInheritanceNotice(managedRouting: ManagedRoutingStateView | null): {
  mode: "following" | "overridden" | null;
  text: string | null;
} {
  if (!managedRouting) return { mode: null, text: null };
  if (managedRouting.overridden) {
    return { mode: "overridden", text: tLifecycle("modelMenu.overridden") };
  }
  if (managedRouting.source === "group" || managedRouting.source === "department") {
    return {
      mode: "following",
      text: tLifecycle("modelMenu.followingGroup", {
        strategy: resolveStrategyShortLabel(managedRouting.strategy),
      }),
    };
  }
  if (!managedRouting.managed && managedRouting.groupManaged === false) {
    return {
      mode: "following",
      text: tLifecycle("modelMenu.followingGroupOff"),
    };
  }
  return { mode: null, text: null };
}

export function HarnessModelMenuRow({
  botId,
  threadId,
  disabled = false,
  variant = "simple",
  position = "bottom",
}: Readonly<{
  botId: string;
  threadId?: string;
  disabled?: boolean;
  variant?: "simple" | "full";
  position?: "top" | "bottom";
}>) {
  useLifecycleLocale();
  const { enabled, saving, strategy, managedRouting } = useBotLifecycleEnabled(botId, threadId, { hydrate: true });
  const label = tLifecycle("modelMenu.smartOrchestration");
  const hint = tLifecycle("modelMenu.smartOrchestrationHint");
  const inheritance = resolveInheritanceNotice(managedRouting);

  const row = (
    <div className="flex w-full flex-col" data-harness-menu-position={position}>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={label}
        title={hint}
        tabIndex={-1}
        data-menu-row=""
        data-harness-toggle=""
        data-harness-enabled={String(enabled)}
        disabled={disabled || saving}
        onClick={(event) => {
          event.stopPropagation();
          void toggleBotLifecycleEnabled(botId, !enabled, threadId);
        }}
        className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] leading-[18px] text-ink outline-none transition-colors hover:bg-ink/[0.06] focus:bg-ink/[0.06] disabled:cursor-not-allowed disabled:opacity-50"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <Sparkles size={16} className={enabled ? "text-accent" : "text-ink-secondary"} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span
          aria-hidden="true"
          className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${enabled ? "bg-accent" : "bg-control"}`}
        >
          <span
            className={`absolute top-0.5 size-3 rounded-full bg-white transition-[left] ${enabled ? "left-3.5" : "left-0.5"}`}
          />
        </span>
      </button>
      {enabled && (
        <fieldset
          aria-label={tLifecycle("modelMenu.strategyAriaLabel")}
          data-harness-strategy-picker=""
          className="m-0 flex flex-wrap items-center gap-1 border-0 px-2 pb-1 pt-0.5"
        >
          {STRATEGY_CHOICES.map((option) => {
            const active = strategy === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                title={tLifecycle(option.hintKey)}
                data-harness-strategy={option.value}
                disabled={disabled || saving}
                onClick={(event) => {
                  event.stopPropagation();
                  if (!active) {
                    void updateBotLifecycleStrategy(botId, option.value, threadId);
                  }
                }}
                className={`rounded-md px-2 py-0.5 text-[11px] leading-4 outline-none transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50 ${
                  active
                    ? "bg-accent/15 font-medium text-accent"
                    : "bg-ink/[0.04] text-ink-secondary hover:bg-ink/[0.08] hover:text-ink"
                }`}
              >
                {tLifecycle(option.labelKey)}
              </button>
            );
          })}
        </fieldset>
      )}
      {inheritance.mode === "following" && inheritance.text && (
        <div
          data-testid="harness-routing-inheritance"
          className="px-2 pb-1 text-[11px] leading-4 text-ink-tertiary"
        >
          {inheritance.text}
        </div>
      )}
      {inheritance.mode === "overridden" && inheritance.text && (
        <div className="flex items-center justify-between gap-2 px-2 pb-1 text-[11px] leading-4">
          <span data-testid="harness-routing-overridden" className="truncate text-ink-tertiary">
            {inheritance.text}
          </span>
          <button
            type="button"
            data-testid="harness-reset-to-group"
            disabled={disabled || saving}
            onClick={(event) => {
              event.stopPropagation();
              void resetBotLifecycleToGroup(botId, threadId);
            }}
            className="shrink-0 font-medium text-accent underline underline-offset-2 hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {tLifecycle("modelMenu.resetToGroup")}
          </button>
        </div>
      )}
    </div>
  );

  if (variant === "full") {
    const borderClass = position === "top" ? "border-b-[0.5px]" : "border-t-[0.5px]";
    return (
      <div data-harness-full-row="" className={`shrink-0 ${borderClass} border-ink/10 px-1.5 py-1`}>
        {row}
      </div>
    );
  }

  return row;
}

export const PaceHelmModelMenuRow = HarnessModelMenuRow;
