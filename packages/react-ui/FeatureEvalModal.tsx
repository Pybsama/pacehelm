import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { X, Check, ChevronDown, ChevronRight, GripHorizontal } from "lucide-react";
import type {
  FeatureEvalAssignment,
  FeatureEvalContextMode,
  FeatureEvalRating,
  FeatureEvalTargetKind,
} from "../shared/contracts";
import type { ExecutionTraceSummary } from "../shared/execution-trace";
import { submitFeatureEvalFeedback } from "./api";
import { tLifecycle, useLifecycleLocale, type LifecycleLocaleKey } from "./i18n";
import { getFeatureEvalRegistration, resolveFeatureEvalQuickTags } from "./registry";

const RATINGS: readonly { value: FeatureEvalRating; key: LifecycleLocaleKey }[] = [
  { value: "good", key: "eval.rating.good" },
  { value: "bad", key: "eval.rating.bad" },
  { value: "suggestion", key: "eval.rating.suggestion" },
];

export interface FeatureEvalModalRequest {
  assignment: FeatureEvalAssignment;
  targetKind: FeatureEvalTargetKind;
  botId: string;
  threadId: string;
  messageId?: string;
  decisionId?: string;
  execution?: ExecutionTraceSummary;
  nonce: number;
}

const modalListeners = new Set<() => void>();
let activeModalRequest: FeatureEvalModalRequest | null = null;
let modalNonce = 0;
let hostMountCount = 0;

function notifyModal(): void {
  for (const listener of modalListeners) listener();
}

function subscribeModal(listener: () => void): () => void {
  modalListeners.add(listener);
  return () => modalListeners.delete(listener);
}

export function openFeatureEvalModal(input: Omit<FeatureEvalModalRequest, "nonce">): void {
  modalNonce += 1;
  activeModalRequest = { ...input, nonce: modalNonce };
  notifyModal();
}

export function closeFeatureEvalModal(): void {
  if (!activeModalRequest) return;
  activeModalRequest = null;
  notifyModal();
}

export function hasFeatureEvalModalHost(): boolean {
  return hostMountCount > 0;
}

export function resetFeatureEvalModalForTest(): void {
  activeModalRequest = null;
  modalNonce = 0;
  hostMountCount = 0;
  notifyModal();
}

/** Singleton portal host rendered inside LifecycleComposerDock so menu-triggered modals stay mounted cleanly. */
export function FeatureEvalModalHost() {
  const req = useSyncExternalStore(
    subscribeModal,
    () => activeModalRequest,
    () => null,
  );

  useEffect(() => {
    hostMountCount += 1;
    return () => {
      hostMountCount = Math.max(0, hostMountCount - 1);
    };
  }, []);

  if (!req) return null;
  return (
    <FeatureEvalModal
      key={req.nonce}
      assignment={req.assignment}
      targetKind={req.targetKind}
      botId={req.botId}
      threadId={req.threadId}
      messageId={req.messageId}
      decisionId={req.decisionId}
      execution={req.execution}
      onClose={closeFeatureEvalModal}
    />
  );
}

export interface FeatureEvalModalProps {
  assignment: FeatureEvalAssignment;
  targetKind: FeatureEvalTargetKind;
  botId: string;
  threadId: string;
  messageId?: string;
  decisionId?: string;
  execution?: ExecutionTraceSummary;
  onClose: () => void;
}

interface ModalPosition {
  x: number;
  y: number;
}

function initialModalPosition(): ModalPosition {
  if (typeof window === "undefined") return { x: 24, y: 84 };
  const vw = window.innerWidth;
  if (vw < 640) return { x: 12, y: 64 };
  const width = Math.min(440, vw - 24);
  return { x: Math.max(12, vw - width - 24), y: 84 };
}

function clampModalPosition(pos: ModalPosition, panelEl: HTMLDivElement | null): ModalPosition {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
  const vh = typeof window !== "undefined" ? window.innerHeight : 768;
  const rect = panelEl?.getBoundingClientRect();
  const width = rect && rect.width > 0 ? rect.width : Math.min(440, Math.max(260, vw - 24));
  const height = rect && rect.height > 0 ? rect.height : 360;
  const maxX = Math.max(8, vw - width - 8);
  const maxY = Math.max(8, vh - height - 8);
  return {
    x: Math.round(Math.min(Math.max(8, pos.x), maxX)),
    y: Math.round(Math.min(Math.max(8, pos.y), maxY)),
  };
}

function tagLabel(rawTag: string): string {
  const maybeKey = rawTag as LifecycleLocaleKey;
  const translated = tLifecycle(maybeKey);
  return translated === rawTag && rawTag.startsWith("eval.tags.") ? rawTag : translated;
}

export function FeatureEvalModal({
  assignment,
  targetKind,
  botId,
  threadId,
  messageId,
  decisionId,
  execution,
  onClose,
}: Readonly<FeatureEvalModalProps>) {
  useLifecycleLocale();
  const registration = getFeatureEvalRegistration(assignment.featureKey);
  const resolvedDecisionId = decisionId ?? execution?.decisionId;

  const [rating, setRating] = useState<FeatureEvalRating>("good");
  const quickTagKeys = resolveFeatureEvalQuickTags(registration, rating);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [comment, setComment] = useState("");
  const [metadataOnly, setMetadataOnly] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState<Record<string, unknown> | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pos, setPos] = useState<ModalPosition>(() => initialModalPosition());

  const panelRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const contextMode: FeatureEvalContextMode = metadataOnly ? "metadata_only" : "full_redacted";

  useEffect(() => {
    setPos((prev) => clampModalPosition(prev, panelRef.current));
    const onResize = () => {
      setPos((prev) => clampModalPosition(prev, panelRef.current));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    setPos((prev) => clampModalPosition(prev, panelRef.current));
  }, [previewOpen, previewData, previewLoading]);

  useEffect(() => () => dragCleanupRef.current?.(), []);

  useEffect(() => {
    if (!previewOpen) return;
    let active = true;
    setPreviewLoading(true);
    void submitFeatureEvalFeedback({
      featureKey: assignment.featureKey,
      releaseVersion: assignment.releaseVersion,
      targetKind,
      botId,
      threadId,
      contextMode,
      rating,
      quickTags: selectedTags,
      userComment: comment,
      previewOnly: true,
      ...(messageId ? { messageId } : {}),
      ...(resolvedDecisionId ? { decisionId: resolvedDecisionId } : {}),
      ...(execution ? { execution } : {}),
    })
      .then((res) => {
        if (!active) return;
        setPreviewData(res.preview ?? {});
      })
      .catch(() => {
        if (!active) return;
        setPreviewData(null);
      })
      .finally(() => {
        if (active) setPreviewLoading(false);
      });
    return () => {
      active = false;
    };
  }, [
    previewOpen,
    contextMode,
    assignment.featureKey,
    assignment.releaseVersion,
    targetKind,
    botId,
    threadId,
    messageId,
    resolvedDecisionId,
    execution,
  ]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const startDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest("button")) return;
    event.preventDefault();
    dragCleanupRef.current?.();

    const startX = event.clientX;
    const startY = event.clientY;
    const originX = pos.x;
    const originY = pos.y;

    const onMove = (moveEv: PointerEvent) => {
      setPos(
        clampModalPosition(
          { x: originX + (moveEv.clientX - startX), y: originY + (moveEv.clientY - startY) },
          panelRef.current,
        ),
      );
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      dragCleanupRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
    dragCleanupRef.current = cleanup;
  };

  const handleRatingChange = (nextRating: FeatureEvalRating) => {
    setRating(nextRating);
    const allowed = new Set(resolveFeatureEvalQuickTags(registration, nextRating));
    setSelectedTags((prev) => {
      const filtered = prev.filter((tag) => allowed.has(tag));
      return filtered.length === prev.length ? prev : filtered;
    });
  };

  const toggleTag = (tag: string) => {
    setSelectedTags((prev) => (prev.includes(tag) ? prev.filter((item) => item !== tag) : [...prev, tag]));
  };

  const handleSubmit = async () => {
    if (submitting || submitted) return;
    setSubmitting(true);
    setError(null);
    const allowedTags = new Set(quickTagKeys);
    const activeQuickTags = selectedTags.filter((tag) => allowedTags.has(tag));
    try {
      await submitFeatureEvalFeedback({
        featureKey: assignment.featureKey,
        releaseVersion: assignment.releaseVersion,
        targetKind,
        botId,
        threadId,
        contextMode,
        rating,
        quickTags: activeQuickTags,
        userComment: comment.trim(),
        ...(messageId ? { messageId } : {}),
        ...(resolvedDecisionId ? { decisionId: resolvedDecisionId } : {}),
        ...(execution ? { execution } : {}),
      });
      setSubmitted(true);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : tLifecycle("eval.error"));
    } finally {
      setSubmitting(false);
    }
  };

  const dialog = (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="false"
      aria-label={tLifecycle("eval.title")}
      data-testid="feature-eval-modal"
      style={{
        left: `${pos.x}px`,
        top: `${pos.y}px`,
        width: "440px",
        maxWidth: "calc(100vw - 24px)",
        maxHeight: "calc(100vh - 24px)",
        zIndex: 90,
      }}
      className="fixed z-[90] w-[440px] max-w-[calc(100vw-24px)] max-h-[calc(100vh-24px)] overflow-y-auto rounded-2xl border border-hairline/70 bg-panel p-4 text-ink shadow-2xl ring-1 ring-black/15 dark:ring-white/10"
    >
      <div
        data-testid="eval-drag-handle"
        title={tLifecycle("eval.dragHint")}
        onPointerDown={startDrag}
        className="flex cursor-grab select-none items-start justify-between gap-2 touch-none active:cursor-grabbing"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <GripHorizontal size={14} className="shrink-0 text-ink-secondary/70" />
          <h3 className="text-[14px] font-semibold text-ink">{tLifecycle("eval.title")}</h3>
          <span
            data-testid="eval-version-badge"
            className="rounded-md border border-hairline/50 bg-well px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary"
          >
            {assignment.featureKey} · {assignment.releaseVersion}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={tLifecycle("eval.cancel")}
          className="rounded-md p-1 text-ink-secondary hover:bg-well hover:text-ink"
        >
          <X size={16} />
        </button>
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        {RATINGS.map((item) => {
          const active = rating === item.value;
          return (
            <button
              key={item.value}
              type="button"
              data-testid={`eval-rating-${item.value}`}
              aria-pressed={active}
              onClick={() => handleRatingChange(item.value)}
              className={`rounded-lg border px-3 py-1.5 text-[12px] font-medium transition-colors ${
                active
                  ? "border-accent bg-accent/15 text-accent"
                  : "border-hairline/50 bg-well text-ink-secondary hover:text-ink"
              }`}
            >
              {tLifecycle(item.key)}
            </button>
          );
        })}
      </div>

      {quickTagKeys.length > 0 && (
        <div data-testid="eval-quick-tags" className="mt-3 flex flex-wrap gap-1.5">
          {quickTagKeys.map((tagKey) => {
            const active = selectedTags.includes(tagKey);
            return (
              <button
                key={tagKey}
                type="button"
                data-testid={`eval-tag-${tagKey}`}
                aria-pressed={active}
                onClick={() => toggleTag(tagKey)}
                className={`rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                  active
                    ? "border-accent bg-accent/15 text-accent"
                    : "border-hairline/40 bg-well text-ink-secondary hover:text-ink"
                }`}
              >
                {tagLabel(tagKey)}
              </button>
            );
          })}
        </div>
      )}

      <textarea
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        placeholder={tLifecycle("eval.commentPlaceholder")}
        rows={3}
        data-testid="eval-comment-input"
        className="mt-3 w-full resize-y rounded-lg border border-hairline/50 bg-well px-3 py-2 text-[13px] text-ink placeholder:text-ink-secondary/70 focus:border-accent focus:outline-none"
      />

      <label className="mt-2.5 flex cursor-pointer items-center gap-2 text-[12px] text-ink-secondary">
        <input
          type="checkbox"
          checked={metadataOnly}
          onChange={(e) => setMetadataOnly(e.target.checked)}
          data-testid="eval-metadata-only"
        />
        <span>{tLifecycle("eval.metadataOnly")}</span>
      </label>

      <div className="mt-2">
        <button
          type="button"
          onClick={() => setPreviewOpen((prev) => !prev)}
          data-testid="eval-preview-toggle"
          className="inline-flex items-center gap-1 text-[12px] text-accent hover:underline"
        >
          {previewOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          {tLifecycle("eval.previewContext")}
        </button>
        {previewOpen && (
          <div className="mt-1.5 max-h-40 overflow-auto rounded-lg border border-hairline/40 bg-well p-2 font-mono text-[11px] text-ink-secondary">
            {previewLoading ? (
              <span>{tLifecycle("eval.previewLoading")}</span>
            ) : (
              <pre data-testid="eval-preview-json" className="whitespace-pre-wrap break-all">
                {JSON.stringify(previewData ?? {}, null, 2)}
              </pre>
            )}
          </div>
        )}
      </div>

      {error && (
        <p data-testid="eval-error-msg" className="mt-2 text-[12px] text-red-500">
          {error}
        </p>
      )}

      <div className="mt-4 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg border border-hairline/50 px-3 py-1.5 text-[12px] text-ink-secondary hover:text-ink"
        >
          {tLifecycle("eval.cancel")}
        </button>
        {submitted ? (
          <span
            data-testid="eval-submitted-badge"
            className="inline-flex items-center gap-1 rounded-lg bg-accent/15 px-3 py-1.5 text-[12px] font-medium text-accent"
          >
            <Check size={14} />
            {tLifecycle("eval.submitted")}
          </span>
        ) : (
          <button
            type="button"
            disabled={submitting}
            onClick={handleSubmit}
            data-testid="eval-submit"
            className="rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-50"
          >
            {submitting ? tLifecycle("eval.submitting") : tLifecycle("eval.submit")}
          </button>
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
}
