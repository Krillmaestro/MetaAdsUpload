// Profit — cost assumptions per brand. The real numbers live in
// profit_settings (edited on /profit), never in this file: the repo is public.

export const PROFIT_BRAND = "groundwork";
export const PROFIT_BRAND_LABEL = "Groundwork";

export interface CostMarket {
  key: string;
  label: string;
  /** ISO-2 country codes shipped at this price */
  countries: string[];
  /** Product + shipping for a parcel of 1, 2 and 3 units */
  packs: [number, number, number];
}
export interface OtherProduct {
  /** matches when the SKU or the title contains this (case-insensitive) */
  match: string;
  costPerUnit: number;
}
export interface FixedCost {
  name: string;
  monthly: number;
}
export interface ProfitSettings {
  /** IANA zone the days are cut in — the ad account's, so a day equals Ads Manager's day */
  timezone: string;
  adAccountId: string;
  /** a campaign counts when its name contains one of these (case-insensitive) */
  campaignTerms: string[];
  markets: CostMarket[];
  /** market key used for a country that is in no list */
  fallbackMarket: string;
  /** SKU or title contains one of these → priced from the pack table */
  mainProductMatch: string[];
  otherProducts: OtherProduct[];
  /** used only for an order whose real payment fee is not reported */
  feePct: number;
  feeFixed: number;
  /** subscription app's cut of subscription orders, percent */
  subscriptionFeePct: number;
  /** what a lost chargeback costs on top of the order amount */
  chargebackFee: number;
  fixedCosts: FixedCost[];
}

export const DEFAULT_PROFIT_SETTINGS: ProfitSettings = {
  timezone: "America/Los_Angeles",
  adAccountId: "act_2277004866371824",
  campaignTerms: ["groundwork"],
  markets: [
    { key: "US", label: "USA", countries: ["US"], packs: [0, 0, 0] },
    { key: "UK", label: "Storbritannien", countries: ["GB"], packs: [0, 0, 0] },
    { key: "AU", label: "Australien, Kanada, Nya Zeeland", countries: ["AU", "CA", "NZ"], packs: [0, 0, 0] },
  ],
  fallbackMarket: "AU",
  mainProductMatch: ["gw-", "groundwork"],
  otherProducts: [],
  feePct: 2.9,
  feeFixed: 0.3,
  subscriptionFeePct: 0,
  chargebackFee: 15,
  fixedCosts: [],
};

const num = (v: unknown, fallback: number, min = 0, max = 1e9): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v.replace(",", ".")) : NaN;
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};
const str = (v: unknown, fallback: string, maxLen = 120): string =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, maxLen) : fallback;
const strList = (v: unknown, fallback: string[], maxItems = 30): string[] => {
  if (!Array.isArray(v)) return fallback;
  const out = v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean).slice(0, maxItems);
  return out;
};

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Turn whatever is stored (or posted) into complete, sane settings. */
export function normalizeSettings(raw: unknown): ProfitSettings {
  const d = DEFAULT_PROFIT_SETTINGS;
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;

  const markets: CostMarket[] = Array.isArray(r.markets)
    ? (r.markets as unknown[]).slice(0, 12).flatMap((m, i) => {
        if (!m || typeof m !== "object") return [];
        const o = m as Record<string, unknown>;
        const packs = Array.isArray(o.packs) ? o.packs : [];
        return [{
          key: str(o.key, `M${i + 1}`, 12).toUpperCase(),
          label: str(o.label, str(o.key, `Marknad ${i + 1}`, 12), 60),
          countries: strList(o.countries, []).map((c) => c.toUpperCase().slice(0, 2)),
          packs: [num(packs[0], 0), num(packs[1], 0), num(packs[2], 0)] as [number, number, number],
        }];
      })
    : d.markets;
  const safeMarkets = markets.length ? markets : d.markets;
  const fallbackMarket = str(r.fallbackMarket, d.fallbackMarket, 12).toUpperCase();

  const tz = str(r.timezone, d.timezone, 60);
  const act = str(r.adAccountId, d.adAccountId, 40);

  return {
    timezone: isValidTimezone(tz) ? tz : d.timezone,
    adAccountId: /^act_\d+$/.test(act) ? act : /^\d+$/.test(act) ? `act_${act}` : d.adAccountId,
    campaignTerms: strList(r.campaignTerms, d.campaignTerms).map((t) => t.toLowerCase()),
    markets: safeMarkets,
    fallbackMarket: safeMarkets.some((m) => m.key === fallbackMarket) ? fallbackMarket : safeMarkets[safeMarkets.length - 1].key,
    mainProductMatch: (() => {
      const v = strList(r.mainProductMatch, d.mainProductMatch).map((t) => t.toLowerCase());
      return v.length ? v : d.mainProductMatch;
    })(),
    otherProducts: Array.isArray(r.otherProducts)
      ? (r.otherProducts as unknown[]).slice(0, 40).flatMap((p) => {
          if (!p || typeof p !== "object") return [];
          const o = p as Record<string, unknown>;
          const match = str(o.match, "", 80).toLowerCase();
          return match ? [{ match, costPerUnit: num(o.costPerUnit, 0) }] : [];
        })
      : d.otherProducts,
    feePct: num(r.feePct, d.feePct, 0, 100),
    feeFixed: num(r.feeFixed, d.feeFixed, 0, 100),
    subscriptionFeePct: num(r.subscriptionFeePct, d.subscriptionFeePct, 0, 100),
    chargebackFee: num(r.chargebackFee, d.chargebackFee, 0, 1000),
    fixedCosts: Array.isArray(r.fixedCosts)
      ? (r.fixedCosts as unknown[]).slice(0, 40).flatMap((c) => {
          if (!c || typeof c !== "object") return [];
          const o = c as Record<string, unknown>;
          const name = str(o.name, "", 80);
          return name ? [{ name, monthly: num(o.monthly, 0) }] : [];
        })
      : d.fixedCosts,
  };
}
