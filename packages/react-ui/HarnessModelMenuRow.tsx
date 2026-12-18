import { Sparkles } from "lucide-react";
import { tLifecycle, useLifecycleLocale } from "./i18n";
import { toggleBotLifecycleEnabled, useBotLifecycleEnabled } from "./state";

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
  const { enabled, saving } = useBotLifecycleEnabled(botId, threadId, { hydrate: true });
  const label = tLifecycle("modelMenu.smartOrchestration");
  const hint = tLifecycle("modelMenu.smartOrchestrationHint");

  const row = (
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

export const PaceGateModelMenuRow = HarnessModelMenuRow;
