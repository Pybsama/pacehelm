import { z } from "zod";
import { ROUTING_STRATEGIES, type RoutingStrategy } from "./policy-schema.ts";

export const MANAGED_ROUTING_SOURCES = ["bot", "group", "department", "off"] as const;
export type ManagedRoutingSource = (typeof MANAGED_ROUTING_SOURCES)[number];

/** Group- or department-level default managed routing setting. */
export const GroupManagedRoutingConfigSchema = z.strictObject({
  managed: z.boolean(),
  strategy: z.enum(ROUTING_STRATEGIES).optional(),
});
export type GroupManagedRoutingConfig = z.infer<typeof GroupManagedRoutingConfigSchema>;

/** Per-bot explicit override; `null` or `undefined` inherits from the enclosing group. */
export type BotManagedRoutingOverride = boolean | null;

/** Resolved pure routing policy returned by `resolveManagedRoutingPolicy`. */
export const ManagedRoutingResolutionSchema = z.strictObject({
  managed: z.boolean(),
  strategy: z.enum(ROUTING_STRATEGIES),
  source: z.enum(["bot", "group", "off"]),
  overridden: z.boolean(),
});
export type ManagedRoutingResolution = z.infer<typeof ManagedRoutingResolutionSchema>;

/** Host/UI state view carrying effective policy, provenance label, and group defaults. */
export const ManagedRoutingStateViewSchema = z.strictObject({
  managed: z.boolean(),
  strategy: z.enum(ROUTING_STRATEGIES),
  source: z.enum(MANAGED_ROUTING_SOURCES),
  overridden: z.boolean(),
  groupManaged: z.boolean().optional(),
  groupStrategy: z.enum(ROUTING_STRATEGIES).optional(),
});
export type ManagedRoutingStateView = z.infer<typeof ManagedRoutingStateViewSchema>;

export interface ResolveManagedRoutingPolicyInput {
  globalEnabled: boolean;
  groupConfig?: GroupManagedRoutingConfig | null;
  botOverride?: boolean | null;
  botStrategy?: RoutingStrategy;
  defaultStrategy?: RoutingStrategy;
  defaultManagedWhenUnconfigured?: boolean;
}

const VALID_STRATEGIES: ReadonlySet<string> = new Set(ROUTING_STRATEGIES);

/** Normalizes arbitrary strategy values to a supported `RoutingStrategy`. */
export function normalizeRoutingStrategy(raw: unknown, fallback: RoutingStrategy = "balanced"): RoutingStrategy {
  if (typeof raw === "string" && VALID_STRATEGIES.has(raw)) {
    return raw as RoutingStrategy;
  }
  return fallback;
}

/**
 * Pure inheritance resolver combining global enablement, group/department defaults,
 * and explicit per-bot overrides while preserving unconfigured Stage 1 defaults.
 */
export function resolveManagedRoutingPolicy(input: ResolveManagedRoutingPolicyInput): ManagedRoutingResolution {
  const fallbackStrategy = normalizeRoutingStrategy(input.defaultStrategy, "balanced");
  if (!input.globalEnabled) {
    return { managed: false, strategy: "balanced", source: "off", overridden: false };
  }

  const groupConfig = input.groupConfig ?? undefined;
  if (input.botOverride === false) {
    return {
      managed: false,
      strategy: "balanced",
      source: "off",
      overridden: groupConfig?.managed === true,
    };
  }

  const groupStrategy = groupConfig?.strategy !== undefined ? normalizeRoutingStrategy(groupConfig.strategy, fallbackStrategy) : undefined;
  const botStrategy = input.botStrategy !== undefined ? normalizeRoutingStrategy(input.botStrategy, fallbackStrategy) : undefined;
  if (input.botOverride === true) {
    const resolvedStrategy = botStrategy ?? groupStrategy ?? fallbackStrategy;
    const strategyDiffersFromGroup =
      groupConfig?.managed === true && groupStrategy !== undefined && resolvedStrategy !== groupStrategy;
    return {
      managed: true,
      strategy: resolvedStrategy,
      source: "bot",
      overridden: groupConfig?.managed !== true || strategyDiffersFromGroup,
    };
  }

  if (!groupConfig) {
    if (input.defaultManagedWhenUnconfigured !== false) {
      return {
        managed: true,
        strategy: botStrategy ?? fallbackStrategy,
        source: "bot",
        overridden: false,
      };
    }
    return { managed: false, strategy: "balanced", source: "off", overridden: false };
  }

  if (groupConfig.managed) {
    const effectiveGroupStrategy = groupStrategy ?? fallbackStrategy;
    if (botStrategy !== undefined && botStrategy !== effectiveGroupStrategy) {
      return {
        managed: true,
        strategy: botStrategy,
        source: "bot",
        overridden: true,
      };
    }
    return {
      managed: true,
      strategy: effectiveGroupStrategy,
      source: "group",
      overridden: false,
    };
  }

  return { managed: false, strategy: "balanced", source: "off", overridden: false };
}

/** Maps a pure `ManagedRoutingResolution` into a host/UI state view with optional group context. */
export function buildManagedRoutingStateView(
  resolution: ManagedRoutingResolution,
  options?: {
    groupConfig?: GroupManagedRoutingConfig | null;
    groupSourceLabel?: "group" | "department";
  },
): ManagedRoutingStateView {
  const mappedSource: ManagedRoutingSource =
    resolution.source === "group" && options?.groupSourceLabel === "department" ? "department" : resolution.source;
  const groupConfig = options?.groupConfig ?? undefined;
  const groupStrategy =
    groupConfig?.strategy !== undefined ? normalizeRoutingStrategy(groupConfig.strategy, "balanced") : undefined;

  return {
    managed: resolution.managed,
    strategy: resolution.strategy,
    source: mappedSource,
    overridden: resolution.overridden,
    ...(groupConfig !== undefined ? { groupManaged: groupConfig.managed } : {}),
    ...(groupStrategy !== undefined ? { groupStrategy } : {}),
  };
}
