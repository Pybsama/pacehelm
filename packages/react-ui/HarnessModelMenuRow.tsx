import { Sparkles } from "lucide-react";
import type { ManagedRoutingStateView } from "../shared/managed-routing";
import type { RoutingStrategy } from "../shared/policy-schema";
import { tLifecycle, useLifecycleLocale } from "./i18n";
import { resetBotLifecycleToGroup, toggleBotLifecycleEnabled, useBotLifecycleEnabled } from "./state";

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
}: Readonly<{
  botId: string;
  threadId?: string;
  disabled?: boolean;
  variant?: "simple" | "full";
}>) {
  useLifecycleLocale();
  const { enabled, saving, managedRouting } = useBotLifecycleEnabled(botId, threadId, { hydrate: true });
  const label = tLifecycle("modelMenu.smartOrchestration");
  const hint = tLifecycle("modelMenu.smartOrchestrationHint");
  const inheritance = resolveInheritanceNotice(managedRouting);

  const row = (
    <div className="flex w-full flex-col">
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
    return (
      <div data-harness-full-row="" className="shrink-0 border-t-[0.5px] border-ink/10 px-1.5 py-1">
        {row}
      </div>
    );
  }

  return row;
}

export const PaceHelmModelMenuRow = HarnessModelMenuRow;
