import type { ExecutionKind, HarnessCatalogModel, LifecyclePhase } from "./contracts.ts";
import { DEFAULT_HARNESS_POLICY } from "./default-policy.ts";
import type {
  AutoRouteDecision,
  CascadeSourceTier,
  HarnessEffortLevel,
  HarnessPolicyBundle,
  ModelTier,
  ModelTierProfile,
  TaskDifficulty,
  TurnExecutionPolicy,
} from "./policy-schema.ts";

export interface PolicyEvaluationInput {
  policy?: HarnessPolicyBundle;
  phase: LifecyclePhase;
  planReadOnly: boolean;
  volatileInstruction?: string;
  scope: "intra_thread" | "isolated_worker" | "fresh_turn";
  difficulty: TaskDifficulty;
  difficultyP: number;
  driverKind: string;
  instanceId?: string;
  currentModel: string;
  tierHint?: ModelTier;
  pinnedEffort?: boolean;
  pinnedModel?: boolean;
  autoRouteEnabled?: boolean;
  contextTokens?: number;
  offeredEffortLevels?: readonly string[];
  offeredVariants?: readonly string[];
  supportsModelVariants?: boolean;
  catalogModels?: readonly HarnessCatalogModel[];
  hasExistingProject?: boolean;
  executionKind?: ExecutionKind;
}

const EFFORT_ORDER: readonly HarnessEffortLevel[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function clampEffort(wanted: HarnessEffortLevel, available: readonly string[] | undefined): HarnessEffortLevel | undefined {
  if (!available || available.length === 0) return undefined;
  const availableSet = new Set(available.map((v) => v.trim().toLowerCase()).filter(Boolean));
  if (availableSet.has(wanted)) return wanted;
  const targetIdx = EFFORT_ORDER.indexOf(wanted);
  let best: HarnessEffortLevel | undefined;
  let bestDist = 99;
  for (const level of EFFORT_ORDER) {
    if (!availableSet.has(level)) continue;
    const dist = Math.abs(EFFORT_ORDER.indexOf(level) - targetIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = level;
    }
  }
  return best;
}

const EFFORT_SET = new Set<string>(EFFORT_ORDER);

function buildEffortToVariantMap(
  variantEffortMap: Record<string, string>,
  availableByLower: Map<string, string>,
): Map<HarnessEffortLevel, string> {
  const effortToVariant = new Map<HarnessEffortLevel, string>();
  for (const [rawKey, rawVal] of Object.entries(variantEffortMap)) {
    const k = rawKey.trim().toLowerCase();
    const v = rawVal.trim().toLowerCase();
    const mapped =
      EFFORT_SET.has(k) && availableByLower.has(v)
        ? ([k as HarnessEffortLevel, availableByLower.get(v)!] as const)
        : EFFORT_SET.has(v) && availableByLower.has(k)
          ? ([v as HarnessEffortLevel, availableByLower.get(k)!] as const)
          : null;
    if (mapped && !effortToVariant.has(mapped[0])) {
      effortToVariant.set(mapped[0], mapped[1]);
    }
  }
  return effortToVariant;
}

function resolveVariantOverride(
  wanted: HarnessEffortLevel,
  available: readonly string[] | undefined,
  variantEffortMap?: Record<string, string>,
): string | undefined {
  if (!available || available.length === 0) return undefined;
  const availableByLower = new Map<string, string>();
  for (const raw of available) {
    const key = raw.trim().toLowerCase();
    if (key && !availableByLower.has(key)) {
      availableByLower.set(key, raw);
    }
  }
  if (availableByLower.size === 0) return undefined;

  if (variantEffortMap) {
    const effortToVariant = buildEffortToVariantMap(variantEffortMap, availableByLower);
    const matched = effortToVariant.size > 0 ? clampEffort(wanted, [...effortToVariant.keys()]) : undefined;
    if (matched) return effortToVariant.get(matched);
  }

  const clamped = clampEffort(wanted, available);
  return clamped ? availableByLower.get(clamped) : undefined;
}

/** Normalizes a model identifier by trimming whitespace, stripping `+priority`, and lowercasing. */
export function normalizeModelId(id: string): string {
  return id.trim().replace(/\+priority$/i, "").toLowerCase();
}

function stripModelNamespace(normalizedId: string): string {
  const slashIdx = normalizedId.lastIndexOf("/");
  const afterSlash = slashIdx >= 0 ? normalizedId.slice(slashIdx + 1) : normalizedId;
  return afterSlash.replace(
    /^(?:(?:us|eu|ap|global)\.)?(?:anthropic|openai|google|meta|mistral|amazon|cohere|deepseek|x-?ai|grok|qwen|zhipu|moonshot)\./i,
    "",
  );
}

/** Normalizes provider identifiers while preserving host-specific channel providers. */
export function normalizeProviderName(provider?: string): string | null {
  const norm = provider?.trim().toLowerCase();
  if (!norm) return null;
  if (norm === "grok" || norm === "x-ai" || norm === "xai") return "xai";
  if (norm === "gemini" || norm === "google") return "google";
  if (norm === "openai") return "openai";
  if (norm === "anthropic") return "anthropic";
  return norm;
}

const FAST_TIER_CUE_RE = /(?:^|[-_.])(?:hydrogen|luna|haiku|flash|mini|nano|lite|small|fast)(?:$|[-_.])/i;
const FLAGSHIP_TIER_CUE_RE =
  /(?:^|[-_.])(?:astra|opus|ultra|max|pro|sol|carbon)(?:$|[-_.])|^o[134](?:$|[-_.])/i;

function inferExplicitTierFromName(id: string): "fast" | "flagship" | null {
  const n = stripModelNamespace(normalizeModelId(id));
  if (!n) return null;
  // Check lightweight cues before flagship cues so hybrids like `o3-mini` or `gemini-3-pro-lite` stay fast.
  if (FAST_TIER_CUE_RE.test(n)) return "fast";
  if (FLAGSHIP_TIER_CUE_RE.test(n)) return "flagship";
  return null;
}

/** Infers a model's routing tier from naming cues, falling back to `"balanced"`. */
export function inferTierFromName(id: string): ModelTier {
  return inferExplicitTierFromName(id) ?? "balanced";
}

const VENDOR_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:gpt|o[134](?:$|[-_.])|chatgpt|codex|openai(?:$|[-_.]))/i, "openai"],
  [/^(?:claude|anthropic(?:$|[-_.]))/i, "anthropic"],
  [/^(?:gemini|gemma|google(?:$|[-_.]))/i, "google"],
  [/^(?:grok|x-?ai(?:$|[-_.]))/i, "xai"],
  [/^deepseek/i, "deepseek"],
  [/^qwen/i, "qwen"],
  [/^(?:glm|zhipu|z-?ai(?:$|[-_.]))/i, "zhipu"],
  [/^(?:mistral|mixtral|codestral)/i, "mistral"],
  [/^(?:llama|meta-llama|meta(?:$|[-_.]))/i, "meta"],
  [/^(?:kimi|moonshot)/i, "moonshot"],
];

function matchVendorToken(token: string): string | null {
  for (const [pattern, vendor] of VENDOR_PATTERNS) {
    if (pattern.test(token)) return vendor;
  }
  return null;
}

/** Identifies the canonical vendor family for a model ID after stripping provider namespaces. */
export function modelVendor(id: string): string | null {
  const norm = normalizeModelId(id);
  if (!norm) return null;
  const core = stripModelNamespace(norm);
  const direct = matchVendorToken(core);
  if (direct) return direct;
  if (core !== norm) {
    const prefix = norm.slice(0, norm.length - core.length);
    const segments = prefix.split(/[/.]+/).filter(Boolean);
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const segVendor = matchVendorToken(segments[i]!);
      if (segVendor) return segVendor;
    }
  }
  return null;
}

function extractNamespaceProvider(normalizedId: string): string | null {
  const slashIdx = normalizedId.lastIndexOf("/");
  if (slashIdx < 0) return null;
  const lastSeg = normalizedId.slice(0, slashIdx).split("/").filter(Boolean).pop();
  return normalizeProviderName(lastSeg);
}

/** Returns true when two model IDs refer to the same canonical model across case, namespace, or `+priority`. */
export function isSameModelId(a: string, b: string): boolean {
  const na = normalizeModelId(a);
  const nb = normalizeModelId(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (stripModelNamespace(na) !== stripModelNamespace(nb)) return false;
  const prefA = extractNamespaceProvider(na);
  const prefB = extractNamespaceProvider(nb);
  if (prefA && prefB && prefA !== prefB) return false;
  const va = modelVendor(a);
  const vb = modelVendor(b);
  return !va || !vb || va === vb;
}

/** Finds a catalog model entry by exact ID, normalized ID, or namespace-stripped vendor-safe match. */
export function findCatalogModel(
  catalogModels: readonly HarnessCatalogModel[] | undefined,
  modelId: string,
): HarnessCatalogModel | undefined {
  if (!catalogModels || catalogModels.length === 0) return undefined;
  const exact = catalogModels.find((c) => c.id === modelId);
  if (exact) return exact;
  const norm = normalizeModelId(modelId);
  if (!norm) return undefined;
  const byNorm = catalogModels.find((c) => normalizeModelId(c.id) === norm);
  if (byNorm) return byNorm;
  return catalogModels.find((c) => isSameModelId(c.id, modelId));
}

/** Looks up a model profile in the policy bundle by exact normalized ID or bare model name. */
export function findPolicyProfile(policy: HarnessPolicyBundle, modelId: string): ModelTierProfile | undefined {
  const norm = normalizeModelId(modelId);
  const exact = policy.models.find((m) => normalizeModelId(m.id) === norm);
  if (exact) return exact;
  const bare = stripModelNamespace(norm);
  if (bare !== norm) {
    return policy.models.find((m) => normalizeModelId(m.id) === bare);
  }
  return undefined;
}

function resolveTierInfo(
  policy: HarnessPolicyBundle,
  modelId: string,
  catalogTier?: ModelTier,
  tierHint?: ModelTier,
): { tier: ModelTier; known: boolean; profile?: ModelTierProfile } {
  const profile = findPolicyProfile(policy, modelId);
  if (profile) {
    return { tier: profile.tier, known: true, profile };
  }
  const hintedTier = catalogTier ?? tierHint;
  if (hintedTier) {
    return { tier: hintedTier, known: true };
  }
  const explicit = inferExplicitTierFromName(modelId);
  if (explicit) {
    return { tier: explicit, known: true };
  }
  return { tier: "balanced", known: false };
}

function fitsContextWindow(windowTokens: number | undefined, contextTokens: number | undefined): boolean {
  if (!windowTokens || !contextTokens) return true;
  return contextTokens <= windowTokens * 0.6;
}

const TIER_RANK: Record<ModelTier, number> = { fast: 0, balanced: 1, flagship: 2 };

function matchesProviderBoundary(
  opt: HarnessCatalogModel,
  currentOpt: HarnessCatalogModel | undefined,
  currentVendor: string | null,
): boolean {
  const curProv = normalizeProviderName(currentOpt?.provider);
  const optProv = normalizeProviderName(opt.provider);
  if (curProv && optProv) {
    return optProv === curProv;
  }
  if (!curProv && !optProv) {
    const optVendor = modelVendor(opt.id);
    return Boolean(currentVendor && optVendor && optVendor === currentVendor);
  }
  if (!currentOpt && optProv) {
    return Boolean(currentVendor && optProv === currentVendor);
  }
  return false;
}

function filterCrossBoundaryCandidates(params: {
  catalogModels: readonly HarnessCatalogModel[];
  currentModel: string;
  currentOpt?: HarnessCatalogModel;
  currentVendor: string | null;
  policy: HarnessPolicyBundle;
  contextTokens?: number;
}): HarnessCatalogModel[] {
  const { catalogModels, currentModel, currentOpt, currentVendor, policy, contextTokens } = params;
  const hasPriority = /\+priority$/i.test(currentModel);
  return catalogModels.filter((opt) => {
    if (opt.custom) return false;
    if (!matchesProviderBoundary(opt, currentOpt, currentVendor)) return false;
    const optPriority = /\+priority$/i.test(opt.id);
    const optNorm = normalizeModelId(opt.id);
    const priorityOk = hasPriority
      ? optPriority || !catalogModels.some((c) => /\+priority$/i.test(c.id) && normalizeModelId(c.id) === optNorm)
      : !optPriority;
    if (!priorityOk) return false;
    const optWindow = opt.contextWindow ?? findPolicyProfile(policy, opt.id)?.contextWindow;
    return fitsContextWindow(optWindow, contextTokens);
  });
}

function selectCrossBoundaryModel(input: {
  policy: HarnessPolicyBundle;
  wantedTier: ModelTier;
  currentModel: string;
  tierHint?: ModelTier;
  catalogModels?: readonly HarnessCatalogModel[];
  contextTokens?: number;
  scope: "isolated_worker" | "fresh_turn";
}): { model: string; tier: ModelTier; effortLevels?: readonly string[]; variants?: ReadonlyArray<{ id: string }>; reason: string } | null {
  const { policy, wantedTier, currentModel, tierHint, catalogModels, contextTokens, scope } = input;
  if (!catalogModels || catalogModels.length <= 1) return null;

  const currentOpt = findCatalogModel(catalogModels, currentModel);
  if (currentOpt?.custom) return null;

  const currentInfo = resolveTierInfo(policy, currentModel, currentOpt?.tier, tierHint);
  const currentWindow = currentOpt?.contextWindow ?? currentInfo.profile?.contextWindow;
  const currentFitsContext = fitsContextWindow(currentWindow, contextTokens);

  // Preserve the active/selected model whenever it already satisfies the wanted tier or is an unclassified new model.
  if (currentFitsContext && (currentInfo.tier === wantedTier || !currentInfo.known)) {
    return null;
  }

  const currentVendor = modelVendor(currentModel);
  if (!currentOpt?.provider && !currentVendor) {
    return null;
  }

  const candidates = filterCrossBoundaryCandidates({
    catalogModels,
    currentModel,
    currentOpt,
    currentVendor,
    policy,
    contextTokens,
  });
  if (candidates.length === 0) return null;

  const scored = candidates.map((opt) => {
    const info = resolveTierInfo(policy, opt.id, opt.tier);
    const excludedDowngrade = info.profile?.excludeFromAutoDowngrade === true && !isSameModelId(opt.id, currentModel);
    const preferredIso = scope === "isolated_worker" && info.profile?.preferredForIsolated === true ? 1 : 0;
    return { opt, tier: info.tier, excludedDowngrade, preferredIso };
  });

  // Never downgrade into models explicitly marked excludeFromAutoDowngrade.
  const eligible = scored.filter((item) => !(item.excludedDowngrade && TIER_RANK[item.tier] <= TIER_RANK[wantedTier]));
  const pool = eligible.length > 0 ? eligible : scored;

  const exactTier = pool.filter((p) => p.tier === wantedTier);
  const picked =
    (scope === "isolated_worker" ? exactTier.sort((a, b) => b.preferredIso - a.preferredIso)[0] : exactTier[0]) ??
    pool.sort((a, b) => {
      const da = Math.abs(TIER_RANK[a.tier] - TIER_RANK[wantedTier]);
      const db = Math.abs(TIER_RANK[b.tier] - TIER_RANK[wantedTier]);
      return da !== db ? da - db : TIER_RANK[b.tier] - TIER_RANK[a.tier];
    })[0];

  if (!picked || isSameModelId(picked.opt.id, currentModel)) return null;
  const pickedDist = Math.abs(TIER_RANK[picked.tier] - TIER_RANK[wantedTier]);
  const currentDist = Math.abs(TIER_RANK[currentInfo.tier] - TIER_RANK[wantedTier]);
  if (currentFitsContext && pickedDist >= currentDist) {
    return null;
  }
  return {
    model: picked.opt.id,
    tier: picked.tier,
    effortLevels: picked.opt.effortLevels,
    variants: picked.opt.variants,
    reason: `${scope}:${wantedTier}`,
  };
}

function resolvePlanReadOnlyEffort(difficulty: TaskDifficulty, hasExistingProject?: boolean): HarnessEffortLevel {
  if (hasExistingProject === true) {
    if (difficulty === "deep_reasoning") return "high";
    if (difficulty === "complex") return "medium";
    return "low";
  }
  return difficulty === "deep_reasoning" ? "medium" : "low";
}

function boostEffortOneStep(effort: HarnessEffortLevel): HarnessEffortLevel {
  if (effort === "none") return "minimal";
  if (effort === "minimal") return "low";
  if (effort === "low") return "medium";
  if (effort === "medium") return "high";
  return effort;
}

function resolveEffectiveDifficulty(
  difficulty: TaskDifficulty,
  difficultyP: number,
  minConfidence: number,
): TaskDifficulty {
  if (difficulty === "trivial") return "trivial";
  return difficultyP >= minConfidence ? difficulty : "standard";
}

function resolveTargetTier(
  scope: "isolated_worker" | "fresh_turn",
  activeRule: { isolatedTier: ModelTier; freshStartTier: ModelTier },
  effectiveDifficulty: TaskDifficulty,
  executionKind?: ExecutionKind,
): ModelTier {
  const baseTier = scope === "isolated_worker" ? activeRule.isolatedTier : activeRule.freshStartTier;
  if (executionKind !== "research_or_audit" || scope !== "isolated_worker" || effectiveDifficulty === "trivial") {
    return baseTier;
  }
  if (baseTier === "fast") return "balanced";
  if (effectiveDifficulty === "complex" && baseTier === "balanced") return "flagship";
  return baseTier;
}

function resolveWantedEffort(
  input: Pick<PolicyEvaluationInput, "scope" | "planReadOnly" | "hasExistingProject" | "executionKind">,
  effectiveDifficulty: TaskDifficulty,
  activeRule: { isolatedEffort: HarnessEffortLevel; intraThreadEffort: HarnessEffortLevel },
): HarnessEffortLevel {
  let base: HarnessEffortLevel;
  if (input.scope === "isolated_worker") {
    base = activeRule.isolatedEffort;
  } else if (input.planReadOnly) {
    base = resolvePlanReadOnlyEffort(effectiveDifficulty, input.hasExistingProject);
  } else {
    base = activeRule.intraThreadEffort;
  }
  if (input.executionKind === "research_or_audit" && effectiveDifficulty !== "trivial") {
    return boostEffortOneStep(base);
  }
  return base;
}

function resolveRouteScope(
  scope: PolicyEvaluationInput["scope"],
  hasEffortChange: boolean,
): AutoRouteDecision["scope"] {
  if (scope === "isolated_worker") return "isolated_worker";
  if (scope === "fresh_turn") return "fresh_turn";
  return hasEffortChange ? "intra_thread_effort" : "none";
}

function resolveRouteReason(params: {
  modelOverride?: TurnExecutionPolicy["modelOverride"];
  effortOverride?: TurnExecutionPolicy["effortOverride"];
  variantOverride?: TurnExecutionPolicy["variantOverride"];
  routeScope: AutoRouteDecision["scope"];
  effectiveDifficulty: TaskDifficulty;
  pinnedEffort?: boolean;
}): string {
  if (params.modelOverride) return params.modelOverride.reason;
  const chosenEffort = params.effortOverride ?? params.variantOverride;
  if (chosenEffort) {
    return `${params.routeScope}:${params.effectiveDifficulty}->${chosenEffort}`;
  }
  return params.pinnedEffort ? "pinned_by_user" : "keep_default";
}

/**
 * Pure policy evaluator shared by edge Cloud Worker and local host runtime.
 * Enforces KV-cache preservation inside existing threads while permitting cross-tier
 * model selection at clean session boundaries.
 */
export function evaluateTurnExecutionPolicy(input: PolicyEvaluationInput): TurnExecutionPolicy {
  const policy = input.policy ?? DEFAULT_HARNESS_POLICY;
  const guardrail = policy.engineGuardrails.find((g) => g.driverKind === input.driverKind);
  const disableNativePlanMode = input.planReadOnly ? guardrail?.disableNativePlanMode === true : undefined;

  const rule =
    policy.difficultyRules.find((r) => r.difficulty === input.difficulty) ??
    policy.difficultyRules.find((r) => r.difficulty === "standard") ??
    DEFAULT_HARNESS_POLICY.difficultyRules[1]!;

  const minConfidence = Math.max(rule.minConfidence, policy.thresholds.difficultyMinConfidence);
  const effectiveDifficulty = resolveEffectiveDifficulty(input.difficulty, input.difficultyP, minConfidence);

  const activeRule =
    policy.difficultyRules.find((r) => r.difficulty === effectiveDifficulty) ?? rule;

  if (input.autoRouteEnabled === false) {
    const decision: AutoRouteDecision = {
      applied: false,
      scope: "none",
      difficulty: effectiveDifficulty,
      difficultyP: input.difficultyP,
      reason: "auto_route_disabled",
    };
    return {
      planReadOnly: input.planReadOnly,
      ...(input.volatileInstruction ? { volatileInstruction: input.volatileInstruction } : {}),
      ...(disableNativePlanMode ? { disableNativePlanMode } : {}),
      autoRoute: decision,
    };
  }

  const currentCatalogTier = findCatalogModel(input.catalogModels, input.currentModel)?.tier;
  let targetModel = input.currentModel;
  let targetTier: ModelTier | undefined =
    resolveTierInfo(policy, input.currentModel, currentCatalogTier, input.tierHint).tier;
  let modelOverride: TurnExecutionPolicy["modelOverride"];
  let availableEfforts = input.offeredEffortLevels;
  let availableVariants = input.offeredVariants;

  // Axis B: Cross-boundary strong/weak model allocation ONLY on clean worker/fresh sessions.
  if (!input.pinnedModel && (input.scope === "isolated_worker" || input.scope === "fresh_turn")) {
    const wantedTier = resolveTargetTier(input.scope, activeRule, effectiveDifficulty, input.executionKind);
    const selected = selectCrossBoundaryModel({
      policy,
      wantedTier,
      currentModel: input.currentModel,
      tierHint: input.tierHint,
      catalogModels: input.catalogModels,
      contextTokens: input.contextTokens,
      scope: input.scope,
    });
    if (selected) {
      targetModel = selected.model;
      targetTier = selected.tier;
      modelOverride = {
        model: selected.model,
        tier: selected.tier,
        reason: `${selected.reason}(${effectiveDifficulty})`,
      };
      if (selected.effortLevels?.length) availableEfforts = selected.effortLevels;
      if (selected.variants?.length) availableVariants = selected.variants.map((v) => v.id);
    }
  }

  // Axis A: Reasoning effort / variant allocation.
  const wantedEffort = resolveWantedEffort(input, effectiveDifficulty, activeRule);

  let effortOverride: TurnExecutionPolicy["effortOverride"];
  let variantOverride: TurnExecutionPolicy["variantOverride"];

  if (!input.pinnedEffort) {
    if (input.supportsModelVariants && availableVariants && availableVariants.length > 0) {
      variantOverride = resolveVariantOverride(wantedEffort, availableVariants, guardrail?.defaultVariantEffortMap);
    } else if (availableEfforts && availableEfforts.length > 0) {
      effortOverride = clampEffort(wantedEffort, availableEfforts);
    }
  }

  const routeScope = resolveRouteScope(input.scope, Boolean(effortOverride || variantOverride));

  const applied = Boolean(modelOverride || effortOverride || variantOverride);
  const autoRoute: AutoRouteDecision = {
    applied,
    scope: routeScope,
    difficulty: effectiveDifficulty,
    difficultyP: input.difficultyP,
    ...(targetModel ? { targetModel } : {}),
    ...(targetTier ? { targetTier } : {}),
    ...(effortOverride ? { targetEffort: effortOverride } : {}),
    ...(variantOverride ? { targetVariant: variantOverride } : {}),
    ...(input.pinnedEffort || input.pinnedModel ? { pinnedByUser: true } : {}),
    reason: resolveRouteReason({
      modelOverride,
      effortOverride,
      variantOverride,
      routeScope,
      effectiveDifficulty,
      pinnedEffort: input.pinnedEffort,
    }),
  };

  return {
    planReadOnly: input.planReadOnly,
    ...(input.volatileInstruction ? { volatileInstruction: input.volatileInstruction } : {}),
    ...(disableNativePlanMode ? { disableNativePlanMode } : {}),
    ...(modelOverride ? { modelOverride } : {}),
    ...(effortOverride ? { effortOverride } : {}),
    ...(variantOverride ? { variantOverride } : {}),
    autoRoute,
  };
}

export interface CascadeEscalationPolicyInput {
  policy?: HarnessPolicyBundle;
  driverKind: string;
  instanceId?: string;
  currentModel: string;
  difficulty?: TaskDifficulty;
  difficultyP?: number;
  pinnedEffort?: boolean;
  pinnedModel?: boolean;
  contextTokens?: number;
  offeredEffortLevels?: readonly string[];
  offeredVariants?: readonly string[];
  supportsModelVariants?: boolean;
  catalogModels?: readonly HarnessCatalogModel[];
  candidateModels?: readonly HarnessCatalogModel[];
  eligibleSourceTiers?: readonly CascadeSourceTier[];
  targetTier?: "flagship";
}

export interface CascadeEscalationPolicyResult {
  fromModel: string;
  fromTier: CascadeSourceTier;
  toModel: string;
  toTier: "flagship";
  reason: string;
  policy: TurnExecutionPolicy;
}

function resolveCascadeEffortOrVariant(params: {
  guardrail?: HarnessPolicyBundle["engineGuardrails"][number];
  targetEfforts?: readonly string[];
  targetVariants?: readonly string[];
  pinnedEffort?: boolean;
  supportsModelVariants?: boolean;
}): { effortOverride?: HarnessEffortLevel; variantOverride?: string } {
  if (params.pinnedEffort) return {};
  const wanted: HarnessEffortLevel = "high";
  const hasVariants = Boolean(params.targetVariants?.length);
  const hasEfforts = Boolean(params.targetEfforts?.length);
  if (hasVariants && (params.supportsModelVariants || !hasEfforts)) {
    const variantOverride = resolveVariantOverride(
      wanted,
      params.targetVariants,
      params.guardrail?.defaultVariantEffortMap,
    );
    return variantOverride ? { variantOverride } : {};
  }
  if (hasEfforts) {
    const effortOverride = clampEffort(wanted, params.targetEfforts);
    return effortOverride ? { effortOverride } : {};
  }
  return {};
}

function pickFirstNonEmpty<T>(
  ...lists: ReadonlyArray<readonly T[] | undefined>
): readonly T[] | undefined {
  for (const list of lists) {
    if (list && list.length > 0) return list;
  }
  return undefined;
}

function resolveCascadeSourceTier(params: {
  policy: HarnessPolicyBundle;
  currentModel: string;
  currentCatalogOpt?: HarnessCatalogModel;
  targetTier: "flagship";
  eligibleSourceTiers?: readonly CascadeSourceTier[];
}): CascadeSourceTier | null {
  if (params.currentCatalogOpt?.custom) return null;
  const allowedSources: readonly CascadeSourceTier[] =
    params.eligibleSourceTiers ?? ["fast", "balanced"];
  // Never trust caller tierHint when classifying Worker 1's actual model.
  const currentInfo = resolveTierInfo(
    params.policy,
    params.currentModel,
    params.currentCatalogOpt?.tier,
  );
  if (
    !currentInfo.known ||
    currentInfo.tier === "flagship" ||
    TIER_RANK[currentInfo.tier] >= TIER_RANK[params.targetTier]
  ) {
    return null;
  }
  return allowedSources.includes(currentInfo.tier) ? currentInfo.tier : null;
}

function selectCascadeTargetModel(params: {
  policy: HarnessPolicyBundle;
  targetTier: "flagship";
  currentModel: string;
  currentOpt?: HarnessCatalogModel;
  candidateModels: readonly HarnessCatalogModel[];
  contextTokens?: number;
}): {
  model: string;
  tier: "flagship";
  effortLevels?: readonly string[];
  variants?: ReadonlyArray<{ id: string }>;
} | null {
  if (params.candidateModels.length === 0) return null;
  const currentVendor = modelVendor(params.currentModel);
  if (!params.currentOpt?.provider && !currentVendor) {
    return null;
  }
  const candidates = filterCrossBoundaryCandidates({
    catalogModels: params.candidateModels,
    currentModel: params.currentModel,
    currentOpt: params.currentOpt,
    currentVendor,
    policy: params.policy,
    contextTokens: params.contextTokens,
  }).filter((opt) => !isSameModelId(opt.id, params.currentModel));
  if (candidates.length === 0) return null;

  const picked = candidates
    .map((opt) => {
      const info = resolveTierInfo(params.policy, opt.id, opt.tier);
      const preferredIso = info.profile?.preferredForIsolated === true ? 1 : 0;
      return { opt, tier: info.tier, preferredIso };
    })
    .filter((item) => item.tier === params.targetTier)
    .sort((a, b) => b.preferredIso - a.preferredIso)[0];

  if (!picked) return null;
  return {
    model: picked.opt.id,
    tier: "flagship",
    effortLevels: picked.opt.effortLevels,
    variants: picked.opt.variants,
  };
}

function buildCascadeTurnPolicy(params: {
  targetModel: string;
  targetTier: "flagship";
  reason: string;
  difficulty: TaskDifficulty;
  difficultyP: number;
  effortOverride?: HarnessEffortLevel;
  variantOverride?: string;
  pinnedEffort?: boolean;
  safeInstanceId?: string;
}): TurnExecutionPolicy {
  return {
    planReadOnly: false,
    modelOverride: {
      model: params.targetModel,
      tier: params.targetTier,
      reason: params.reason,
      ...(params.safeInstanceId ? { instanceId: params.safeInstanceId } : {}),
    },
    ...(params.effortOverride ? { effortOverride: params.effortOverride } : {}),
    ...(params.variantOverride ? { variantOverride: params.variantOverride } : {}),
    autoRoute: {
      applied: true,
      scope: "isolated_worker",
      difficulty: params.difficulty,
      difficultyP: params.difficultyP,
      targetModel: params.targetModel,
      targetTier: params.targetTier,
      ...(params.effortOverride ? { targetEffort: params.effortOverride } : {}),
      ...(params.variantOverride ? { targetVariant: params.variantOverride } : {}),
      ...(params.pinnedEffort ? { pinnedByUser: true } : {}),
      ...(params.safeInstanceId ? { targetInstanceId: params.safeInstanceId } : {}),
      reason: params.reason,
    },
  };
}

/**
 * Pure cache-safe selector for Stage 3 isolated-worker cascade escalation.
 * Evaluates Worker 1's actual model without main-thread `tierHint` interference
 * and returns a `flagship` boundary override only when a strictly stronger
 * same-provider candidate is eligible.
 */
export function selectCascadeEscalationPolicy(
  input: CascadeEscalationPolicyInput,
): CascadeEscalationPolicyResult | null {
  if (input.pinnedModel) return null;
  const currentModel = input.currentModel.trim();
  if (!currentModel) return null;

  const policy = input.policy ?? DEFAULT_HARNESS_POLICY;
  const targetTier = input.targetTier ?? "flagship";
  const catalog = input.catalogModels ?? [];
  const candidatePool = input.candidateModels ?? catalog;
  const currentCatalogOpt =
    findCatalogModel(catalog, currentModel) ?? findCatalogModel(candidatePool, currentModel);

  const fromTier = resolveCascadeSourceTier({
    policy,
    currentModel,
    currentCatalogOpt,
    targetTier,
    eligibleSourceTiers: input.eligibleSourceTiers,
  });
  if (!fromTier) return null;

  const selected = selectCascadeTargetModel({
    policy,
    targetTier,
    currentModel,
    currentOpt: currentCatalogOpt,
    candidateModels: candidatePool,
    contextTokens: input.contextTokens,
  });
  if (!selected) return null;

  const targetProfile = findPolicyProfile(policy, selected.model);
  const targetEfforts = pickFirstNonEmpty(
    selected.effortLevels,
    targetProfile?.effortLevels,
    input.offeredEffortLevels,
  );
  const targetVariants = pickFirstNonEmpty(
    selected.variants?.map((v) => v.id),
    targetProfile?.variants,
    input.offeredVariants,
  );
  const guardrail = policy.engineGuardrails.find((g) => g.driverKind === input.driverKind);
  const { effortOverride, variantOverride } = resolveCascadeEffortOrVariant({
    guardrail,
    targetEfforts,
    targetVariants,
    pinnedEffort: input.pinnedEffort,
    supportsModelVariants: input.supportsModelVariants,
  });

  const rawInstanceId = input.instanceId?.trim();
  const safeInstanceId = rawInstanceId && rawInstanceId.length <= 128 ? rawInstanceId : undefined;
  const reason = `cascade:${fromTier}->${selected.tier}`;
  const difficulty = input.difficulty ?? "complex";
  const difficultyP =
    typeof input.difficultyP === "number" && Number.isFinite(input.difficultyP)
      ? Math.min(1, Math.max(0, input.difficultyP))
      : 0.8;

  const turnPolicy = buildCascadeTurnPolicy({
    targetModel: selected.model,
    targetTier: selected.tier,
    reason,
    difficulty,
    difficultyP,
    effortOverride,
    variantOverride,
    pinnedEffort: input.pinnedEffort,
    safeInstanceId,
  });

  return {
    fromModel: currentModel,
    fromTier,
    toModel: selected.model,
    toTier: "flagship",
    reason,
    policy: turnPolicy,
  };
}
