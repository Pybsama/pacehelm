import type { ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import type { ExecutionTraceSummary } from "../shared/execution-trace";
import {
  retryWithModel,
  type RetryModelSelectionInput,
  type RetryWithModelResponse,
} from "./api";
import { tLifecycle, useLifecycleLocale } from "./i18n";

export interface ReadOnlyRetryMenuActionItem {
  key: string;
  icon: ReactNode;
  label: string;
  title?: string;
  idleOnly: true;
  onSelect: () => void;
}

export interface ReadOnlyRetryRequestContext {
  botId: string;
  threadId: string;
  messageId: string;
  execution: ExecutionTraceSummary;
  submit: (modelSelection: RetryModelSelectionInput, routeKey?: string) => Promise<RetryWithModelResponse>;
}

export interface ReadOnlyRetryActionInput {
  botId: string;
  threadId: string;
  messageId?: string;
  execution?: ExecutionTraceSummary | null;
  busy?: boolean;
  enabled?: boolean;
  onRequestRetry?: (ctx: ReadOnlyRetryRequestContext) => void | Promise<void>;
}

/** Fail-closed UI guard: shows read-only retry only when idle and server marked `readOnlyRetryable: true`. */
export function canOfferReadOnlyRetry(
  execution?: ExecutionTraceSummary | null,
  busy = false,
): boolean {
  return !busy && execution?.readOnlyRetryable === true;
}

/**
 * Returns a `MessageActions` menu item for retrying a read-only reply with another model.
 * Keeps the message footer clean and routes submissions through `/api/ext/session-lifecycle/retry-with-model`.
 */
export function useReadOnlyRetryAction(input: ReadOnlyRetryActionInput): ReadOnlyRetryMenuActionItem[] {
  useLifecycleLocale();
  const { botId, threadId, messageId, execution, busy = false, enabled = true, onRequestRetry } = input;
  if (!enabled || !botId || !threadId || !messageId || !onRequestRetry) return [];
  if (!canOfferReadOnlyRetry(execution, busy) || !execution) return [];

  return [
    {
      key: "retry-with-model",
      icon: <RefreshCw size={16} strokeWidth={1.5} />,
      label: tLifecycle("retry.menuAction"),
      title: tLifecycle("retry.menuHint"),
      idleOnly: true,
      onSelect: () => {
        void onRequestRetry({
          botId,
          threadId,
          messageId,
          execution,
          submit: (modelSelection, routeKey) =>
            retryWithModel({
              botId,
              threadId,
              messageId,
              modelSelection,
              ...(routeKey ? { routeKey } : {}),
            }),
        });
      },
    },
  ];
}
