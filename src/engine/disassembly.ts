/**
 * The disassembly maths.
 *
 * Every formula here mirrors Module:Disassembly material calculator on the
 * RuneScape Wiki, so the numbers this plugin shows match the numbers players
 * see on the wiki. The two rules that matter most, and are easy to get wrong:
 *
 *   1. CATEGORY materials are reduced by junk:
 *        expected = (1 - junk/100) x chance x compQty
 *   2. SPECIAL materials are rolled separately and are NOT reduced by junk:
 *        expected = quantity x chance
 *
 * A calculator that quietly gets these wrong is worse than no calculator, so
 * the unit tests pin both paths against worked examples.
 */

import type {
  Dataset,
  DatasetItem,
  DatasetRecipe,
} from '../data/schema.ts';

/** A single item's latest prices, as returned by /api/v2/rs/latest. */
export interface PriceQuote {
  /** Most recent instant-BUY price — what you pay to buy now. */
  high?: number;
  highTime?: number;
  /** Most recent instant-SELL price — what you get selling now. */
  low?: number;
  lowTime?: number;
}

export type PriceMap = Record<string, PriceQuote>;
export type VolumeMap = Record<string, number>;

/**
 * Which side of the book to cost items at.
 * You are BUYING items to disassemble, so `high` (instant-buy) is the honest
 * default; `low` is the optimistic "I'll wait for my offer" case.
 */
export type PriceBasis = 'high' | 'low' | 'mid';

export interface EngineOptions {
  /**
   * Master Invention raises uncommon/rare/ancient material chances by 20%,
   * with common materials absorbing the difference.
   */
  masterInvention: boolean;
  priceBasis: PriceBasis;
  /** Drop items trading below this many units per day. 0 disables the filter. */
  minDailyVolume: number;
  /** Drop items whose 4-hour buy limit is below this. 0 disables the filter. */
  minBuyLimit: number;
}

export const DEFAULT_OPTIONS: EngineOptions = {
  masterInvention: false,
  priceBasis: 'high',
  minDailyVolume: 0,
  minBuyLimit: 0,
};

/** The wiki's throughput assumption for disassembly, used for time estimates. */
export const DISASSEMBLIES_PER_HOUR = 3000;

/**
 * Junk chance as a percentage, from the item's Invention item level.
 * Below 75 it is a straight line; 75-89 is a lookup; 90+ yields no junk.
 */
const JUNK_75_TO_89: Record<number, number> = {
  75: 4.2, 76: 3.8, 77: 3.4, 78: 3.0, 79: 2.7,
  80: 2.3, 81: 2.0, 82: 1.7, 83: 1.4, 84: 1.2,
  85: 1.0, 86: 0.8, 87: 0.6, 88: 0.4, 89: 0.3,
};

export function junkChancePercent(itemLevel: number): number {
  const lv = Number.isFinite(itemLevel) ? itemLevel : 1;
  if (lv >= 90) return 0;
  if (lv >= 75) return JUNK_75_TO_89[Math.floor(lv)] ?? 0;
  return 100 - 1.1 * lv;
}

/** Pick the gp price for an item under the chosen basis. */
export function priceOf(quote: PriceQuote | undefined, basis: PriceBasis): number | undefined {
  if (!quote) return undefined;
  const { high, low } = quote;
  if (basis === 'high') return high ?? low;
  if (basis === 'low') return low ?? high;
  if (high !== undefined && low !== undefined) return (high + low) / 2;
  return high ?? low;
}

/** How stale the quote is, in seconds, or undefined if unknown. */
export function quoteAgeSeconds(quote: PriceQuote | undefined, now = Date.now()): number | undefined {
  if (!quote) return undefined;
  const times = [quote.highTime, quote.lowTime].filter((t): t is number => typeof t === 'number');
  if (times.length === 0) return undefined;
  return Math.max(0, Math.floor(now / 1000) - Math.max(...times));
}

export interface MaterialYield {
  /** Expected units of the material per single disassembly action. */
  expectedPerDisassembly: number;
  /** Probability the material is produced at all (per roll), 0..1. */
  chance: number;
  /** Materials granted when the roll succeeds. */
  quantityPerHit: number;
  /** True when the material comes from the item's special list. */
  viaSpecial: boolean;
  /** True when the wiki records the special material but not its chance. */
  chanceUnknown: boolean;
}

/**
 * Expected yield of one material from one disassembly of one item.
 *
 * An item can supply a material through its category table, through its special
 * list, or (rarely) both — the two are independent rolls, so they add.
 */
export function materialYield(
  dataset: Dataset,
  item: DatasetItem,
  materialKey: string,
  options: EngineOptions = DEFAULT_OPTIONS,
): MaterialYield {
  let expected = 0;
  let chance = 0;
  let quantityPerHit = 0;
  let viaSpecial = false;
  let chanceUnknown = false;

  // --- Special materials: independent roll, unaffected by junk ---
  const special = item.specials?.find((s) => s.key === materialKey);
  if (special) {
    viaSpecial = true;
    quantityPerHit = special.quantity;
    if (special.chance === undefined) {
      chanceUnknown = true;
    } else {
      chance = special.chance;
      expected += special.quantity * special.chance;
    }
  }

  // --- Category materials: reduced by junk ---
  const category = item.category ? dataset.categories[item.category] : undefined;
  const weight = category?.weights[materialKey];
  if (category && weight !== undefined && category.total > 0) {
    let categoryChance = weight / category.total;

    if (options.masterInvention) {
      const rarity = dataset.materials[materialKey]?.rarity ?? 'common';
      // Uncommon/rare/ancient get a flat 1.2x; commons take the balancing
      // modifier so the distribution still sums correctly.
      categoryChance =
        rarity === 'common'
          ? Math.min(1, categoryChance * category.masterModifier)
          : Math.min(1, categoryChance * 1.2);
    }

    const junkMultiplier = 1 - item.junk / 100;
    expected += junkMultiplier * categoryChance * item.compQty;
    chance += categoryChance;
    if (quantityPerHit === 0) quantityPerHit = item.compQty;
  }

  return { expectedPerDisassembly: expected, chance, quantityPerHit, viaSpecial, chanceUnknown };
}

export interface ComponentSource {
  item: DatasetItem;
  yield: MaterialYield;
  /** gp paid per disassembly action (price x itemQty). */
  pricePerDisassembly: number;
  unitPrice: number;
  /** The headline number: gp per unit of the wanted material. */
  costPerComponent: number;
  dailyVolume?: number;
  buyLimit?: number;
  /** Seconds since the price used was last observed. */
  priceAgeSeconds?: number;
}

/**
 * Rank every tradeable item that can yield `materialKey`, cheapest first.
 *
 * Items with no live price, no yield, or that fail the liquidity filters are
 * excluded — but the caller is told how many were dropped, because silently
 * truncating a ranking reads as "this is everything" when it isn't.
 */
export function rankComponentSources(
  dataset: Dataset,
  materialKey: string,
  prices: PriceMap,
  volumes: VolumeMap,
  options: EngineOptions = DEFAULT_OPTIONS,
): { sources: ComponentSource[]; excluded: { noPrice: number; illiquid: number; unknownChance: number } } {
  const sources: ComponentSource[] = [];
  const excluded = { noPrice: 0, illiquid: 0, unknownChance: 0 };
  const now = Date.now();

  for (const item of dataset.items) {
    if (item.geId === undefined) continue;

    const y = materialYield(dataset, item, materialKey, options);
    if (y.expectedPerDisassembly <= 0) {
      if (y.chanceUnknown) excluded.unknownChance++;
      continue;
    }

    const quote = prices[String(item.geId)];
    const unitPrice = priceOf(quote, options.priceBasis);
    if (unitPrice === undefined || unitPrice <= 0) {
      excluded.noPrice++;
      continue;
    }

    const dailyVolume = volumes[String(item.geId)];
    if (options.minDailyVolume > 0 && (dailyVolume ?? 0) < options.minDailyVolume) {
      excluded.illiquid++;
      continue;
    }
    if (options.minBuyLimit > 0 && (item.buyLimit ?? 0) < options.minBuyLimit) {
      excluded.illiquid++;
      continue;
    }

    const pricePerDisassembly = unitPrice * item.itemQty;
    const source: ComponentSource = {
      item,
      yield: y,
      unitPrice,
      pricePerDisassembly,
      costPerComponent: pricePerDisassembly / y.expectedPerDisassembly,
    };
    if (dailyVolume !== undefined) source.dailyVolume = dailyVolume;
    if (item.buyLimit !== undefined) source.buyLimit = item.buyLimit;
    const age = quoteAgeSeconds(quote, now);
    if (age !== undefined) source.priceAgeSeconds = age;

    sources.push(source);
  }

  sources.sort((a, b) => a.costPerComponent - b.costPerComponent);
  return { sources, excluded };
}

export interface AcquisitionPlan {
  source: ComponentSource;
  /** Materials still wanted from this source. */
  targetQuantity: number;
  /** Disassembly actions needed, in expectation. */
  disassembliesNeeded: number;
  /** Items to buy — disassemblies x itemQty, rounded up. */
  itemsToBuy: number;
  estimatedCost: number;
  /** 4-hour buy-limit windows needed to acquire that many items. */
  buyLimitWindows?: number;
  /** Share of one day's trade volume this represents. */
  volumeShare?: number;
  estimatedHours: number;
}

/**
 * Turn "I need N of this material" into "buy this many of that item".
 *
 * Quantities are EXPECTED values — disassembly is random, so buying exactly
 * `itemsToBuy` lands you at the target on average, not reliably. The UI says so.
 */
export function planAcquisition(source: ComponentSource, targetQuantity: number): AcquisitionPlan {
  const disassembliesNeeded = targetQuantity / source.yield.expectedPerDisassembly;
  const itemsToBuy = Math.ceil(disassembliesNeeded * source.item.itemQty);
  const plan: AcquisitionPlan = {
    source,
    targetQuantity,
    disassembliesNeeded,
    itemsToBuy,
    estimatedCost: itemsToBuy * source.unitPrice,
    estimatedHours: disassembliesNeeded / DISASSEMBLIES_PER_HOUR,
  };
  if (source.buyLimit !== undefined && source.buyLimit > 0) {
    plan.buyLimitWindows = Math.ceil(itemsToBuy / source.buyLimit);
  }
  if (source.dailyVolume !== undefined && source.dailyVolume > 0) {
    plan.volumeShare = itemsToBuy / source.dailyVolume;
  }
  return plan;
}

/**
 * Pick the source that actually costs least for the quantity wanted.
 *
 * This is deliberately NOT just `sources[0]`. Cost-per-component is the right
 * way to COMPARE sources, but it ignores lumpiness: a crate yielding 100
 * components in one purchase can win on cost-per-component and still be the
 * more expensive choice when you only need 40, because you cannot buy 40% of a
 * crate. Ranking the recommendation by real total spend avoids telling someone
 * to spend 2.8m where 1.2m would do.
 */
export function chooseBestPlan(
  sources: ComponentSource[],
  required: number,
): AcquisitionPlan | undefined {
  let best: AcquisitionPlan | undefined;
  for (const source of sources) {
    const plan = planAcquisition(source, required);
    if (!best || plan.estimatedCost < best.estimatedCost) best = plan;
  }
  return best;
}

export interface RecipeRequirement {
  materialKey: string;
  materialName: string;
  /** Total units needed for the whole craft. */
  required: number;
  /** Per single output. */
  perUnit: number;
  rarity: string;
  /** Cheapest sources, best first. */
  sources: ComponentSource[];
  /** The recommended buy, based on the cheapest viable source. */
  best?: AcquisitionPlan;
  excluded: { noPrice: number; illiquid: number; unknownChance: number };
}

export interface RecipePlan {
  recipe: DatasetRecipe;
  /** How many of the product to make. */
  quantity: number;
  requirements: RecipeRequirement[];
  /** Sum of the recommended buys. Undefined components are excluded. */
  totalEstimatedCost: number;
  /** Requirements with no priced source at all. */
  unpricedMaterials: string[];
}

/**
 * The headline feature: pick a recipe and a quantity, get a shopping list.
 *
 * For each material the recipe needs, this finds every item that yields it,
 * ranks them by gp per component at live prices, and works out how many of the
 * cheapest one to buy.
 */
export function planRecipe(
  dataset: Dataset,
  recipe: DatasetRecipe,
  quantity: number,
  prices: PriceMap,
  volumes: VolumeMap,
  options: EngineOptions = DEFAULT_OPTIONS,
  sourcesPerMaterial = 12,
): RecipePlan {
  const crafts = Math.max(1, Math.ceil(quantity / Math.max(1, recipe.outputQty)));
  const requirements: RecipeRequirement[] = [];
  const unpricedMaterials: string[] = [];
  let totalEstimatedCost = 0;

  for (const material of recipe.materials) {
    const required = material.quantity * crafts;
    const { sources, excluded } = rankComponentSources(
      dataset,
      material.key,
      prices,
      volumes,
      options,
    );

    const requirement: RecipeRequirement = {
      materialKey: material.key,
      materialName: material.name,
      required,
      perUnit: material.quantity,
      rarity: dataset.materials[material.key]?.rarity ?? 'common',
      sources: sources.slice(0, sourcesPerMaterial),
      excluded,
    };

    const best = chooseBestPlan(sources, required);
    if (best) {
      requirement.best = best;
      totalEstimatedCost += best.estimatedCost;
      // Surface the recommended source even when it did not make the top slice.
      if (!requirement.sources.includes(best.source)) requirement.sources.unshift(best.source);
    } else {
      unpricedMaterials.push(material.name);
    }

    requirements.push(requirement);
  }

  return { recipe, quantity, requirements, totalEstimatedCost, unpricedMaterials };
}

/**
 * Invention XP earned per disassembly is not published as a formula we can
 * trust across all items, so the plugin does not invent one. Where the wiki
 * records XP for a recipe we use that number directly; otherwise we show
 * nothing rather than a guess.
 */
export function recipeExperience(recipe: DatasetRecipe, skill = 'Invention'): number | undefined {
  return recipe.skills.find((s) => s.skill.toLowerCase() === skill.toLowerCase())?.experience;
}
