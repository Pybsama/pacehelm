// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyLifecycleRuntimeEvent,
  AutoFreshActions,
  ClarifyingBadge,
  configureHarnessUi,
  FeatureEvalModalHost,
  FeatureEvalTrigger,
  formatCooldownDuration,
  formatIsolatedStep,
  getBotLifecycleEnabled,
  getBotManagedRouting,
  GroupManagedRoutingControl,
  HarnessModelMenuRow,
  hydrateBotLifecycleEnabled,
  hydrateThreadLifecycle,
  invalidateLifecycleBotCache,
  IsolatedTaskCard,
  LocalUsageSummaryRow,
  registerFeatureEval,
  ReplyExecutionBadge,
  resetFeatureEvalModalForTest,
  resetFeatureEvalRegistryForTest,
  resetHarnessUiForTest,
  resetLifecycleClientStateForTest,
  resolveFeatureEvalQuickTags,
  resolveModelTriggerAutoPrefix,
  setBotLifecycleEnabledLocal,
  setFeatureEvalAssignments,
  setHarnessLocale,
  setThreadLifecycleSnapshot,
  toggleBotLifecycleEnabled,
  updateBotLifecycleStrategy,
  useMessageEvalAction,
  useReadOnlyRetryAction,
} from "../../packages/react-ui";
import type { ExecutionTraceSummary } from "../../packages/shared/execution-trace";

const apiFixture = {
  calls: [] as Array<{ path: string; body?: Record<string, unknown> }>,
  stateResponses: new Map<string, Record<string, unknown>>(),
  toggleError: false,
  assignments: [] as Array<{
    featureKey: string;
    enabled: boolean;
    evalMode: boolean;
    releaseVersion: string;
    config: Record<string, unknown>;
  }>,
};

function installMockApi() {
  configureHarnessUi({
    api: vi.fn(async (path: string, init?: RequestInit) => {
      const [pathname, rawQuery = ""] = path.split("?");
      const params = new URLSearchParams(rawQuery);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      apiFixture.calls.push({ path, body });
      if (pathname === "/api/ext/session-lifecycle/state") {
        const botId = params.get("botId") ?? "";
        return (
          apiFixture.stateResponses.get(botId) ?? {
            toggles: {
              enabled: true,
              clarify: true,
              isolatedExec: true,
              verify: true,
              warmCompact: true,
              autoFresh: true,
              autoRoute: true,
            },
            metrics: {},
            ...(botId ? { botId, botEnabled: true } : {}),
          }
        );
      }
      if (pathname === "/api/ext/session-lifecycle/toggle") {
        if (apiFixture.toggleError) {
          throw new Error("toggle failed");
        }
        const botId = String(body?.botId ?? params.get("botId") ?? "");
        if (body?.clearOverride === true) {
          return {
            toggles: {
              enabled: true,
              clarify: true,
              isolatedExec: true,
              verify: true,
              warmCompact: true,
              autoFresh: true,
              autoRoute: true,
            },
            botId,
            botEnabled: true,
            botOverride: null,
            managedRouting: {
              managed: true,
              strategy: "quality",
              source: "department",
              overridden: false,
              groupManaged: true,
              groupStrategy: "quality",
            },
          };
        }
        return {
          toggles: {
            enabled: true,
            clarify: true,
            isolatedExec: true,
            verify: true,
            warmCompact: true,
            autoFresh: true,
            autoRoute: true,
          },
          botId,
          botEnabled: Boolean(body?.enabled),
          botOverride: Boolean(body?.enabled),
        };
      }
      if (pathname === "/api/ext/feature-eval/assignments") {
        return { assignments: apiFixture.assignments };
      }
      if (pathname === "/api/ext/feature-eval/feedback") {
        if (body?.previewOnly) {
          return { preview: { meta: { driverKind: "codex", model: "gpt-4.1" } } };
        }
        return { ok: true, id: "fb-100", createdAt: Date.now() };
      }
      if (pathname === "/api/ext/session-lifecycle/skip-clarify") {
        return {
          snapshot: {
            threadId: String(body?.threadId ?? "t1"),
            phase: "direct",
            clarifyingRounds: 0,
            turnsSinceFreshOrCompact: 0,
            autoFresh: {
              threadId: String(body?.threadId ?? "t1"),
              dividerMessageId: "div-1",
              originalUserText: "New topic",
              priorSummary: "Old topic",
              createdAt: 1,
            },
          },
        };
      }
      if (pathname === "/api/ext/session-lifecycle/undo-fresh") {
        return {
          ok: true,
          snapshot: {
            threadId: String(body?.threadId ?? "t1"),
            phase: "direct",
            clarifyingRounds: 0,
            turnsSinceFreshOrCompact: 0,
            autoFresh: {
              threadId: String(body?.threadId ?? "t1"),
              dividerMessageId: "div-1",
              originalUserText: "New topic",
              priorSummary: "Old topic",
              createdAt: 1,
              undone: true,
            },
          },
        };
      }
      if (pathname === "/api/ext/session-lifecycle/abandon-isolated") {
        return {
          snapshot: {
            threadId: String(body?.threadId ?? "t1"),
            phase: "direct",
            clarifyingRounds: 0,
            turnsSinceFreshOrCompact: 0,
            isolatedTask: {
              mainThreadId: String(body?.threadId ?? "t1"),
              workerThreadId: "w1",
              brief: "B",
              status: "abandoned",
              recentSteps: [],
              updatedAt: 2,
            },
          },
        };
      }
      if (pathname === "/api/ext/session-lifecycle/accept-isolated") {
        return {
          snapshot: {
            threadId: String(body?.threadId ?? "t1"),
            phase: "direct",
            clarifyingRounds: 0,
            turnsSinceFreshOrCompact: 1,
            isolatedTask: {
              mainThreadId: String(body?.threadId ?? "t1"),
              workerThreadId: "w1",
              brief: "B",
              status: "completed",
              recentSteps: [],
              verificationTier: "full_signoff",
              verificationReport: {
                tier: "full_signoff",
                verdict: "pass",
                round: 1,
                maxAutoFixRounds: 2,
                auditorProvider: "codex",
                summary: "All checks passed",
                checks: [{ id: "artifact", label: "Artifacts", category: "artifact", status: "pass" }],
                gaps: [],
                evaluatedAt: 2,
              },
              updatedAt: 2,
            },
          },
        };
      }
      if (pathname === "/api/ext/session-lifecycle/verify-isolated") {
        return {
          snapshot: {
            threadId: String(body?.threadId ?? "t1"),
            phase: "awaiting_acceptance",
            clarifyingRounds: 0,
            turnsSinceFreshOrCompact: 1,
            isolatedTask: {
              mainThreadId: String(body?.threadId ?? "t1"),
              workerThreadId: "w1",
              brief: "B",
              status: "awaiting_acceptance",
              recentSteps: [],
              verificationTier: "full_signoff",
              verificationReport: {
                tier: "full_signoff",
                verdict: "pass",
                round: 2,
                maxAutoFixRounds: 2,
                auditorProvider: "codex",
                summary: "Re-verified cleanly",
                checks: [{ id: "roles", label: "Role matrix", category: "role_flow", status: "pass" }],
                gaps: [],
                evaluatedAt: 3,
              },
              updatedAt: 3,
            },
          },
        };
      }
      if (pathname === "/api/ext/session-lifecycle/retry-with-model") {
        return {
          ok: true,
          parentId: "msg-user-1",
          messageId: String(body?.messageId ?? "msg-1"),
          retryMessageId: "msg-retry-2",
          branchCreated: true,
        };
      }
      return {};
    }) as never,
  });
}

describe("pacehelm react-ui", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetHarnessUiForTest();
    apiFixture.calls = [];
    apiFixture.stateResponses.clear();
    apiFixture.toggleError = false;
    apiFixture.assignments = [];
    installMockApi();
    setHarnessLocale("zh-CN");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetLifecycleClientStateForTest();
    resetFeatureEvalRegistryForTest();
    resetFeatureEvalModalForTest();
    resetHarnessUiForTest();
  });

  it("formats Codex, Antigravity, and Grok isolated steps cleanly in Chinese", () => {
    expect(formatIsolatedStep("write")).toBe("编辑文件");
    expect(formatIsolatedStep("todo_write")).toBe("更新任务清单");
    expect(formatIsolatedStep("search_tool")).toBe("检索项目文件");
    expect(formatIsolatedStep("use_tool")).toBe("调用内置工具");
    expect(formatIsolatedStep("kill_command_or_subagent")).toBe("清理后台进程");
    expect(formatIsolatedStep("trigger_info")).toBe("查看触发详情");
    expect(formatIsolatedStep("File ../../../providers/antigravity/abc123/brain/xyz/implementation_plan.md")).toBe(
      "整理规划笔记",
    );
    expect(formatIsolatedStep("File index.html")).toBe("编辑文件：index.html");
    expect(formatIsolatedStep("python3 - <<'PY'\nprint('check')\nPY")).toBe("语法与静态检查");
    expect(formatIsolatedStep("node << 'NODE'\nconst fs = require('fs');\nNODE")).toBe("语法与静态检查");
    expect(
      formatIsolatedStep('OUT=/tmp/pomodoro.html\nchromium --headless --disable-gpu --dump-dom "http://127.0.0.1:8080"'),
    ).toBe("浏览器功能自检");
    expect(formatIsolatedStep('ls -la "/data/agent-home/workspaces/123"')).toBe("检索项目文件");
    expect(formatIsolatedStep("curl -sS http://127.0.0.1:9222/json/version")).toBe("执行命令：curl -sS http://127.0.0.1:9222/json/vers…");
  });

  it("renders clarifying badge with auto-route pill, isolated card with route badge, and undo banner", async () => {
    setThreadLifecycleSnapshot({
      threadId: "t-ui",
      phase: "clarifying",
      clarifyingRounds: 1,
      turnsSinceFreshOrCompact: 1,
      lastDecision: {
        at: 1,
        layer: "layer1a_edge",
        provider: "workersai",
        model: "edge-decider",
        latencyMs: 500,
        intentClarity: "ambiguous_needs_plan",
        clarityP: 0.86,
        topicShiftP: 0.1,
        action: "enter_clarifying",
        autoRoute: {
          applied: true,
          scope: "intra_thread_effort",
          difficulty: "complex",
          difficultyP: 0.85,
          targetModel: "gpt-4.1",
          targetEffort: "low",
          reason: "intra_thread_effort:complex->low",
        },
      },
      isolatedTask: {
        mainThreadId: "t-ui",
        workerThreadId: "w-1",
        brief: "Build Pomodoro",
        status: "running",
        recentSteps: ["write", "File index.html", "todo_write"],
        routeModel: "gpt-5",
        routeEffort: "high",
        updatedAt: 2,
      },
      autoFresh: {
        threadId: "t-ui",
        dividerMessageId: "div-1",
        originalUserText: "Hi",
        priorSummary: "Old",
        createdAt: 3,
      },
    });

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(ClarifyingBadge, { botId: "b1", threadId: "t-ui" }),
          createElement(IsolatedTaskCard, { botId: "b1", threadId: "t-ui" }),
          createElement(AutoFreshActions, { botId: "b1", threadId: "t-ui", messageId: "div-1" }),
          createElement(FeatureEvalModalHost),
        ),
      );
    });

    const clarifyPill = container.querySelector('[data-testid="clarifying-route-pill"]');
    expect(clarifyPill?.textContent).toContain("gpt-4.1 · low");
    expect(clarifyPill?.className).toContain("inline-block");
    expect(clarifyPill?.className).toContain("max-sm:hidden");
    const isoBadge = container.querySelector('[data-testid="isolated-route-badge"]');
    expect(isoBadge?.textContent).toContain("gpt-5 · high");
    expect(isoBadge?.className).toContain("inline-block");
    expect(isoBadge?.className).toContain("max-sm:hidden");
    expect(container.querySelector('[data-testid="isolated-latest-step"]')?.textContent).toContain("更新任务清单");
    expect(container.querySelector('[data-testid="auto-fresh-undo-btn"]')).not.toBeNull();

    setFeatureEvalAssignments([
      {
        featureKey: "session-lifecycle",
        enabled: true,
        evalMode: true,
        releaseVersion: "0.2.0-eval.1",
        config: {},
      },
    ]);
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(FeatureEvalTrigger, { featureKey: "session-lifecycle", targetKind: "message", botId: "b1", threadId: "t-ui" }),
          createElement(FeatureEvalModalHost),
        ),
      );
    });
    expect(container.querySelector('[data-testid="feature-eval-trigger-session-lifecycle-message"]')).not.toBeNull();
  });

  it("opens draggable portal modal, submits redacted feedback, triggers skip/undo, and renders awaiting_fix/stopped cards", async () => {
    setHarnessLocale("en");
    setFeatureEvalAssignments([
      { featureKey: "session-lifecycle", enabled: true, evalMode: true, releaseVersion: "0.2.0-eval.2", config: {} },
    ]);
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(FeatureEvalTrigger, { featureKey: "session-lifecycle", targetKind: "message", botId: "b1", threadId: "t1" }),
          createElement(FeatureEvalModalHost),
        ),
      );
    });
    const trigger = container.querySelector('[data-testid="feature-eval-trigger-session-lifecycle-message"]') as HTMLButtonElement;
    await act(async () => trigger.click());
    const modal = document.body.querySelector('[data-testid="feature-eval-modal"]') as HTMLElement | null;
    expect(modal).not.toBeNull();
    expect(modal?.parentElement).toBe(document.body);

    const previewToggle = document.body.querySelector('[data-testid="eval-preview-toggle"]') as HTMLButtonElement;
    await act(async () => previewToggle.click());
    expect(document.body.querySelector('[data-testid="eval-preview-json"]')?.textContent).toContain("gpt-4.1");

    const badBtn = document.body.querySelector('[data-testid="eval-rating-bad"]') as HTMLButtonElement;
    await act(async () => badBtn.click());
    const tagBtn = document.body.querySelector('[data-testid="eval-tag-eval.tags.wrongClarify"]') as HTMLButtonElement;
    await act(async () => tagBtn.click());
    const submitBtn = document.body.querySelector('[data-testid="eval-submit"]') as HTMLButtonElement;
    await act(async () => submitBtn.click());
    expect(document.body.querySelector('[data-testid="eval-submitted-badge"]')).not.toBeNull();
    resetFeatureEvalModalForTest();

    function MenuHarness() {
      const items = useMessageEvalAction("b1", "t-menu", true);
      return createElement(
        "div",
        null,
        ...items.map((item) =>
          createElement("button", { key: item.key, "data-testid": "menu-eval-item", onClick: item.onSelect }, item.label),
        ),
        createElement(FeatureEvalModalHost),
      );
    }
    await act(async () => root.render(createElement(MenuHarness)));
    const menuItem = container.querySelector('[data-testid="menu-eval-item"]') as HTMLButtonElement;
    await act(async () => menuItem.click());
    expect(document.body.querySelector('[data-testid="feature-eval-modal"]')).not.toBeNull();
    resetFeatureEvalModalForTest();

    setThreadLifecycleSnapshot({
      threadId: "t1",
      phase: "clarifying",
      clarifyingRounds: 1,
      turnsSinceFreshOrCompact: 0,
      isolatedTask: {
        mainThreadId: "t1",
        workerThreadId: "w1",
        brief: "Run check",
        status: "awaiting_fix",
        recentSteps: ["Checked schema"],
        blockerSummary: "Missing staging URL",
        updatedAt: 500,
      },
      autoFresh: {
        threadId: "t1",
        dividerMessageId: "div-1",
        originalUserText: "New topic",
        priorSummary: "Old topic",
        createdAt: 1,
      },
    });
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(ClarifyingBadge, { botId: "b1", threadId: "t1" }),
          createElement(IsolatedTaskCard, { botId: "b1", threadId: "t1" }),
          createElement(AutoFreshActions, { botId: "b1", threadId: "t1", messageId: "div-1" }),
        ),
      );
    });
    expect(container.querySelector('[data-testid="isolated-reply-hint"]')?.textContent).toContain("Missing staging URL");
    const skipBtn = container.querySelector('[data-testid="clarifying-skip-btn"]') as HTMLButtonElement;
    await act(async () => skipBtn.click());
    expect(container.querySelector('[data-testid="clarifying-badge"]')).toBeNull();
    const undoBtn = container.querySelector('[data-testid="auto-fresh-undo-btn"]') as HTMLButtonElement;
    await act(async () => undoBtn.click());
    expect(container.querySelector('[data-testid="auto-fresh-undone"]')).not.toBeNull();
  });

  it("renders verifying, awaiting_acceptance matrix, reverify, and accept-and-close card actions", async () => {
    setHarnessLocale("zh-CN");
    setThreadLifecycleSnapshot({
      threadId: "t-ver",
      phase: "verifying",
      clarifyingRounds: 0,
      turnsSinceFreshOrCompact: 1,
      isolatedTask: {
        mainThreadId: "t-ver",
        workerThreadId: "wv-1",
        brief: "Approval workflow",
        status: "verifying",
        verificationTier: "full_signoff",
        recentSteps: ["write", "File approval.html"],
        updatedAt: 10,
      },
    });
    await act(async () => {
      root.render(createElement(IsolatedTaskCard, { botId: "b1", threadId: "t-ver" }));
    });
    expect(container.textContent).toContain("全链路验收中 · 独立审计");
    expect(container.querySelector('[data-testid="isolated-verify-tier-pill"]')?.textContent).toContain("L2 全链路");

    // Transition to awaiting_acceptance -> auto-expanded matrix + Accept & Re-verify buttons
    await act(async () => {
      setThreadLifecycleSnapshot({
        threadId: "t-ver",
        phase: "awaiting_acceptance",
        clarifyingRounds: 0,
        turnsSinceFreshOrCompact: 1,
        isolatedTask: {
          mainThreadId: "t-ver",
          workerThreadId: "wv-1",
          brief: "Approval workflow",
          status: "awaiting_acceptance",
          verificationTier: "full_signoff",
          verificationReport: {
            tier: "full_signoff",
            verdict: "pass",
            round: 1,
            maxAutoFixRounds: 2,
            auditorProvider: "codex",
            summary: "管理员、员工双角色与 390px 移动端核对通过",
            checks: [
              { id: "artifact", label: "Workspace artifacts", category: "artifact", status: "pass", detail: "approval.html" },
              { id: "viewport", label: "Mobile 390px", category: "viewport", status: "pass", detail: "Responsive CSS" },
            ],
            gaps: [],
            evaluatedAt: 20,
          },
          recentSteps: ["File approval.html"],
          updatedAt: 20,
        },
      });
    });

    expect(container.textContent).toContain("待签收 · 独立验收通过");
    expect(container.querySelector('[data-testid="isolated-checks-count"]')?.textContent).toContain("2/2");
    expect(container.querySelector('[data-testid="isolated-verify-checks"]')?.textContent).toContain(
      "管理员、员工双角色与 390px 移动端核对通过",
    );

    const reverifyBtn = container.querySelector('[data-testid="isolated-reverify-btn"]') as HTMLButtonElement;
    await act(async () => reverifyBtn.click());
    expect(apiFixture.calls.some((c) => c.path.includes("/verify-isolated"))).toBe(true);

    const acceptBtn = container.querySelector('[data-testid="isolated-accept-btn"]') as HTMLButtonElement;
    await act(async () => acceptBtn.click());
    expect(apiFixture.calls.some((c) => c.path.includes("/accept-isolated"))).toBe(true);
    expect(container.textContent).toContain("已完成 · 验收通过");

    // Failed verification renders gaps + reverify button cleanly in awaiting_fix
    await act(async () => {
      setThreadLifecycleSnapshot({
        threadId: "t-ver",
        phase: "awaiting_fix",
        clarifyingRounds: 0,
        turnsSinceFreshOrCompact: 1,
        isolatedTask: {
          mainThreadId: "t-ver",
          workerThreadId: "wv-1",
          brief: "Approval workflow",
          status: "awaiting_fix",
          verificationTier: "full_signoff",
          blockerSummary: "Missing mobile viewport meta",
          verificationReport: {
            tier: "full_signoff",
            verdict: "fail",
            round: 2,
            maxAutoFixRounds: 2,
            auditorProvider: "deterministic",
            summary: "Missing mobile viewport meta",
            checks: [{ id: "viewport", label: "Viewport", category: "viewport", status: "fail", detail: "No viewport tag" }],
            gaps: ["Add <meta name='viewport'>"],
            evaluatedAt: 30,
          },
          recentSteps: [],
          updatedAt: 30,
        },
      });
    });
    expect(container.querySelector('[data-testid="isolated-verify-checks"]')?.textContent).toContain("Add <meta name='viewport'>");
    expect(container.querySelector('[data-testid="isolated-reverify-btn"]')).not.toBeNull();
  });

  it("renders HarnessModelMenuRow default ON, hydrates per-bot state, toggles, rolls back on error, and reacts to SSE", async () => {
    setHarnessLocale("zh");
    apiFixture.stateResponses.set("bot-off", {
      toggles: { enabled: true },
      metrics: {},
      botId: "bot-off",
      botEnabled: false,
    });

    await act(async () => {
      root.render(createElement(HarnessModelMenuRow, { botId: "bot-off", threadId: "t-off" }));
    });
    const toggle = container.querySelector('[data-harness-toggle]') as HTMLButtonElement;
    expect(toggle.textContent).toContain("智能编排");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(apiFixture.calls.some((c) => c.path === "/api/ext/session-lifecycle/state?threadId=t-off&botId=bot-off")).toBe(true);

    // Toggle back ON for bot-off
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(apiFixture.calls.at(-1)).toMatchObject({
      path: "/api/ext/session-lifecycle/toggle?botId=bot-off&threadId=t-off",
      body: { botId: "bot-off", threadId: "t-off", enabled: true },
    });

    // Error triggers clean rollback
    apiFixture.toggleError = true;
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    apiFixture.toggleError = false;

    // Runtime SSE event updates UI reactively, and local helper updates without leaking across bots
    await act(async () => {
      applyLifecycleRuntimeEvent({ type: "lifecycle.bot_toggle", threadId: "t-off", botId: "bot-off", botEnabled: false });
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      setBotLifecycleEnabledLocal("bot-on", true);
      root.render(createElement(HarnessModelMenuRow, { botId: "bot-on", threadId: "t-on", variant: "full" }));
    });
    expect(container.querySelector('[data-harness-full-row]')).not.toBeNull();
    expect(container.querySelector('[data-harness-toggle]')?.getAttribute("aria-checked")).toBe("true");
  });

  it("groups feature eval quickTags by rating, prunes mismatched tags on rating change, and preserves legacy flat fallback", async () => {
    setHarnessLocale("en");
    setFeatureEvalAssignments([
      { featureKey: "session-lifecycle", enabled: true, evalMode: true, releaseVersion: "0.2.0-eval.3", config: {} },
    ]);
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(FeatureEvalTrigger, { featureKey: "session-lifecycle", targetKind: "isolated_task", botId: "b1", threadId: "t-tags" }),
          createElement(FeatureEvalModalHost),
        ),
      );
    });
    const trigger = container.querySelector('[data-testid="feature-eval-trigger-session-lifecycle-isolated_task"]') as HTMLButtonElement;
    await act(async () => trigger.click());

    // 1. Default rating is "good": shows positive tags, hides defect & suggestion-only tags
    expect(document.body.querySelector('[data-testid="eval-rating-good"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.great"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.goodRoute"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.goodIsolated"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.wrongClarify"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.resumeFailed"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.wrongIsolated"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.suggestRouting"]')).toBeNull();

    // 2. Select good tag, switch to "bad": good tag is pruned and hidden; defect tags appear
    await act(async () => (document.body.querySelector('[data-testid="eval-tag-eval.tags.great"]') as HTMLButtonElement).click());
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.great"]')?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => (document.body.querySelector('[data-testid="eval-rating-bad"]') as HTMLButtonElement).click());
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.great"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.wrongClarify"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.resumeFailed"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.wrongIsolated"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.overthinking"]')).not.toBeNull();

    // 3. Select both bad-only ("wrongClarify") and shared ("overthinking") tags, then switch to "suggestion"
    await act(async () => (document.body.querySelector('[data-testid="eval-tag-eval.tags.wrongClarify"]') as HTMLButtonElement).click());
    await act(async () => (document.body.querySelector('[data-testid="eval-tag-eval.tags.overthinking"]') as HTMLButtonElement).click());
    await act(async () => (document.body.querySelector('[data-testid="eval-rating-suggestion"]') as HTMLButtonElement).click());
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.wrongClarify"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.overthinking"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.suggestRouting"]')).not.toBeNull();

    // 4. Select suggestion tag & submit: only valid suggestion + shared tags are submitted
    await act(async () => (document.body.querySelector('[data-testid="eval-tag-eval.tags.suggestRouting"]') as HTMLButtonElement).click());
    await act(async () => (document.body.querySelector('[data-testid="eval-submit"]') as HTMLButtonElement).click());
    expect(apiFixture.calls.at(-1)).toMatchObject({
      path: "/api/ext/feature-eval/feedback?threadId=t-tags",
      body: {
        featureKey: "session-lifecycle",
        rating: "suggestion",
        quickTags: ["eval.tags.overthinking", "eval.tags.suggestRouting"],
      },
    });
    resetFeatureEvalModalForTest();

    // 5. Legacy registration without quickTagsByRating falls back to flat quickTags across all ratings
    const legacyReg = {
      featureKey: "legacy-eval-demo",
      quickTags: ["eval.tags.great", "eval.tags.tooSlow"],
      collectContext: () => ({}),
    };
    registerFeatureEval(legacyReg);
    expect(resolveFeatureEvalQuickTags(legacyReg, "good")).toEqual(["eval.tags.great", "eval.tags.tooSlow"]);
    expect(resolveFeatureEvalQuickTags(legacyReg, "bad")).toEqual(["eval.tags.great", "eval.tags.tooSlow"]);
    expect(resolveFeatureEvalQuickTags(legacyReg, "suggestion")).toEqual(["eval.tags.great", "eval.tags.tooSlow"]);

    setFeatureEvalAssignments([
      { featureKey: "legacy-eval-demo", enabled: true, evalMode: true, releaseVersion: "0.1.0", config: {} },
    ]);
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(FeatureEvalTrigger, { featureKey: "legacy-eval-demo", targetKind: "message", botId: "b1", threadId: "t-legacy" }),
          createElement(FeatureEvalModalHost),
        ),
      );
    });
    await act(async () =>
      (container.querySelector('[data-testid="feature-eval-trigger-legacy-eval-demo-message"]') as HTMLButtonElement).click(),
    );
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.great"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.tooSlow"]')).not.toBeNull();
    await act(async () => (document.body.querySelector('[data-testid="eval-tag-eval.tags.great"]') as HTMLButtonElement).click());
    await act(async () => (document.body.querySelector('[data-testid="eval-rating-bad"]') as HTMLButtonElement).click());
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.great"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(document.body.querySelector('[data-testid="eval-tag-eval.tags.tooSlow"]')).not.toBeNull();
  });

  it("renders ReplyExecutionBadge only for managed/auto/failover turns, expands details, triggers read-only retry, and forwards message trace in eval preview & submit", async () => {
    setHarnessLocale("en");

    // 1. Unmanaged + manual selection yields zero UI noise
    const manualExec: ExecutionTraceSummary = {
      model: "model-manual",
      selectionSource: "user",
      readOnlyRetryable: false,
    };
    await act(async () => {
      root.render(createElement(ReplyExecutionBadge, { execution: manualExec, managedRoutingEnabled: false }));
    });
    expect(container.querySelector('[data-testid="reply-execution-badge"]')).toBeNull();

    // 2. Managed / harness turn renders collapsed single-line label; duplicate channels append sanitized channelLabel
    const managedExec: ExecutionTraceSummary = {
      model: "model-balanced",
      channelLabel: "PoolA (alice@example.com)",
      routeKey: "inst-a::model-balanced",
      decisionId: "dec_ui_1",
      selectionSource: "harness",
      ttftMs: 320,
      durationMs: 2_450,
      inputTokens: 1_200,
      outputTokens: 310,
      cachedInputTokens: 800,
      reason: "Balanced fit via PoolA · alice@example.com",
      readOnlyRetryable: true,
    };

    await act(async () => {
      root.render(
        createElement(ReplyExecutionBadge, {
          execution: managedExec,
          managedRoutingEnabled: true,
          hasDuplicateModelChannels: false,
        }),
      );
    });
    const singleChannelToggle = container.querySelector('[data-testid="reply-execution-toggle"]') as HTMLButtonElement;
    expect(singleChannelToggle.textContent).toBe("model-balanced");

    await act(async () => {
      root.render(
        createElement(ReplyExecutionBadge, {
          execution: managedExec,
          managedRoutingEnabled: true,
        }),
      );
    });
    const dupToggle = container.querySelector('[data-testid="reply-execution-toggle"]') as HTMLButtonElement;
    expect(dupToggle.textContent).toBe("model-balanced · PoolA");
    expect(dupToggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-testid="reply-execution-details"]')).toBeNull();

    await act(async () => dupToggle.click());
    expect(dupToggle.getAttribute("aria-expanded")).toBe("true");
    const details = container.querySelector('[data-testid="reply-execution-details"]') as HTMLElement;
    expect(details.textContent).toContain("Auto-routed");
    expect(details.textContent).toContain("2.45 s");
    expect(details.textContent).toContain("320 ms");
    expect(details.textContent).toContain("1,200 in");
    expect(details.textContent).toContain("310 out");
    expect(details.textContent).toContain("800 cached");
    expect(details.textContent).toContain("Balanced fit via PoolA");
    expect(details.textContent).not.toContain("alice@example.com");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector('[data-testid="reply-execution-details"]')).toBeNull();

    // 2b. Minimal execution with zero details never renders an empty <dl>, and hiding resets open state
    await act(async () => {
      root.render(
        createElement(ReplyExecutionBadge, {
          execution: { model: "model-minimal" },
          managedRoutingEnabled: true,
        }),
      );
    });
    const minToggle = container.querySelector('[data-testid="reply-execution-toggle"]') as HTMLButtonElement;
    await act(async () => minToggle.click());
    const minDetails = container.querySelector('[data-testid="reply-execution-details"]') as HTMLElement | null;
    expect(minDetails).not.toBeNull();
    expect(minDetails?.querySelector("dl")).toBeNull();

    await act(async () => {
      root.render(
        createElement(ReplyExecutionBadge, {
          execution: { model: "model-minimal" },
          managedRoutingEnabled: false,
        }),
      );
    });
    expect(container.querySelector('[data-testid="reply-execution-badge"]')).toBeNull();

    await act(async () => {
      root.render(
        createElement(ReplyExecutionBadge, {
          execution: { model: "model-minimal" },
          managedRoutingEnabled: true,
        }),
      );
    });
    const reopenedToggle = container.querySelector('[data-testid="reply-execution-toggle"]') as HTMLButtonElement;
    expect(reopenedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-testid="reply-execution-details"]')).toBeNull();

    // 3. useReadOnlyRetryAction enforces !busy && readOnlyRetryable === true and submits via retryWithModel
    //    and useMessageEvalAction + FeatureEvalTrigger forward messageId, decisionId, and execution on preview & submit
    setFeatureEvalAssignments([
      { featureKey: "session-lifecycle", enabled: true, evalMode: true, releaseVersion: "0.3.0", config: {} },
    ]);

    function MessageActionProbe({ busy, execution }: { busy: boolean; execution: ExecutionTraceSummary }) {
      const retryItems = useReadOnlyRetryAction({
        botId: "b1",
        threadId: "t-msg",
        messageId: "msg-ro-1",
        execution,
        busy,
        onRequestRetry: async (ctx) => {
          await ctx.submit({ instanceId: "inst-b", model: "model-flagship", effort: "high" }, "inst-b::model-flagship");
        },
      });
      const evalItems = useMessageEvalAction("b1", "t-msg", true, {
        messageId: "msg-ro-1",
        execution,
      });
      return createElement(
        "div",
        null,
        ...retryItems.map((item) =>
          createElement("button", { key: item.key, "data-testid": "probe-retry-btn", onClick: item.onSelect }, item.label),
        ),
        ...evalItems.map((item) =>
          createElement("button", { key: item.key, "data-testid": "probe-eval-btn", onClick: item.onSelect }, item.label),
        ),
        createElement(FeatureEvalTrigger, {
          featureKey: "session-lifecycle",
          targetKind: "message",
          botId: "b1",
          threadId: "t-msg",
          messageId: "msg-trig-2",
          decisionId: "dec_trig_2",
          execution: manualExec,
        }),
        createElement(FeatureEvalModalHost),
      );
    }

    await act(async () => {
      root.render(createElement(MessageActionProbe, { busy: true, execution: managedExec }));
    });
    expect(container.querySelector('[data-testid="probe-retry-btn"]')).toBeNull();

    await act(async () => {
      root.render(createElement(MessageActionProbe, { busy: false, execution: manualExec }));
    });
    expect(container.querySelector('[data-testid="probe-retry-btn"]')).toBeNull();

    await act(async () => {
      root.render(createElement(MessageActionProbe, { busy: false, execution: managedExec }));
    });
    const retryBtn = container.querySelector('[data-testid="probe-retry-btn"]') as HTMLButtonElement;
    expect(retryBtn.textContent).toBe("Retry with another model");
    await act(async () => retryBtn.click());
    expect(apiFixture.calls.at(-1)).toEqual({
      path: "/api/ext/session-lifecycle/retry-with-model?threadId=t-msg",
      body: {
        botId: "b1",
        threadId: "t-msg",
        messageId: "msg-ro-1",
        modelSelection: { instanceId: "inst-b", model: "model-flagship", effort: "high" },
        routeKey: "inst-b::model-flagship",
      },
    });

    const evalBtn = container.querySelector('[data-testid="probe-eval-btn"]') as HTMLButtonElement;
    await act(async () => evalBtn.click());
    await act(async () => (document.body.querySelector('[data-testid="eval-preview-toggle"]') as HTMLButtonElement).click());
    expect(apiFixture.calls.at(-1)).toMatchObject({
      path: "/api/ext/feature-eval/feedback?threadId=t-msg",
      body: {
        previewOnly: true,
        messageId: "msg-ro-1",
        decisionId: "dec_ui_1",
        execution: managedExec,
      },
    });

    await act(async () => (document.body.querySelector('[data-testid="eval-submit"]') as HTMLButtonElement).click());
    expect(apiFixture.calls.at(-1)).toMatchObject({
      path: "/api/ext/feature-eval/feedback?threadId=t-msg",
      body: {
        messageId: "msg-ro-1",
        decisionId: "dec_ui_1",
        execution: managedExec,
      },
    });
    resetFeatureEvalModalForTest();

    // FeatureEvalTrigger also forwards messageId, decisionId, and execution
    const trigBtn = container.querySelector('[data-testid="feature-eval-trigger-session-lifecycle-message"]') as HTMLButtonElement;
    await act(async () => trigBtn.click());
    await act(async () => (document.body.querySelector('[data-testid="eval-submit"]') as HTMLButtonElement).click());
    expect(apiFixture.calls.at(-1)).toMatchObject({
      path: "/api/ext/feature-eval/feedback?threadId=t-msg",
      body: {
        messageId: "msg-trig-2",
        decisionId: "dec_trig_2",
        execution: manualExec,
      },
    });
  });

  it("renders group routing inheritance, bot override reset, cache invalidation, GroupManagedRoutingControl & LocalUsageSummaryRow", async () => {
    setHarnessLocale("zh-Hans");
    apiFixture.stateResponses.set("bot-dept-1", {
      toggles: { enabled: true },
      metrics: {},
      botId: "bot-dept-1",
      botEnabled: true,
      botOverride: null,
      managedRouting: {
        managed: true,
        strategy: "quality",
        source: "department",
        overridden: false,
        groupManaged: true,
        groupStrategy: "quality",
      },
    });

    await act(async () => {
      root.render(createElement(HarnessModelMenuRow, { botId: "bot-dept-1", threadId: "t-dept-1" }));
    });
    expect(container.querySelector('[data-testid="harness-routing-inheritance"]')?.textContent).toBe("跟随部门 · 质量优先");
    expect(container.querySelector('[data-testid="harness-reset-to-group"]')).toBeNull();

    // Update mock server response and bust 30s client TTL via invalidateLifecycleBotCache
    apiFixture.stateResponses.set("bot-dept-1", {
      toggles: { enabled: true },
      metrics: {},
      botId: "bot-dept-1",
      botEnabled: false,
      botOverride: false,
      managedRouting: {
        managed: false,
        strategy: "balanced",
        source: "off",
        overridden: true,
        groupManaged: true,
        groupStrategy: "quality",
      },
    });
    await act(async () => {
      invalidateLifecycleBotCache("bot-dept-1");
    });
    expect(container.querySelector('[data-testid="harness-routing-overridden"]')?.textContent).toBe("已单独覆盖");
    const resetBtn = container.querySelector('[data-testid="harness-reset-to-group"]') as HTMLButtonElement;
    expect(resetBtn.textContent).toBe("恢复跟随部门");

    await act(async () => {
      resetBtn.click();
    });
    expect(apiFixture.calls.at(-1)).toMatchObject({
      path: "/api/ext/session-lifecycle/toggle?botId=bot-dept-1&threadId=t-dept-1",
      body: { botId: "bot-dept-1", threadId: "t-dept-1", clearOverride: true },
    });
    expect(container.querySelector('[data-testid="harness-routing-inheritance"]')?.textContent).toBe("跟随部门 · 质量优先");

    // Controlled GroupManagedRoutingControl hides picker when OFF and emits strategy changes when ON
    const groupChanges: Array<{ enabled: boolean; strategy?: string }> = [];
    await act(async () => {
      root.render(
        createElement(GroupManagedRoutingControl, {
          value: { enabled: false, strategy: "balanced" },
          onChange: (next) => groupChanges.push(next),
        }),
      );
    });
    expect(container.querySelector('[data-testid="group-routing-strategy-picker"]')).toBeNull();
    await act(async () => {
      (container.querySelector('[data-testid="group-managed-routing-toggle"]') as HTMLButtonElement).click();
    });
    expect(groupChanges.at(-1)).toEqual({ enabled: true, strategy: "balanced" });

    await act(async () => {
      root.render(
        createElement(GroupManagedRoutingControl, {
          value: { enabled: true, strategy: "balanced" },
          onChange: (next) => groupChanges.push(next),
        }),
      );
    });
    await act(async () => {
      (container.querySelector('[data-testid="group-routing-strategy-speed"]') as HTMLButtonElement).click();
    });
    expect(groupChanges.at(-1)).toEqual({ enabled: true, strategy: "speed" });

    // LocalUsageSummaryRow renders safe external link even when snapshot is null, and rejects unsafe URLs
    setHarnessLocale("en");
    await act(async () => {
      root.render(
        createElement(LocalUsageSummaryRow, {
          snapshot: null,
          externalUsageUrl: "https://provider.example.com/usage",
        }),
      );
    });
    const link = container.querySelector('[data-testid="local-usage-external-link"]') as HTMLAnchorElement;
    expect(link.href).toBe("https://provider.example.com/usage");
    expect(link.textContent).toBe("Open provider usage page");

    await act(async () => {
      root.render(
        createElement(LocalUsageSummaryRow, {
          snapshot: null,
          externalUsageUrl: "javascript:alert(1)",
        }),
      );
    });
    expect(container.querySelector('[data-testid="local-usage-summary-row"]')).toBeNull();
    expect(formatCooldownDuration(45_000)).toBe("45s");
    expect(formatCooldownDuration(4_500_000)).toBe("1h 15m");
  });

  it("isolates per-bot cache invalidation races, guards optimistic override, and hides expired cooldown badges", async () => {
    setHarnessLocale("en");

    // 1. Expired explicit retryAfterAt hides cooldown badge while unknown recovery still renders it
    const expiredSnap = {
      instanceId: "inst-cool",
      collectedAt: 1_000,
      windows: {
        fiveHour: { turnCount: 1, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, rateLimitHits: 1, lastCallAt: 1_000 },
        twentyFourHour: { turnCount: 1, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, rateLimitHits: 1, lastCallAt: 1_000 },
      },
      cooldown: {
        active: true,
        status: "cooling_down" as const,
        limitedAt: 1_000,
        retryAfterAt: 5_000,
        remainingMs: 4_000,
        confidence: "provider_header" as const,
        consecutiveHits: 1,
      },
    };
    await act(async () => {
      root.render(createElement(LocalUsageSummaryRow, { snapshot: expiredSnap, now: 5_000 }));
    });
    expect(container.querySelector('[data-testid="local-usage-cooldown"]')).toBeNull();

    await act(async () => {
      root.render(
        createElement(LocalUsageSummaryRow, {
          snapshot: { ...expiredSnap, cooldown: { ...expiredSnap.cooldown, retryAfterAt: null, remainingMs: null, confidence: "unknown" } },
          now: 5_000,
        }),
      );
    });
    expect(container.querySelector('[data-testid="local-usage-cooldown"]')).not.toBeNull();

    // 2. Per-bot cache invalidation isolates unrelated in-flight hydrations and blocks stale thread hydration writes
    const resolvers = new Map<string, (val: unknown) => void>();
    configureHarnessUi({
      api: vi.fn((path: string) => new Promise((resolve) => resolvers.set(path, resolve))) as never,
    });
    const pBotA = hydrateBotLifecycleEnabled("bot-a", undefined, true);
    const pBotB = hydrateBotLifecycleEnabled("bot-b", undefined, true);
    const pThread = hydrateThreadLifecycle("th-race", true);
    invalidateLifecycleBotCache("bot-a");

    resolvers.get("/api/ext/session-lifecycle/state?botId=bot-a")?.({
      toggles: { enabled: true },
      botId: "bot-a",
      botEnabled: false,
      managedRouting: { managed: false, strategy: "balanced", source: "off", overridden: false },
    });
    resolvers.get("/api/ext/session-lifecycle/state?botId=bot-b")?.({
      toggles: { enabled: true },
      botId: "bot-b",
      botEnabled: true,
      managedRouting: { managed: true, strategy: "speed", source: "department", overridden: false, groupManaged: true, groupStrategy: "speed" },
    });
    resolvers.get("/api/ext/session-lifecycle/state?threadId=th-race")?.({
      toggles: { enabled: true },
      botId: "bot-a",
      botEnabled: false,
      managedRouting: { managed: false, strategy: "balanced", source: "off", overridden: false },
    });
    await act(async () => {
      await Promise.all([pBotA, pBotB, pThread]);
    });
    expect(getBotManagedRouting("bot-a")).toBeNull();
    expect(getBotManagedRouting("bot-b")?.strategy).toBe("speed");

    // 3. Optimistic toggle with unconfigured group (groupManaged === undefined) keeps overridden=false on disable
    const pUnconf = hydrateBotLifecycleEnabled("bot-unconf", undefined, true);
    resolvers.get("/api/ext/session-lifecycle/state?botId=bot-unconf")?.({
      toggles: { enabled: true },
      botId: "bot-unconf",
      botEnabled: true,
      botOverride: null,
      managedRouting: { managed: true, strategy: "balanced", source: "bot", overridden: false },
    });
    await pUnconf;
    const togglePromise = toggleBotLifecycleEnabled("bot-unconf", false);
    expect(getBotManagedRouting("bot-unconf")?.overridden).toBe(false);
    resolvers.get("/api/ext/session-lifecycle/toggle?botId=bot-unconf")?.({
      toggles: { enabled: true },
      botId: "bot-unconf",
      botEnabled: false,
      botOverride: false,
    });
    await togglePromise;
  });

  it("renders Auto menu row with inline strategy picker, persists strategy via toggle route, and computes immediate Auto trigger prefix", async () => {
    setHarnessLocale("zh-Hans");
    const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
    configureHarnessUi({
      api: vi.fn(async (path: string, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        calls.push({ path, body });
        if (path.startsWith("/api/ext/session-lifecycle/state")) {
          return {
            toggles: { enabled: true },
            botId: "bot-auto",
            botEnabled: true,
            botOverride: null,
            botStrategy: null,
            managedRouting: {
              managed: true,
              strategy: "balanced",
              source: "department",
              overridden: false,
              groupManaged: true,
              groupStrategy: "balanced",
            },
          };
        }
        return {
          toggles: { enabled: true },
          botId: "bot-auto",
          botEnabled: body?.enabled ?? true,
          botOverride: body?.enabled ?? null,
          botStrategy: body?.strategy ?? "quality",
          managedRouting: {
            managed: body?.enabled ?? true,
            strategy: (body?.strategy as string) ?? "quality",
            source: "bot",
            overridden: true,
            groupManaged: true,
            groupStrategy: "balanced",
          },
        };
      }) as never,
    });

    await act(async () => {
      root.render(createElement(HarnessModelMenuRow, { botId: "bot-auto", threadId: "th-auto", variant: "full", position: "top" }));
    });
    const toggle = container.querySelector("[data-harness-toggle]") as HTMLButtonElement;
    expect(toggle.textContent).toContain("Auto");
    expect(toggle.textContent).toContain("智能编排");
    expect(container.querySelector("[data-harness-full-row]")?.className).toContain("border-b-[0.5px]");

    const strategyFieldset = container.querySelector("fieldset[data-harness-strategy-picker]");
    expect(strategyFieldset).not.toBeNull();
    const qualityBtn = container.querySelector('[data-harness-strategy="quality"]') as HTMLButtonElement;
    expect(qualityBtn).not.toBeNull();
    expect(qualityBtn.getAttribute("tabindex")).toBeNull();
    expect(qualityBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      qualityBtn.click();
    });
    const stratCall = calls.find((c) => c.path.includes("/toggle") && c.body?.strategy === "quality");
    expect(stratCall?.body).toMatchObject({ botId: "bot-auto", threadId: "th-auto", strategy: "quality" });
    expect((container.querySelector('[data-harness-strategy="quality"]') as HTMLButtonElement).getAttribute("aria-pressed")).toBe("true");

    // Clearing strategy back to null resets optimistic overridden/source and guards against stale in-flight hydrate.
    let resolveStaleHydrate!: (value: unknown) => void;
    const staleHydratePromise = new Promise((resolve) => {
      resolveStaleHydrate = resolve;
    });
    configureHarnessUi({
      api: (async (path: string) => {
        if (path.includes("/state")) return staleHydratePromise;
        return {
          toggles: { enabled: true },
          botId: "bot-auto",
          botEnabled: true,
          botOverride: null,
          botStrategy: null,
          managedRouting: {
            managed: true,
            strategy: "balanced",
            source: "department",
            overridden: false,
            groupManaged: true,
            groupStrategy: "balanced",
          },
        };
      }) as never,
    });
    const hydrateTask = hydrateBotLifecycleEnabled("bot-auto", "th-auto", true);
    const clearPromise = updateBotLifecycleStrategy("bot-auto", null, "th-auto");
    expect(getBotManagedRouting("bot-auto")).toMatchObject({
      strategy: "balanced",
      source: "department",
      overridden: false,
    });
    resolveStaleHydrate({
      toggles: { enabled: true },
      botId: "bot-auto",
      botEnabled: true,
      botOverride: null,
      botStrategy: "quality",
      managedRouting: {
        managed: true,
        strategy: "quality",
        source: "bot",
        overridden: true,
        groupManaged: true,
        groupStrategy: "balanced",
      },
    });
    await hydrateTask;
    await clearPromise;
    expect(getBotManagedRouting("bot-auto")).toMatchObject({
      strategy: "balanced",
      source: "department",
      overridden: false,
    });

    // Immediate Auto trigger prefix helper: user-pinned threads never show Auto; managed/harness/failover unify on "Auto".
    expect(resolveModelTriggerAutoPrefix({ managedEnabled: true })).toBe("Auto");
    expect(resolveModelTriggerAutoPrefix({ managedEnabled: true, selectionSource: "user" })).toBeUndefined();
    expect(resolveModelTriggerAutoPrefix({ managedEnabled: true, setsBotModel: true })).toBeUndefined();
    expect(resolveModelTriggerAutoPrefix({ managedEnabled: false, selectionSource: "harness" })).toBe("Auto");
    expect(resolveModelTriggerAutoPrefix({ managedEnabled: false, selectionSource: "failover" })).toBe("Auto");
    expect(resolveModelTriggerAutoPrefix({ managedEnabled: false, selectionSource: "user" })).toBeUndefined();

    // W2A-P2-5: 404/503 hydration failure with no cached state marks bot unavailable (enabled=false); 200 restores cleanly.
    configureHarnessUi({
      api: (async () => {
        throw new Error("HTTP 404 Not Found");
      }) as never,
    });
    await hydrateBotLifecycleEnabled("bot-legacy-404", "th-legacy-404", true);
    expect(getBotLifecycleEnabled("bot-legacy-404")).toBe(false);

    configureHarnessUi({
      api: (async () => ({
        toggles: { enabled: true },
        botId: "bot-legacy-404",
        botEnabled: true,
        botOverride: null,
        botStrategy: null,
      })) as never,
    });
    await hydrateBotLifecycleEnabled("bot-legacy-404", "th-legacy-404", true);
    expect(getBotLifecycleEnabled("bot-legacy-404")).toBe(true);
  });
});
