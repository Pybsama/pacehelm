import { registerFeatureEval } from "./registry";

const SESSION_LIFECYCLE_GOOD_TAGS = [
  "eval.tags.great",
  "eval.tags.goodRoute",
  "eval.tags.goodClarify",
  "eval.tags.goodIsolated",
  "eval.tags.goodVerify",
  "eval.tags.fastResponse",
] as const;

const SESSION_LIFECYCLE_BAD_TAGS = [
  "eval.tags.wrongClarify",
  "eval.tags.missedClarify",
  "eval.tags.wrongIsolated",
  "eval.tags.wrongFresh",
  "eval.tags.lostConstraint",
  "eval.tags.resumeFailed",
  "eval.tags.compactLost",
  "eval.tags.overthinking",
  "eval.tags.underthinking",
  "eval.tags.tooSlow",
] as const;

const SESSION_LIFECYCLE_SUGGESTION_TAGS = [
  "eval.tags.suggestPrompt",
  "eval.tags.suggestRouting",
  "eval.tags.suggestTiming",
  "eval.tags.suggestUx",
  "eval.tags.overthinking",
  "eval.tags.tooSlow",
] as const;

const SESSION_LIFECYCLE_ALL_TAGS = [
  ...new Set<string>([
    ...SESSION_LIFECYCLE_BAD_TAGS,
    ...SESSION_LIFECYCLE_GOOD_TAGS,
    ...SESSION_LIFECYCLE_SUGGESTION_TAGS,
  ]),
];

registerFeatureEval({
  featureKey: "session-lifecycle",
  quickTags: SESSION_LIFECYCLE_ALL_TAGS,
  quickTagsByRating: {
    good: SESSION_LIFECYCLE_GOOD_TAGS,
    bad: SESSION_LIFECYCLE_BAD_TAGS,
    suggestion: SESSION_LIFECYCLE_SUGGESTION_TAGS,
  },
  collectContext: ({ kind, botId, threadId, messageId, mode }) => ({ kind, botId, threadId, ...(messageId ? { messageId } : {}), mode }),
});

export {
  configureHarnessUi,
  resetHarnessUiForTest,
  setHarnessLocale,
  type HarnessApiFn,
  type HarnessUiHostBinding,
} from "./transport";
export { AutoFreshActions } from "./AutoFreshActions";
export { LifecycleCompactionExtras, LifecycleComposerDock } from "./ChatLifecycleSlots";
export { ClarifyingBadge } from "./ClarifyingBadge";
export {
  closeFeatureEvalModal,
  FeatureEvalModal,
  FeatureEvalModalHost,
  openFeatureEvalModal,
  resetFeatureEvalModalForTest,
} from "./FeatureEvalModal";
export {
  FeatureEvalTrigger,
  useMessageEvalAction,
  type MessageEvalTarget,
} from "./FeatureEvalTrigger";
export {
  canOfferReadOnlyRetry,
  useReadOnlyRetryAction,
  type ReadOnlyRetryActionInput,
  type ReadOnlyRetryMenuActionItem,
  type ReadOnlyRetryRequestContext,
} from "./ReadOnlyRetryAction";
export { ReplyExecutionBadge, type ReplyExecutionBadgeProps } from "./ReplyExecutionBadge";
export { formatIsolatedStep, IsolatedTaskCard } from "./IsolatedTaskCard";
export {
  abandonIsolatedTask,
  acceptIsolatedTask,
  clearBotLifecycleOverride,
  fetchFeatureEvalAssignments,
  fetchLifecycleState,
  fetchLocalUsageSummary,
  retryWithModel,
  reverifyIsolatedTask,
  setBotLifecycleEnabled,
  setBotLifecycleStrategy,
  skipClarifyPhase,
  stopIsolatedTask,
  submitFeatureEvalFeedback,
  undoAutoFresh,
  updateLifecycleToggles,
  type BotLifecycleToggleResponse,
  type LifecycleStateResponse,
  type RetryModelSelectionInput,
  type RetryWithModelInput,
  type RetryWithModelResponse,
} from "./api";
export {
  GroupManagedRoutingControl,
  type GroupManagedRoutingControlProps,
  type GroupManagedRoutingValue,
} from "./GroupManagedRoutingControl";
export {
  HarnessModelMenuRow,
  PaceHelmModelMenuRow,
  resolveModelTriggerAutoPrefix,
} from "./HarnessModelMenuRow";
export {
  formatCooldownDuration,
  LocalUsageSummaryRow,
  type LocalUsageSummaryRowProps,
} from "./LocalUsageSummaryRow";
export {
  activeLifecycleLocale,
  LIFECYCLE_LOCALE_PACKS,
  normalizeLifecycleLocale,
  SUPPORTED_LIFECYCLE_LOCALES,
  tLifecycle,
  useLifecycleLocale,
  type LifecycleLocale,
  type LifecycleLocaleKey,
  type LifecycleLocalePack,
} from "./i18n";
export {
  getFeatureEvalAssignment,
  getFeatureEvalRegistration,
  loadFeatureEvalAssignments,
  registerFeatureEval,
  resetFeatureEvalRegistryForTest,
  resolveFeatureEvalQuickTags,
  setFeatureEvalAssignments,
  useFeatureEvalAssignment,
} from "./registry";
export {
  applyLifecycleRuntimeEvent,
  getBotLifecycleEnabled,
  getBotLifecycleOverride,
  getBotLifecycleStrategy,
  getBotManagedRouting,
  getEffectiveBotStrategy,
  getThreadLifecycleSnapshot,
  hydrateBotLifecycleEnabled,
  hydrateThreadLifecycle,
  invalidateLifecycleBotCache,
  isBotLifecycleSaving,
  resetBotLifecycleToGroup,
  resetLifecycleClientStateForTest,
  setBotLifecycleEnabledLocal,
  setThreadLifecycleSnapshot,
  toggleBotLifecycleEnabled,
  updateBotLifecycleStrategy,
  useBotLifecycleEnabled,
  useThreadLifecycle,
} from "./state";
