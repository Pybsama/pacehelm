import { useSyncExternalStore } from "react";
import en from "./locales/en.json";
import zhHans from "./locales/zh-Hans.json";
import zhHant from "./locales/zh-Hant.json";
import { activeHarnessLocale, subscribeHarnessLocale } from "./transport";

export type LifecycleLocale = "en" | "zh-Hans" | "zh-Hant";
export const SUPPORTED_LIFECYCLE_LOCALES: readonly LifecycleLocale[] = ["en", "zh-Hans", "zh-Hant"] as const;

export type LifecycleLocaleKey = keyof typeof en;
export type LifecycleLocalePack = Record<LifecycleLocaleKey, string>;

const EN_PACK: LifecycleLocalePack = en;
const ZH_HANS_PACK: LifecycleLocalePack = zhHans;
const ZH_HANT_PACK: LifecycleLocalePack = zhHant;

export const LIFECYCLE_LOCALE_PACKS: Readonly<Record<LifecycleLocale, LifecycleLocalePack>> = {
  en: EN_PACK,
  "zh-Hans": ZH_HANS_PACK,
  "zh-Hant": ZH_HANT_PACK,
};

/**
 * Normalizes arbitrary host/BCP-47/POSIX locale tags to Tier-1 canonical codes:
 * `en` (en-*), `zh-Hans` (zh, zh-CN, zh-SG, zh-Hans-*), `zh-Hant` (zh-TW, zh-HK, zh-MO, zh-Hant-*),
 * defaulting any unrecognized tag to `en`.
 */
export function normalizeLifecycleLocale(tag: string | null | undefined): LifecycleLocale {
  if (typeof tag !== "string") return "en";
  const cleaned = tag.trim().split(/[.@]/, 1)[0]?.replaceAll("_", "-").toLowerCase() ?? "";
  if (!cleaned) return "en";

  const parts = cleaned.split("-").filter(Boolean);
  const lang = parts[0];
  if (lang === "en") return "en";
  if (lang !== "zh") return "en";

  // Stop before single-character BCP-47 extension/private-use singletons (e.g. -u-, -x-).
  const coreParts: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.length === 1) break;
    coreParts.push(part);
  }

  if (coreParts.includes("hant")) return "zh-Hant";
  if (coreParts.includes("hans")) return "zh-Hans";
  if (coreParts.includes("tw") || coreParts.includes("hk") || coreParts.includes("mo")) return "zh-Hant";
  if (coreParts.includes("cn") || coreParts.includes("sg")) return "zh-Hans";
  return "zh-Hans";
}

/** Returns the active normalized Tier-1 locale resolved from the host UI binding. */
export function activeLifecycleLocale(): LifecycleLocale {
  return normalizeLifecycleLocale(activeHarnessLocale());
}

/** Subscribes React views to live host UI locale changes without modifying host locale bundles. */
export function useLifecycleLocale(): LifecycleLocale {
  return useSyncExternalStore(subscribeHarnessLocale, activeLifecycleLocale, () => "en");
}

export function tLifecycle(
  key: LifecycleLocaleKey,
  params?: Record<string, string | number>,
  locale?: string | null,
): string {
  const resolved = locale === undefined ? activeLifecycleLocale() : normalizeLifecycleLocale(locale);
  const pack = LIFECYCLE_LOCALE_PACKS[resolved];
  const template =
    (Object.hasOwn(pack, key) ? pack[key] : undefined) ??
    (Object.hasOwn(EN_PACK, key) ? EN_PACK[key] : undefined) ??
    String(key);
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : `{${name}}`,
  );
}
