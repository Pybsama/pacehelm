<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/pacehelm-logo-dark.svg">
  <img src="assets/pacehelm-logo-light.svg" alt="PaceHelm" width="360"/>
</picture>

<p>面向有状态 AI Agent 的开源、缓存友好型<strong>生命周期与自适应算力调度底座</strong>。</p>

<p>
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

<p>
  <a href="#关于-pacehelm">关于与目标</a> |
  <a href="#快速开始">快速开始</a> |
  <a href="#工作原理">工作原理</a> |
  <a href="#研究基础与论文引用说明">研究与论文引用</a> |
  <a href="#演进路线图">路线图</a> |
  <a href="CHANGELOG.md">更新日志</a> |
  <a href="llms.txt">llms.txt</a> |
  <a href="#参与贡献">参与贡献</a>
</p>

[![CI](https://github.com/vincent-lxc/pacehelm/actions/workflows/ci.yml/badge.svg)](https://github.com/vincent-lxc/pacehelm/actions/workflows/ci.yml)
![Node >= 22](https://img.shields.io/badge/Node-%3E%3D22-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-Runtime-3178C6?logo=typescript&logoColor=white)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

</div>

---

## 关于 PaceHelm

**为有状态 AI Agent 提供缓存安全、不损质量的自适应算力路由与结构化生命周期控制。**

现有的大多数 LLM 路由器面向的是无状态单轮问答：在多轮会话中直接切换模型会破坏供应商 Prompt KV-Cache，盲目级联重试会与文件修改和工具副作用冲突，单纯压低 token 消耗又会损伤复杂多步推理。`PaceHelm` 在多轮编程与工具调用 Agent 宿主的**每一轮外部**包裹一层生命周期与路由控制面——宿主继续保有自己的运行时、工具集、凭据、工作区管理与界面，而由 PaceHelm 统一负责规划护栏、隔离执行、算力调度与验收闭环。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/pacehelm-contrast-dark.svg">
    <img src="assets/pacehelm-contrast-light.svg" alt="传统无状态 LLM 路由器与 PaceHelm 缓存安全生命周期底座对比" width="100%"/>
  </picture>
</p>

### 项目目标

PaceHelm 的核心目标，是让有状态、多轮工具调用的 AI Agent 自动在**完成质量、推理成本、响应速度与工作区安全**之间达到最优平衡：

- **提高共享额度下的团队完成量**。比较每次额度恢复前正确完成的任务数，优先保障关键工作。当前支持离线回放，在线预留仍在规划中。
- **控成本而不损复杂任务质量**：根据任务难度与工作类型（`executionKind`）动态匹配推理强度与模型档位——避免在简单问答、寒暄与流程协调上过度思考（`overthinking`），同时为复杂多步工程任务保留足够算力，防止欠思考（`underthinking`）。
- **在保护 Prompt KV-Cache 的前提下路由**：会话内保持主模型与稳定系统前缀逐字节不变，只在干净会话边界（临时隔离 Worker 或新开会话）执行模型档位升级。
- **保护工作区，让有副作用的执行可收敛、可验收**：宽泛目标先在只读规划阶段澄清再动文件，多步构建隔离在临时 Worker 中执行，并用基于工作区差异的 L1/L2 验证、人工决策门禁和原地增量返工替代盲目整轮重跑。
- **提供开源、宿主无关、可量化的工程底座**：支持**零外部云依赖 100% 本地运行**（亦可按需接入可选的 [`cloud/`](cloud/) Cloudflare Worker 开启边缘判定、KV 热更新策略与每日遥测），不绑定特定 Agent 框架或单一模型厂商，并通过内置的 `OptimalThinkingBench` 指标持续量化与校准路由策略。

| 维度 | 传统无状态路由器 | 接入 PaceHelm 后 |
| --- | --- | --- |
| **Prompt KV-Cache** | 会话中途切换模型会破坏供应商前缀缓存，迫使整段上下文重建。 | 会话内部保持主模型逐字节不变（仅调节 `effort` / `variant`），只在干净的会话边界切换模型档位。 |
| **工作区副作用** | 简单“级联重试”会在工具已修改文件或启动后台任务后盲目整轮重跑。 | 先在只读规划阶段收敛模糊目标，将写盘修改隔离到临时 Worker，优先在原地返工修复。 |
| **工作类型差异** | 调研设计、多方协调或授权等待与代码构建混用同一套触发阈值和报错规则。 | 按 `executionKind`（`workspace_build`、`research_or_audit`、`interactive_or_coordination`）分流，协调类留主会话，区分人工决策等待与硬失败。 |
| **算力与思考平衡** | 一味压低 token 消耗会损伤高难度多步推理（导致 `underthinking`）。 | 内置 `OptimalThinkingBench` 指标（$\text{AUC}_{\text{OAC}}$、$\text{Score}_{\text{ut}}$、$F_1^{\text{otb}}$、`gainOverBaseline`），并将基础设施故障（`infraFailed`）与 `underthinking` 严格区分。 |

---

## 快速开始

### 运行零云端交互示例

环境要求：**Node.js `>= 22`** 与 **`pnpm`**（无需 API Key 或云端账号）：

```bash
pnpm install
pnpm example
```

<p align="center">
  <img src="assets/pacehelm-demo.gif" alt="PaceHelm pnpm example 零云端交互演示" width="820"/>
</p>
<p align="center"><sub>录制自真实 <code>pnpm example</code> 输出（零云端 / 无需 API Key）。末尾 <code>OptimalThinkingBench</code> 评估块使用合成示范样本，仅用于展示计算流程。</sub></p>

[`examples/minimal-agent/demo.ts`](examples/minimal-agent/demo.ts) 会完整演示一条生命周期链路：模糊需求进入只读澄清 -> 旁路提问退出澄清但保留 `planAnchor` -> 确认方案后在干净边界拉起升级档位的隔离 Worker -> 确定性 L1 验收检查 -> 调用 `evaluateOptimalThinking()` 计算 $\text{AUC}_{\text{OAC}}$、$\text{Score}_{\text{ut}}$、$F_1^{\text{otb}}$ 与 `gainOverBaseline`。注意：`demo.ts` 中的离线评估部分使用的是**合成示范样本（synthetic sample records）**，仅用于展示计算逻辑，并非线上基准评测数据。

### 离线回放共享额度

安装后运行 `pnpm replay`。[合成示例](examples/minimal-agent/replay.ts) 在相同任务到达顺序下比较固定模型、按成员分配、轮询、耗尽后切换、按难度选择五种基线与动态分流策略。受阻任务计入未成功任务。示例不调用厂商，也不切换在线模型。

- **额度回放**。[replayQuota](packages/shared/routing-benchmark.ts) 接收额度快照与按毫秒排序的请求。每个资源池用整数计量，全部固定窗口都有足够余额才扣减。恢复时刻先补满再分配，同一时刻按输入顺序处理。受阻返回 `null`，不排队。暂不模拟滑动窗口或并发预留。
- **动态分流**。仅传入能胜任任务的候选。普通任务扣费后须保留各窗口的整数 `reserve`（默认 0），仅 `critical: true` 可使用预留。第四参数默认 `ordered`，按顺序选首个可用候选。传入 `headroom` 则比较各候选扣费并扣除适用预留后，各窗口剩余量占容量比例的最小值（提供 `cost` 时可选扣除 `costPenaltyWeight * (cost / maxCost)` 成本惩罚），选最大者，同分按输入顺序。示例为大模型预留 1 单位、指定相对成本 `[1, 5]` 并将难题标为关键。
- **准确率、成本与帕累托前沿**。以固定模型顺序提供完整的布尔结果矩阵（可选附带 `difficulty` 分层标签与各模型 `costs`）。无额度约束的评测对各数据集等权平均，输出 `byDataset` / `byDifficulty` 分层统计，并在提供 `costs` 时计算成本加权效用（`costWeightedScore`）、`costSavingsVsBest` 与非支配 `paretoFrontier`。Gain@R 和 Gain@B 先逐数据集计算策略准确率除以基线准确率再减一。R 取均匀随机的期望，B 取全局最佳单模型。Gap@O 对一减去策略与逐任务理想准确率之比取平均。分母为零时对应指标返回 `null`。原有 `gainOverBaseline` 保留完成率绝对差值语义。

### 运行全量检查与测试

```bash
pnpm check
```

依次执行 `oxlint --deny-warnings`、TypeScript 类型检查（`tsconfig.server.json`、`tsconfig.ui.json` 与 `@pacehelm/cloud`）、Vitest 测试套件（`tests/` 与 `cloud/test/`）以及独立示例和额度回放。

### 接入你自己的 Agent Host

实现 [`HarnessHostAdapter`](packages/shared/contracts.ts) 契约，并用 [`createPaceHelmHost`](packages/core/host-adapter.ts) 包裹每轮调度入口：

```ts
import { createPaceHelmHost } from "@pacehelm/core";

const { lifecycle, routeHandler } = createPaceHelmHost({
  dataDir: "./.pacehelm-data",
  adapter, // 实现 HarnessHostAdapter（可选实现 isWorkerAlive 以支持重启自愈）
  botIdForMainThread: (threadId) => threadToBot.get(threadId),
  runTurn: (botId, threadId, text, policy) => myAgent.runTurn({ botId, threadId, text, policy }),
  readBody,
  json,
  pass: PASS_SYMBOL,
  mayChat: (auth, botId) => authz.canChat(auth, botId),
  isOwnerOrAdmin: (auth) => authz.isOwnerOrAdmin(auth),
});

// 每次处理用户消息前调用：
const outcome = await lifecycle.beforeUserTurn({ botId, threadId, text });
if (outcome.kind === "handled_by_worker") {
  return; // 已由隔离 Worker 接管执行与 L1/L2 验收
}

// 宿主侧在当前回合需要落实以下约束：
// 1. 若 outcome.planReadOnly 为 true，通过宿主沙箱或工具白名单强制只读
// 2. 将 outcome.volatileInstruction 注入易变提示层（保持系统稳定前缀逐字节不变以保护 KV-Cache）
// 3. 应用 outcome.policy（effortOverride / variantOverride；modelOverride 仅在干净边界生效）
await myAgent.runTurn({
  botId,
  threadId,
  text,
  planReadOnly: outcome.planReadOnly,
  volatileInstruction: outcome.volatileInstruction,
  policy: outcome.policy,
});
```

### 可选边缘 Worker（`cloud/`）

如需将分类判定、热策略下发与每日遥测聚合部署到 Cloudflare Workers，可参考 [`cloud/wrangler.example.jsonc`](cloud/wrangler.example.jsonc) 并通过 [`createPaceHelmCloudWorker`](cloud/src/worker.ts) 暴露 `/v1/harness/decide`、`/v1/harness/capabilities`、`/v1/harness/telemetry` 等端点。

部署时请至少通过 `wrangler secret put` 配置一种鉴权密钥（默认 Fail-Closed 拒绝未授权请求）：
- `HARNESS_HMAC_SECRET` — 供网关 HMAC-SHA256 签名调用使用（`x-pacehelm-ts` / `x-pacehelm-sig`）。
- `PACEHELM_API_KEY`（或逗号分隔的 `PACEHELM_API_TOKENS`）— 供直连 `Authorization: Bearer <token>` 调用使用。

宿主侧配置 `gatewayBaseUrl` 时**必须包含 `/v1` 后缀**（例如 `https://your-worker.example.com/v1`）。

---

## 工作原理

```mermaid
flowchart LR
    U["用户输入 + 工作区状态"] --> L0["Layer 0 本地信号 (中英文规则)"]
    L0 -->|寒暄 / 确认 / 斜杠指令| Engine["SessionLifecycleEngine + ExecutionKind 路由"]
    L0 -->|模糊需求 / 多步任务| Decider["可选 Edge / 本地 / 自有引擎判定器"]
    Decider --> Eval["信号-决策策略评估器"]
    PolicyCfg["热更新策略包 (JSON / KV)"] --> Eval
    Eval --> Engine
    Engine --> Turn["TurnExecutionPolicy { planReadOnly, modelOverride, effortOverride, variantOverride }"]
    Turn --> Host["HarnessHostAdapter (宿主运行时与工具)"]
    Host --> Verify["L0 / L1 / L2 验证与人工决策门禁"]
    Verify -->|Telemetry| OTB["OptimalThinkingBench 评估器 (AUC_OAC, Score_ut, F1_otb)"]
```

### 有状态生命周期与工作类型分流

- **兼顾已有项目的只读规划**：宽泛未细化的请求会进入 `clarifying`，并通过易变层指令限制只读（`buildClarifyingProtocol`），不改动系统稳定前缀。面对已有代码仓库时允许有针对性的只读查看、同时禁止改写文件；面对确认空白目录时则阻止无意义探测命令；无关旁路提问可退出澄清并保留既有 `planAnchor`。
- **工作类型路由（`executionKind`）**：将请求区分为 `workspace_build`、`research_or_audit` 与 `interactive_or_coordination`。团队协调、巡检通知与授权等待默认留在主会话（`direct`），而重度多步调研/设计/审计任务可按高推理档位进入隔离执行并关闭强制改盘要求（`requireDiff = false`）。
- **干净的 Brief 交接与重启自愈**：`buildExecutionBrief` 保留长任务原文（8,000 字符内完整保留），在缺少已确认 `planAnchor` 时不再误将上一条助手寒暄或通报塞入 `Confirmed Plan`；支持中英文短接续识别（如「继续」「好的」「continue」）与中文方案锚点匹配；宿主重启后可通过 `adapter.isWorkerAlive` 自动将僵死 Worker 转为 `stopped` 并解锁主会话。

### Prompt-Cache 安全的双轴算力分配

- **轴 A — 会话内推理强度与变体微调**：在活跃会话内保持主模型标识固定以保护供应商 KV 前缀缓存，依据估算的 `taskDifficulty` 动态调节 `effort`（`none` 至 `max`）或 `variant`（若用户已锁定推理强度 `pinnedEffort` 则尊重用户设置）。
- **轴 B — 跨边界模型分档切换**：仅在干净会话边界（临时隔离 Worker 或 `auto_fresh` 新建会话）按 `fast` / `balanced` / `flagship` 档位切换同系或配置的候选模型，支持动态运行时模型列表、能力透传与自动厂商/档位推断（[`packages/shared/policy-eval.ts`](packages/shared/policy-eval.ts)）。

### 自适应验证与最优思考评估

- **自适应验证、原地返工与有状态级联**：
  - **L0（`none`）**：问候、问答与协调通知跳过验证。
  - **L1（`checkpoint`）**：执行异步多仓 Git 基线比对（忽略 `.worktrees` 与任务前既有脏文件）、语法 AST 校验（`node --check`、HTML/ESM `<script>`、JSON、Python）与 HTML 本地资源检查；正文顺带提及但未在工作区命中的路径降级为非阻塞 `warn`，识别到 Worker 正在等待用户授权或拍板时跳过无改动判退。
  - **L2（`full_signoff`）**：基于真实代码差异与摘录执行只读独立需求审计，并在 `awaiting_acceptance` 挂起等待用户签收或原地返工。
  - **有状态级联（`cascade-handoff.ts`）**：当 `fast`/`balanced` 隔离 Worker 在 L1/L2 质量类校验失败且用尽原地返工后（严格排除 `infraFailed`、人工停止与授权等待），PaceHelm 构造继承任务前原始基线的脱敏交接包（[`packages/core/cascade-handoff.ts`](packages/core/cascade-handoff.ts)），在干净边界拉起高档位（`flagship`）隔离 Worker 增量续做，绝不在主线程中途换模。
- **准确遥测与 OptimalThinkingBench**：在 [`cloud/src/telemetry.ts`](cloud/src/telemetry.ts) 中把 `verified_pass` 与 `accepted` 计入 `completed` 并记录 `passed`、`accepted`、`rework`、由 `startedAt` 起算的真实耗时、保留数值型 `*Tokens` 统计，将基础设施异常（`infraFailed`）与推理不足（`underthinking`）拆开统计（[`packages/shared/thinking-eval.ts`](packages/shared/thinking-eval.ts)），并以能力门控方式单独累计级联次数与终态成功率（`cascaded`、`cascadeSucceeded`）。

### 多目标选路、分组托管继承与合规本机用量

- **无状态选路打分与互斥组护栏**：[`packages/shared/route-scoring.ts`](packages/shared/route-scoring.ts) 将长期先验与近期滑窗观测融合（`fuseRouteStats`），按 `balanced`（省额均衡）、`quality`（质量优先）与 `speed`（速度优先）三档策略对候选通道打分（`scoreRouteCandidates`），并通过 [`filterByExclusivityGroup`](packages/shared/route-scoring.ts) 严格执行互斥边界，防止同组多订阅账号之间被静默轮换。
- **分组默认托管与三态覆写**：[`packages/shared/managed-routing.ts`](packages/shared/managed-routing.ts)（`resolveManagedRoutingPolicy`）、[`packages/core/state-store.ts`](packages/core/state-store.ts) 与 [`packages/react-ui/GroupManagedRoutingControl.tsx`](packages/react-ui/GroupManagedRoutingControl.tsx) 支持分组/部门级一键托管与策略继承、单 Agent 三态覆写（显式开启 `true` / 关闭 `false` / 继承 `null`）、只读路由白名单（[`PACEHELM_LIFECYCLE_READ_EXT_ROUTES`](packages/core/session-lifecycle.ts)）与即时缓存失效（[`invalidateLifecycleBotCache`](packages/react-ui/state.ts)）。
- **脱敏执行追踪与只读分支重试门禁**：[`packages/shared/execution-trace.ts`](packages/shared/execution-trace.ts)（`buildExecutionTraceSummary`、`evaluateReadOnlyRetryEligibility`）剥离追踪元信息中的敏感前缀与凭据片段，并仅对无工作区写盘、无写入命令且无外部副作用的只读回复开放换模型重试入口（[`packages/react-ui/ReplyExecutionBadge.tsx`](packages/react-ui/ReplyExecutionBadge.tsx)、[`packages/react-ui/ReadOnlyRetryAction.tsx`](packages/react-ui/ReadOnlyRetryAction.tsx)）。
- **合规本机调用摘要与 429 冷却态**：[`packages/shared/local-usage.ts`](packages/shared/local-usage.ts)（`aggregateLocalUsageSummary`、`computeRateLimitCooldown`）、`GET /api/ext/session-lifecycle/local-usage` 与 [`packages/react-ui/LocalUsageSummaryRow.tsx`](packages/react-ui/LocalUsageSummaryRow.tsx) 汇总 5 小时 / 24 小时本机已调用量与基于响应头或退避估算的限流冷却倒计时，并支持可选的宿主 HTTPS 用量外链——不读取本地私有认证文件，也不调用未公开供应商接口。

<details>
<summary>仓库目录结构</summary>

```text
pacehelm/
├── assets/pacehelm-logo-{light,dark}.svg   # 明暗双主题 SVG 标识
├── packages/
│   ├── shared/                             # 运行时无关（无宿主/浏览器耦合）的 Zod 契约、策略与评估模块
│   │   ├── contracts.ts                    # 阶段状态、决策结构、HarnessHostAdapter 与脱敏工具
│   │   ├── policy-schema.ts                # HarnessPolicyBundle、ExecutionKind、FailureKind 与遥测契约
│   │   ├── default-policy.ts               # 通用多厂商默认策略基线
│   │   ├── policy-eval.ts                  # 双轴分配、动态模型路由与厂商/档位推断
│   │   ├── route-scoring.ts                # 先验/滑窗融合、三档策略打分与互斥组过滤
│   │   ├── execution-trace.ts              # 脱敏执行追踪摘要与只读重试门禁判定
│   │   ├── managed-routing.ts              # 分组托管继承与单 Agent 三态覆写解析
│   │   ├── local-usage.ts                  # 5h/24h 本机用量聚合、429 冷却态与安全 HTTPS 外链校验
│   │   ├── thinking-eval.ts                # AUC_OAC、Score_ut、F1_otb、gainOverBaseline 与在线打标
│   │   ├── routing-benchmark.ts            # 离线共享额度回放、headroom 模拟与准确率基线对比
│   │   ├── wire.ts                         # 边缘判定器 HTTP/RPC 协议校验
│   │   └── index.ts                        # Shared 公共导出入口
│   ├── core/                               # Node >= 22 编排核心（兼容 erasableSyntaxOnly）
│   │   ├── layer0-signals.ts               # 确定性中英文启发式信号与验证等级判定
│   │   ├── readonly-policy.ts              # 易变层只读协议、Execution Brief 与验收标准抽取
│   │   ├── routing-selector.ts             # 基于策略包的 TurnExecutionPolicy 解析
│   │   ├── judge-client.ts                 # 多层判定器（Layer 0 -> Edge -> Local -> 自有引擎）
│   │   ├── verification-engine.ts          # 异步多仓 Git 基线、L1 确定性检查与 L2 审计
│   │   ├── cascade-handoff.ts              # 继承原始基线的脱敏交接包与交接 Brief 构造
│   │   ├── lifecycle-engine.ts             # 完整状态机（澄清 / 隔离 / 验证 / 级联 / 签收 / 压缩）
│   │   ├── state-store.ts                  # 原子 JSON 持久化、三态覆写与过期 Worker 清理
│   │   ├── eval-client.ts                  # 脱敏评估反馈采集客户端
│   │   ├── session-lifecycle.ts            # 生命周期 HTTP 路由（state、toggle、retry、local-usage、eval）
│   │   ├── host-adapter.ts                 # createPaceHelmHost / createHarnessHost 封装
│   │   └── index.ts                        # Core 运行时公共导出入口
│   └── react-ui/                           # React UI 组件与 Tier-1 三语包（en / zh-Hans / zh-Hant）
│       ├── ChatLifecycleSlots.tsx          # 对话输入区与上下文压缩生命周期插槽
│       ├── ClarifyingBadge.tsx             # 只读规划徽标、自动路由提示与跳过控制
│       ├── IsolatedTaskCard.tsx            # 隔离任务进度、L1/L2 验收报告与签收/返工操作
│       ├── AutoFreshActions.tsx            # 自动重开上下文横幅与一键恢复历史
│       ├── HarnessModelMenuRow.tsx         # 单 Bot 智能编排开关与恢复跟随分组操作
│       ├── GroupManagedRoutingControl.tsx  # 分组一键托管开关与三档策略选择器
│       ├── ReplyExecutionBadge.tsx         # 脱敏回复路由标识与执行详情抽屉
│       ├── ReadOnlyRetryAction.tsx         # 只读回复换模型分支重试菜单与前置守卫
│       ├── LocalUsageSummaryRow.tsx        # 5h/24h 本机用量摘要、429 冷却倒计时与网页用量外链
│       ├── FeatureEvalTrigger.tsx          # 采集脱敏生命周期上下文的评估触发器
│       ├── FeatureEvalModal.tsx            # 按评分分档快捷标签的脱敏反馈弹窗
│       ├── {api,i18n,registry,state,transport,index}.ts
│       └── locales/{en,zh-Hans,zh-Hant}.json
├── cloud/                                  # 可选 Cloudflare Worker (@pacehelm/cloud)
│   ├── wrangler.example.jsonc              # 模板配置（Workers AI + PaceHelmStateDO + KV 策略与遥测）
│   └── src/                                # createPaceHelmCloudWorker、判定器、策略与遥测
├── examples/minimal-agent/                 # 零云端依赖的独立演示脚本
│   ├── demo.ts                             # 澄清 -> 隔离执行 -> L1 验收 -> OTB 评估完整演示
│   └── replay.ts                           # 合成共享额度回放与准确率基线对比脚本
└── tests/                                  # Core、Shared、UI 与回归测试套件
```

</details>

---

## 研究基础与论文引用说明

PaceHelm 的路由策略、验证升级机制与评测体系建立在以下五篇公开发表或预印本论文之上。说明边界如下：

- **成果归属**：各论文中的基准测试成绩与实证结论均归属于原作者及其特定实验设置，不代表 PaceHelm 当前版本自身的实测性能宣称。
- **代码对应关系**：下表逐一标明每篇论文在 PaceHelm 中属于 **「代码直接实现」**、**「面向有状态 Agent 改造的架构模式」** 还是 **「演进路线图规划」**。

| 参考论文 | 核心思想 | 在 PaceHelm 中的落地状态 | 源码与路线图对应位置 |
| --- | --- | --- | --- |
| **RouteLLM** — Ong 等（ICLR 2025，[`arXiv:2406.18665`](https://arxiv.org/abs/2406.18665)） | 利用偏好数据学习弱/强模型路由，在成本与回答质量间取得平衡。 | **研究启发 + 路线图规划（`v0.4–v1.0`）** | 当前 `v0.1–v0.2` 通过规则双轴策略（[`policy-eval.ts`](packages/shared/policy-eval.ts)）与无状态多目标选路（[`route-scoring.ts`](packages/shared/route-scoring.ts)）完成分档，并由 [`telemetry.ts`](cloud/src/telemetry.ts) 持续积累签收/返工结果，为后续偏好训练边际收益路由提供基础。 |
| **FrugalGPT** — Chen, Zaharia, & Zou（Stanford，[`arXiv:2305.05176`](https://arxiv.org/abs/2305.05176)） | 小模型回答后经评分门控，仅在质量不足时级联升级到大模型。 | **面向有状态 Agent 改造实现（`v0.1` 原地返工 + `v0.3` 有状态级联）** | 由于整轮重跑会破坏工具副作用与文件改动，PaceHelm 将质量门控改造为隔离工作区内的 `L1`/`L2` 原地验证返工（[`verification-engine.ts`](packages/core/verification-engine.ts)）及继承原始基线的干净跨档接力（[`cascade-handoff.ts`](packages/core/cascade-handoff.ts)、[`lifecycle-engine.ts`](packages/core/lifecycle-engine.ts)）。 |
| **LLMRouterBench** — Li 等（Findings of ACL 2026，[`ACL Anthology`](https://aclanthology.org/2026.findings-acl.1881/)） | 跨数据集比较路由准确率。 | 离线准确率、成本与帕累托指标 | [benchmarkRouting](packages/shared/routing-benchmark.ts) 按第 3.4 节计算准确率比值（随机基线取期望），并支持可选成本加权效用、`byDataset`/`byDifficulty` 分层统计与非支配帕累托前沿。 |
| **[Adaptive LLM Routing under Budget Constraints](https://arxiv.org/abs/2508.21141)** — Panda et al. (2025) | 上下文多臂老虎机与在线预算分配。 | 研究方向 | 共享周期窗口是本项目的模拟扩展，尚未启用在线学习。 |
| **OptimalThinkingBench** — Aggarwal 等（Meta FAIR & CMU，[`arXiv:2508.13141`](https://arxiv.org/abs/2508.13141)） | 联合衡量简单任务的过度思考（overthinking）与复杂任务的推理不足（underthinking），防止“省 token 却做错难题”。 | **已直接实现（离线评估器 + 在线遥测打标）** | [`packages/shared/thinking-eval.ts`](packages/shared/thinking-eval.ts) 直接实现了 `[0, B_max]` 闭式解析 $\text{AUC}_{\text{OAC}}$、可选 `thinkingTokens`、$\text{Score}_{\text{ut}}$ 与协调平均指标 $F_1^{\text{otb}}$（`evaluateOptimalThinking`），并在在线遥测中通过 `classifyThinkingBalance` 对全难度非基础设施质量失败标记 `underthinking` 且排除基础设施故障（`infraFailed`）。 |

如果您的研究或工程系统使用了 PaceHelm 或其中的评测指标，请同时引用 PaceHelm 与对应的基础研究论文（参见 [引用方式](#引用方式)）。

---

## 演进路线图

- **`v0.1`（已完成）**：有状态生命周期状态机、`executionKind` 工作类型分流、缓存安全的双轴算力分配、L0/L1/L2 自适应验收与收敛阻塞、三语 React 生命周期组件（`en` / `zh-Hans` / `zh-Hant`）、零云端本地模式 + 可选 Cloudflare Worker、`OptimalThinkingBench` 离线评估器，以及区分 `infraFailed` 的在线遥测。
- **`v0.2`（核心能力已落地，实测校准持续推进）**：已提供离线共享额度回放与 `Gain@R` / `Gain@B` / `Gap@O` 准确率基线（`routing-benchmark.ts`）、支持三档策略与互斥组过滤的无状态多目标打分器（`route-scoring.ts`）、分组托管继承与单 Agent 三态覆写（`managed-routing.ts`）、脱敏执行追踪与只读重试门禁（`execution-trace.ts`）、合规本机调用量与 429 冷却契约/组件（`local-usage.ts`），以及扩展三语 React 组件；待补充多厂商实测追踪与阈值校准。
- **`v0.3`（有状态级联与离线额度分流已落地）**：已实现离线 `headroom` 额度分流与关键任务预留，并已上线**有状态级联（Stateful Cascade）**核心（面向编程 Agent 改造的 FrugalGPT：当 `fast`/`balanced` Worker 在 L1/L2 质量失败后，构造继承原始基线的脱敏交接包干净升级至 `flagship` 隔离 Worker，不破坏主会话 Prompt KV-Cache，且不与 `infraFailed` 混计）。在线跨智能体预算预留仍在规划中。
- **`v0.4–v1.0`（规划中）**：在线跨智能体预算预留、基于验收结果学习任务偏好，以及评估上下文多臂老虎机。

---

## 参与贡献

欢迎提交 Issue 与 Pull Request！请先阅读 **[CONTRIBUTING.md](CONTRIBUTING.md)** 了解开发环境搭建、架构约束（保持 `packages/shared/` 运行时无关（无宿主/浏览器耦合）、兼容 Node `>= 22` 的 `erasableSyntaxOnly` 模式）以及 PR 门禁要求（提交前需保证 `pnpm check` 零警告零错误通过）。

---

## 引用方式

如果 PaceHelm 对您的研究或工程项目有所帮助，欢迎使用以下 BibTeX 引用：

```bibtex
@misc{pacehelm2026,
  title={PaceHelm: Cache-Safe Session Lifecycle and Adaptive Compute Harness for Stateful AI Agents},
  author={PaceHelm Contributors},
  year={2026},
  howpublished={\url{https://github.com/vincent-lxc/pacehelm}}
}
```

<details>
<summary>五篇参考基础论文的 BibTeX</summary>

```bibtex
@misc{panda2025adaptive,
  title={Adaptive LLM Routing under Budget Constraints},
  author={Panda, Pranoy and Magazine, Raghav and Devaguptapu, Chaitanya and Takemori, Sho and Sharma, Vishal},
  year={2025},
  eprint={2508.21141},
  archivePrefix={arXiv}
}

@inproceedings{ong2025routellm,
  title={RouteLLM: Learning to Route LLMs with Preference Data},
  author={Ong, Isaac and Almahairi, Amjad and Wu, Vincent and Chiang, Wei-Lin and Wu, Tianhao and Gonzalez, Joseph E. and Kadous, M. Waleed and Stoica, Ion},
  booktitle={International Conference on Learning Representations (ICLR)},
  year={2025},
  url={https://arxiv.org/abs/2406.18665}
}

@article{chen2023frugalgpt,
  title={FrugalGPT: How to Use Large Language Models While Reducing Cost and Improving Performance},
  author={Chen, Lingjiao and Zaharia, Matei and Zou, James},
  journal={arXiv preprint arXiv:2305.05176},
  year={2023},
  url={https://arxiv.org/abs/2305.05176}
}

@inproceedings{li2026llmrouterbench,
  title={{LLMR}outer{B}ench: A Massive Benchmark and Unified Framework for {LLM} Routing},
  author={Li, Hao and Zhang, Yiqun and Guo, Zhaoyan and Wang, Chenxu and Tang, Shengji and Zhang, Qiaosheng and Chen, Yang and Qi, Biqing and Ye, Peng and Bai, Lei and Wang, Zhen and Hu, Shuyue},
  booktitle={Findings of the Association for Computational Linguistics: ACL 2026},
  month={jul},
  year={2026},
  address={San Diego, California, United States},
  publisher={Association for Computational Linguistics},
  pages={37733--37754},
  doi={10.18653/v1/2026.findings-acl.1881},
  url={https://aclanthology.org/2026.findings-acl.1881/}
}

@article{aggarwal2025optimalthinkingbench,
  title={OptimalThinkingBench: Evaluating Over and Underthinking in LLMs},
  author={Aggarwal, Pranjal and Kim, Seungone and Lanchantin, Jack and Welleck, Sean and Weston, Jason and Kulikov, Ilia and Saha, Swarnadeep},
  journal={arXiv preprint arXiv:2508.13141},
  year={2025},
  url={https://arxiv.org/abs/2508.13141}
}
```

</details>

---

## 开源协议

本项目基于 Apache-2.0 协议开源 — 详见 [LICENSE](LICENSE)。
