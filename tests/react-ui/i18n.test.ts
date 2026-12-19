// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activeLifecycleLocale,
  AutoFreshActions,
  ClarifyingBadge,
  configureHarnessUi,
  FeatureEvalModalHost,
  formatIsolatedStep,
  GroupManagedRoutingControl,
  HarnessModelMenuRow,
  IsolatedTaskCard,
  LIFECYCLE_LOCALE_PACKS,
  LocalUsageSummaryRow,
  normalizeLifecycleLocale,
  ReplyExecutionBadge,
  resetFeatureEvalModalForTest,
  resetFeatureEvalRegistryForTest,
  resetHarnessUiForTest,
  resetLifecycleClientStateForTest,
  setFeatureEvalAssignments,
  setHarnessLocale,
  setThreadLifecycleSnapshot,
  SUPPORTED_LIFECYCLE_LOCALES,
  tLifecycle,
  useReadOnlyRetryAction,
  type LifecycleLocale,
  type LifecycleLocaleKey,
} from "../../packages/react-ui";

const REACT_UI_DIR = path.resolve(import.meta.dirname, "../../packages/react-ui");
const LOCALES_DIR = path.join(REACT_UI_DIR, "locales");

// Characters that have distinct Traditional counterparts and must not leak into zh-Hant.
const SIMPLIFIED_ONLY_RE =
  /[这为说读规划过执续动检验实签补闭开进细节复项响设独审确辑档测变网应运报馈记错缩啰浅畅优机编统压遗误会话请点选评议刚处态视资链暂洁净弃调试仅录败]/;

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
}

function readLocaleFile(name: string): Record<string, string> {
  return JSON.parse(readFileSync(path.join(LOCALES_DIR, `${name}.json`), "utf8")) as Record<string, string>;
}

function collectReferencedUiKeys(): Set<string> {
  const referenced = new Set<string>();
  const sourceFiles = readdirSync(REACT_UI_DIR).filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"));
  for (const fileName of sourceFiles) {
    const src = readFileSync(path.join(REACT_UI_DIR, fileName), "utf8");
    for (const match of src.matchAll(/\btLifecycle\(\s*"([^"]+)"/g)) {
      referenced.add(match[1]!);
    }
    for (const match of src.matchAll(/"(eval\.tags\.[^"]+)"/g)) {
      referenced.add(match[1]!);
    }
  }
  return referenced;
}

function assertLocaleEntryParity(key: string, diskPacks: Record<LifecycleLocale, Record<string, string>>): void {
  const enVal = diskPacks.en[key]!;
  const hansVal = diskPacks["zh-Hans"][key]!;
  const hantVal = diskPacks["zh-Hant"][key]!;

  expect(enVal.trim().length, `en empty at ${key}`).toBeGreaterThan(0);
  expect(hansVal.trim().length, `zh-Hans empty at ${key}`).toBeGreaterThan(0);
  expect(hantVal.trim().length, `zh-Hant empty at ${key}`).toBeGreaterThan(0);

  // Zero English fallback in Chinese packs.
  expect(hansVal, `zh-Hans fell back to en at ${key}`).not.toBe(enVal);
  expect(hantVal, `zh-Hant fell back to en at ${key}`).not.toBe(enVal);

  // Zero Simplified-only characters in Traditional Chinese pack.
  expect(SIMPLIFIED_ONLY_RE.test(hantVal), `zh-Hant contains Simplified char at ${key}: ${hantVal}`).toBe(false);

  // Placeholder parity across all 3 locales.
  const enPlaceholders = extractPlaceholders(enVal);
  expect(extractPlaceholders(hansVal), `zh-Hans placeholder mismatch at ${key}`).toEqual(enPlaceholders);
  expect(extractPlaceholders(hantVal), `zh-Hant placeholder mismatch at ${key}`).toEqual(enPlaceholders);
}

function expectSelectorsContain(rootEl: ParentNode, checks: ReadonlyArray<readonly [string, string]>): void {
  for (const [selector, expectedText] of checks) {
    expect(rootEl.querySelector(selector)?.textContent, `${selector} -> ${expectedText}`).toContain(expectedText);
  }
}

function LifecycleI18nSurface({ botId, threadId, messageId }: { botId: string; threadId: string; messageId: string }) {
  const retryItems = useReadOnlyRetryAction({
    botId,
    threadId,
    messageId,
    execution: { model: "gpt-4.1", selectionSource: "harness", readOnlyRetryable: true },
    onRequestRetry: () => {},
  });
  return createElement(
    "section",
    null,
    createElement(HarnessModelMenuRow, { botId, threadId }),
    createElement(GroupManagedRoutingControl, {
      value: { enabled: true, strategy: "quality" },
      onChange: () => {},
    }),
    createElement(LocalUsageSummaryRow, {
      externalUsageUrl: "https://provider.example.com/usage",
      now: 1_800_000_000_000,
      snapshot: {
        instanceId: "inst-demo",
        collectedAt: 1_800_000_000_000,
        windows: {
          fiveHour: {
            turnCount: 3,
            inputTokens: 400,
            outputTokens: 120,
            cachedInputTokens: 50,
            rateLimitHits: 1,
            lastCallAt: 1_799_999_990_000,
          },
          twentyFourHour: {
            turnCount: 8,
            inputTokens: 1_200,
            outputTokens: 320,
            cachedInputTokens: 100,
            rateLimitHits: 1,
            lastCallAt: 1_799_999_990_000,
          },
        },
        cooldown: {
          active: true,
          status: "cooling_down",
          limitedAt: 1_799_999_990_000,
          retryAfterAt: 1_800_000_120_000,
          remainingMs: 120_000,
          confidence: "estimated",
          consecutiveHits: 2,
        },
      },
    }),
    createElement(ClarifyingBadge, { botId, threadId }),
    createElement(IsolatedTaskCard, { botId, threadId }),
    createElement(AutoFreshActions, { botId, threadId, messageId }),
    createElement(ReplyExecutionBadge, {
      managedRoutingEnabled: true,
      execution: {
        model: "gpt-4.1",
        channelLabel: "ChannelA",
        selectionSource: "harness",
        durationMs: 1_200,
        ttftMs: 250,
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 20,
        reason: "Fast & crisp",
      },
    }),
    ...retryItems.map((item) =>
      createElement("span", { key: item.key, "data-testid": "retry-menu-label" }, item.label),
    ),
    createElement(FeatureEvalModalHost),
  );
}

function createLocaleHostMount(initialLocale: string) {
  let hostLocale = initialLocale;
  const listeners = new Set<() => void>();
  resetHarnessUiForTest();
  configureHarnessUi({
    api: vi.fn(async (reqPath: string) =>
      reqPath.startsWith("/api/ext/session-lifecycle/state")
        ? { toggles: { enabled: true }, metrics: {}, botId: "b1", botEnabled: true }
        : {},
    ) as never,
    activeLocale: () => hostLocale,
    subscribeLocale: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  return {
    container,
    async render(node: ReactNode) {
      await act(async () => {
        root.render(node);
      });
    },
    async switchLocale(next: string) {
      hostLocale = next;
      await act(async () => {
        for (const cb of listeners) cb();
      });
    },
    async dispose() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function buildI18nSnapshot(options: {
  threadId: string;
  dividerMessageId: string;
  deciderModel: string;
  routeModel: string;
}) {
  const { threadId, dividerMessageId, deciderModel, routeModel } = options;
  const checks = [
    { category: "artifact" as const, id: "artifact", label: "Workspace artifacts", status: "pass" as const },
    { category: "syntax" as const, id: "syntax", label: "Syntax", status: "pass" as const },
  ];
  const verificationReport = {
    auditorProvider: "deterministic_fallback",
    checks,
    evaluatedAt: 2,
    gaps: [] as string[],
    maxAutoFixRounds: 2,
    round: 1,
    summary: "Deterministic fallback",
    tier: "full_signoff" as const,
    verdict: "pass" as const,
  };
  const autoRoute = {
    applied: true,
    difficulty: "complex" as const,
    difficultyP: 0.85,
    reason: "intra_thread_effort:complex->low",
    scope: "intra_thread_effort" as const,
    targetEffort: "low" as const,
    targetModel: routeModel,
  };
  const lastDecision = {
    action: "enter_clarifying" as const,
    at: 1,
    autoRoute,
    clarityP: 0.9,
    intentClarity: "ambiguous_needs_plan" as const,
    latencyMs: 120,
    layer: "layer1a_edge" as const,
    model: deciderModel,
    provider: "workersai",
    topicShiftP: 0.1,
  };
  const isolatedTask = {
    brief: "Verify i18n",
    cascadeHops: 1,
    cascadedFromTier: "balanced" as const,
    mainThreadId: threadId,
    recentSteps: ["File app.tsx"],
    routeTier: "flagship",
    status: "awaiting_acceptance" as const,
    updatedAt: 2,
    verificationReport,
    verificationTier: "full_signoff" as const,
    workerThreadId: "w-hant",
  };
  const autoFresh = {
    createdAt: 3,
    dividerMessageId,
    originalUserText: "New task",
    priorSummary: "Old task",
    threadId,
  };

  return {
    autoFresh,
    clarifyingRounds: 1,
    isolatedTask,
    lastDecision,
    phase: "clarifying" as const,
    threadId,
    turnsSinceFreshOrCompact: 1,
  };
}

describe("react-ui i18n & Tier-1 locale alignment", () => {
  afterEach(() => {
    resetLifecycleClientStateForTest();
    resetFeatureEvalRegistryForTest();
    resetFeatureEvalModalForTest();
    resetHarnessUiForTest();
  });

  it("maintains 100% key, placeholder, and translation completeness across en, zh-Hans, and zh-Hant", () => {
    expect(SUPPORTED_LIFECYCLE_LOCALES).toEqual(["en", "zh-Hans", "zh-Hant"]);
    expect(Object.keys(LIFECYCLE_LOCALE_PACKS)).toEqual(["en", "zh-Hans", "zh-Hant"]);
    expect(existsSync(path.join(LOCALES_DIR, "zh.json"))).toBe(false);

    const diskPacks: Record<LifecycleLocale, Record<string, string>> = {
      en: readLocaleFile("en"),
      "zh-Hans": readLocaleFile("zh-Hans"),
      "zh-Hant": readLocaleFile("zh-Hant"),
    };

    const enKeys = Object.keys(diskPacks.en);
    expect(enKeys).toHaveLength(135);

    for (const locale of SUPPORTED_LIFECYCLE_LOCALES) {
      const pack = diskPacks[locale];
      expect(Object.keys(pack)).toEqual(enKeys);
      expect(LIFECYCLE_LOCALE_PACKS[locale]).toEqual(pack);
    }

    for (const key of enKeys) {
      assertLocaleEntryParity(key, diskPacks);
    }

    const referencedKeys = collectReferencedUiKeys();
    expect(referencedKeys.size).toBeGreaterThan(0);
    for (const key of referencedKeys) {
      for (const locale of SUPPORTED_LIFECYCLE_LOCALES) {
        expect(Object.hasOwn(diskPacks[locale], key), `${locale} missing referenced key ${key}`).toBe(true);
      }
    }
  });

  it("normalizes cross-platform BCP-47 / POSIX locale tags uniformly with legacy zh/zh-CN compatibility", () => {
    const normalizationMatrix: ReadonlyArray<readonly [LifecycleLocale, ReadonlyArray<string | null | undefined>]> = [
      ["en", ["en", "EN", "en-US", "en-GB", "en_AU", "en-US.UTF-8"]],
      [
        "zh-Hans",
        [
          "zh",
          "ZH",
          "zh-CN",
          "zh-cn",
          "zh_CN",
          "zh-SG",
          "zh_SG",
          "zh-Hans",
          "zh-hans",
          "zh-Hans-CN",
          "zh-Hans-SG",
          "zh-Hans-TW",
          "zh-Hans-HK",
          "zh_CN.UTF-8",
          "zh-CN-u-ca-gregory",
          "zh-CN-x-tw",
        ],
      ],
      [
        "zh-Hant",
        [
          "zh-Hant",
          "zh-hant",
          "zh-Hant-TW",
          "zh-Hant-HK",
          "zh-Hant-MO",
          "zh-Hant-CN",
          "zh_Hant_TW",
          "zh-TW",
          "zh-tw",
          "zh_TW",
          "zh-HK",
          "zh-hk",
          "zh-MO",
          "zh-mo",
          "zh_TW.UTF-8",
          "zh-TW-u-nu-latn",
        ],
      ],
      ["en", ["", "   ", undefined, null, "ja", "ja-JP", "ko-KR", "fr-FR", "de", "es", "zhxyz", "chinese"]],
    ];

    for (const [expected, tags] of normalizationMatrix) {
      for (const tag of tags) {
        expect(normalizeLifecycleLocale(tag), String(tag)).toBe(expected);
      }
    }

    // Explicit locale override on tLifecycle does not mutate global host locale.
    setHarnessLocale("en");
    expect(tLifecycle("clarifying.badge", undefined, "zh-TW")).toBe("唯讀規劃中");
    expect(tLifecycle("clarifying.badge", undefined, "zh-CN")).toBe("只读规划中");
    expect(tLifecycle("isolated.checksPassed", { passed: 3, total: 4 }, "zh-Hant")).toBe("3/4 項核對通過");
    expect(activeLifecycleLocale()).toBe("en");
  });

  it("formats isolated steps cleanly across en, zh-Hans, and zh-Hant with locale-appropriate separators", () => {
    const stepCases: ReadonlyArray<readonly [LifecycleLocale, string, string]> = [
      ["en", "File index.html", "Editing files: index.html"],
      ["en", "curl -sS http://127.0.0.1:9222/json/version", "Run command: curl -sS http://127.0.0.1:9222/json/vers…"],
      ["zh-Hans", "File index.html", "编辑文件：index.html"],
      ["zh-Hans", "curl -sS http://127.0.0.1:9222/json/version", "执行命令：curl -sS http://127.0.0.1:9222/json/vers…"],
      ["zh-Hant", "write", "編輯檔案"],
      ["zh-Hant", "todo_write", "更新任務清單"],
      ["zh-Hant", "File index.html", "編輯檔案：index.html"],
      ["zh-Hant", "curl -sS http://127.0.0.1:9222/json/version", "執行指令：curl -sS http://127.0.0.1:9222/json/vers…"],
    ];

    for (const [locale, input, expected] of stepCases) {
      setHarnessLocale(locale);
      expect(formatIsolatedStep(input), `${locale}: ${input}`).toBe(expected);
    }
  });

  it("renders all lifecycle widgets in zh-Hant and reacts live to host locale binding changes", async () => {
    const host = createLocaleHostMount("zh");
    try {
      setFeatureEvalAssignments([
        { featureKey: "session-lifecycle", enabled: true, evalMode: true, releaseVersion: "0.2.0", config: {} },
      ]);
      setThreadLifecycleSnapshot(
        buildI18nSnapshot({
          threadId: "t-hant",
          dividerMessageId: "div-hant",
          deciderModel: "edge-decider",
          routeModel: "gpt-4.1",
        }),
      );

      await host.render(createElement(LifecycleI18nSurface, { botId: "b1", threadId: "t-hant", messageId: "div-hant" }));

      // Legacy "zh" -> zh-Hans
      expectSelectorsContain(host.container, [
        ['[data-testid="clarifying-badge"]', "只读规划中"],
        ['[data-testid="isolated-cascade-badge"]', "已升级接力 · 均衡 → 旗舰"],
        ["[data-harness-toggle]", "智能编排"],
        ['[data-testid="group-managed-routing-control"]', "部门智能编排"],
        ['[data-testid="local-usage-summary-row"]', "本机已记录调用量"],
        ['[data-testid="local-usage-external-link"]', "前往网页端查看用量"],
      ]);

      // Legacy "zh-CN" -> zh-Hans
      await host.switchLocale("zh-CN");
      expectSelectorsContain(host.container, [['[data-testid="clarifying-badge"]', "只读规划中"]]);

      // Host lowercase "zh-tw" -> zh-Hant
      await host.switchLocale("zh-tw");
      expect(activeLifecycleLocale()).toBe("zh-Hant");
      expectSelectorsContain(host.container, [
        ['[data-testid="clarifying-badge"]', "唯讀規劃中"],
        ['[data-testid="clarifying-skip-btn"]', "略過澄清，直接執行"],
        ['[data-testid="clarifying-route-pill"]', "自動 · gpt-4.1 · low"],
        ['[data-testid="isolated-task-card"]', "待簽收 · 獨立驗收通過"],
        ['[data-testid="isolated-cascade-badge"]', "已升級接力 · 均衡 → 旗艦"],
        ['[data-testid="isolated-checks-count"]', "2/2 項核對通過"],
        ['[data-testid="isolated-verify-tier-pill"]', "L2 全鏈路"],
        ['[data-testid="isolated-accept-btn"]', "確認驗收並關閉"],
        ['[data-testid="isolated-reverify-btn"]', "重新驗收"],
        ['[data-testid="isolated-abandon-btn"]', "放棄執行"],
        ['[data-testid="isolated-acceptance-hint"]', "滿意請點選確認驗收"],
        ['[data-testid="isolated-verify-checks"]', "確定性 L1 驗證已通過，請人工核對後簽收。"],
        ['[data-testid="isolated-verify-checks"]', "工作區產物落地"],
        ['[data-testid="isolated-verify-checks"]', "語法與腳本檢查"],
        ['[data-testid="auto-fresh-actions"]', "已偵測到新任務，開啟全新上下文"],
        ['[data-testid="auto-fresh-undo-btn"]', "帶回上文重送"],
        ["[data-harness-toggle]", "智慧編排"],
        ['[data-testid="reply-execution-toggle"]', "gpt-4.1 · ChannelA"],
        ['[data-testid="retry-menu-label"]', "換模型重試"],
        ['[data-testid="group-managed-routing-control"]', "部門智慧編排"],
        ['[data-testid="group-routing-strategy-quality"]', "品質優先"],
        ['[data-testid="local-usage-summary-row"]', "本機已記錄呼叫量"],
        ['[data-testid="local-usage-cooldown"]', "限流冷卻中 · 約 2m 後恢復"],
        ['[data-testid="local-usage-cooldown-estimated"]', "依本機 429 記錄推估恢復時間"],
        ['[data-testid="local-usage-external-link"]', "前往網頁端檢視用量"],
      ]);
      await act(async () =>
        (host.container.querySelector('[data-testid="reply-execution-toggle"]') as HTMLButtonElement).click(),
      );
      expectSelectorsContain(host.container, [
        ['[data-testid="reply-execution-details"]', "執行詳情"],
        ['[data-testid="reply-execution-source"]', "自動選模"],
      ]);
      expect(host.container.querySelector("[data-harness-toggle]")?.getAttribute("title")).toContain(
        "依目前機器人獨立生效",
      );

      // Switch to "zh-hant" (lowercase) and verify FeatureEvalModal in zh-Hant
      await host.switchLocale("zh-hant");
      const evalTrigger = host.container.querySelector(
        '[data-testid="feature-eval-trigger-session-lifecycle-message"]',
      ) as HTMLButtonElement;
      expect(evalTrigger.textContent).toContain("評估");
      await act(async () => evalTrigger.click());
      const modal = document.body.querySelector('[data-testid="feature-eval-modal"]') as HTMLElement;
      for (const expectedModalText of [
        "功能評估回饋",
        "送出回饋",
        "僅上傳遮罩後的決策中繼資料（不傳聊天原文）",
        "體驗很好",
      ]) {
        expect(modal.textContent).toContain(expectedModalText);
      }
      await act(async () => (document.body.querySelector('[data-testid="eval-rating-bad"]') as HTMLButtonElement).click());
      expect(modal.textContent).toContain("誤開新對話");
      expect(modal.textContent).toContain("Brief 漏掉約束");

      // Verify completed card dismiss button uses localized aria-label in zh-Hant
      await act(async () => {
        setThreadLifecycleSnapshot({
          isolatedTask: {
            brief: "Verify i18n",
            mainThreadId: "t-hant",
            recentSteps: [],
            status: "completed",
            updatedAt: 10,
            workerThreadId: "w-hant",
          },
          clarifyingRounds: 0,
          phase: "direct",
          threadId: "t-hant",
          turnsSinceFreshOrCompact: 1,
        });
      });
      expect(host.container.querySelector('[data-testid="isolated-task-card"] button[aria-label="關閉"]')).not.toBeNull();

      // Verify "en-US" and unsupported "ja" fallback to English cleanly
      await host.switchLocale("en-US");
      expect(
        host.container.querySelector('[data-testid="isolated-task-card"] button[aria-label="Dismiss"]'),
      ).not.toBeNull();
      expectSelectorsContain(host.container, [["[data-harness-toggle]", "Smart orchestration"]]);

      await host.switchLocale("ja");
      expect(activeLifecycleLocale()).toBe("en");
      expectSelectorsContain(host.container, [["[data-harness-toggle]", "Smart orchestration"]]);

      // Silence unused type import guard while ensuring LifecycleLocaleKey compiles
      const sampleKey: LifecycleLocaleKey = "isolated.dismiss";
      expect(sampleKey).toBe("isolated.dismiss");
    } finally {
      await host.dispose();
    }
  });

  it("renders amber degraded-audit state across en, zh-Hans, and zh-Hant (D11)", async () => {
    const host = createLocaleHostMount("en");
    try {
      const degradedSnapshot = buildI18nSnapshot({
        threadId: "t-degraded",
        dividerMessageId: "div-degraded",
        deciderModel: "edge-decider",
        routeModel: "gpt-4.1",
      });
      degradedSnapshot.isolatedTask.verificationReport = {
        ...degradedSnapshot.isolatedTask.verificationReport,
        verdict: "degraded" as unknown as "pass",
        degradedReason: "auditor_timeout",
      } as typeof degradedSnapshot.isolatedTask.verificationReport;

      setThreadLifecycleSnapshot(degradedSnapshot);
      await host.render(createElement(IsolatedTaskCard, { botId: "b1", threadId: "t-degraded" }));

      const card = host.container.querySelector('[data-testid="isolated-task-card"]');
      expect(card?.getAttribute("data-verdict")).toBe("degraded");
      expect(card?.textContent).toContain("Needs manual review · Audit unavailable");
      const hint = host.container.querySelector('[data-testid="isolated-acceptance-hint"]');
      expect(hint?.className).toContain("text-amber-500");
      expect(hint?.className).not.toContain("text-emerald-500");
      expect(hint?.textContent).toContain("independent L2 audit did not complete");

      await host.switchLocale("zh-Hans");
      expect(card?.textContent).toContain("待人工核验 · 独立审计未完成");
      expect(hint?.textContent).toContain("L2 独立审计未完成");

      await host.switchLocale("zh-Hant");
      expect(card?.textContent).toContain("待人工核對 · 獨立稽核未完成");
      expect(hint?.textContent).toContain("L2 獨立稽核未完成");
    } finally {
      await host.dispose();
    }
  });
});
