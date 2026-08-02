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
 *
 * There is deliberately no pricing here. "Best source" means the best odds of
 * getting the component — nothing in this module touches the Grand Exchange,
 * so the whole tool works offline.
 */

import type { Dataset, DatasetItem, DatasetRecipe } from '../data/schema.ts';

export interface EngineOptions {
  /**
   * Master Invention raises uncommon/rare/ancient material chances by 20%,
   * with common materials absorbing the difference.
   */
  masterInvention: boolean;
  /** Exclude items that cannot be bought on the Grand Exchange. */
  tradeableOnly: boolean;
}

export const DEFAULT_OPTIONS: EngineOptions = {
  masterInvention: false,
  tradeableOnly: true,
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
  /**
   * Expected materials per ITEM consumed, which is the honest comparison when
   * some items are disassembled several at a time.
   */
  perItem: number;
  buyLimit?: number;
}

/**
 * Rank every item that can yield `materialKey`, best first.
 *
 * "Best" is the best ODDS — the highest chance of the component per roll.
 *
 * The obvious alternative, ranking by components-per-item, sounds better and
 * is actively misleading without prices: it puts augmented top-tier gear and
 * bulk crates first, so the tool ends up recommending three Elder rune swords
 * over twenty-five thousand mithril javelins. Ties are therefore broken toward
 * the LOWER item level, which is a decent stand-in for "cheaper and easier to
 * get hold of" when we have no price to consult.
 *
 * Callers are told how many candidates were dropped, because silently
 * truncating a ranking reads as "this is everything" when it isn't.
 */
export function rankComponentSources(
  dataset: Dataset,
  materialKey: string,
  options: EngineOptions = DEFAULT_OPTIONS,
): { sources: ComponentSource[]; excluded: { untradeable: number; unknownChance: number } } {
  const sources: ComponentSource[] = [];
  const excluded = { untradeable: 0, unknownChance: 0 };

  for (const item of dataset.items) {
    const y = materialYield(dataset, item, materialKey, options);
    if (y.expectedPerDisassembly <= 0) {
      if (y.chanceUnknown) excluded.unknownChance++;
      continue;
    }
    if (options.tradeableOnly && item.geId === undefined) {
      excluded.untradeable++;
      continue;
    }

    const source: ComponentSource = {
      item,
      yield: y,
      perItem: y.expectedPerDisassembly / Math.max(1, item.itemQty),
    };
    if (item.buyLimit !== undefined) source.buyLimit = item.buyLimit;
    sources.push(source);
  }

  sources.sort((a, b) => {
    if (b.yield.chance !== a.yield.chance) return b.yield.chance - a.yield.chance;
    // Same odds: prefer the lower-tier item, which is almost always the
    // cheaper and more obtainable one.
    if (a.item.level !== b.item.level) return a.item.level - b.item.level;
    // Still tied: prefer the plain item over its upgraded variants. A high
    // materials-per-disassembly is exactly what marks out "Elder rune
    // platebody + 5" from "Elder rune platebody", and the upgrade costs far
    // more than the extra materials are worth to someone bulk-disassembling.
    if (a.item.compQty !== b.item.compQty) return a.item.compQty - b.item.compQty;
    return a.item.name.length - b.item.name.length;
  });
  return { sources, excluded };
}

export interface AcquisitionPlan {
  source: ComponentSource;
  /** Materials wanted from this source. */
  targetQuantity: number;
  /** Disassembly actions needed, in expectation. */
  disassembliesNeeded: number;
  /** Items to get hold of — the headline number. */
  itemsNeeded: number;
  /** 4-hour buy-limit windows needed to acquire that many items. */
  buyLimitWindows?: number;
  estimatedHours: number;
}

/** Turn "I need N of this material" into "get this many of that item". */
export function planAcquisition(source: ComponentSource, targetQuantity: number): AcquisitionPlan {
  const disassembliesNeeded = targetQuantity / source.yield.expectedPerDisassembly;
  const itemsNeeded = Math.ceil(disassembliesNeeded * source.item.itemQty);
  const plan: AcquisitionPlan = {
    source,
    targetQuantity,
    disassembliesNeeded,
    itemsNeeded,
    estimatedHours: disassembliesNeeded / DISASSEMBLIES_PER_HOUR,
  };
  if (source.buyLimit !== undefined && source.buyLimit > 0) {
    plan.buyLimitWindows = Math.ceil(itemsNeeded / source.buyLimit);
  }
  return plan;
}

/**
 * The recommended source: the best odds, which is simply the top of the
 * ranking. Kept as a named function so callers do not have to know that.
 */
export function chooseBestPlan(
  sources: ComponentSource[],
  required: number,
): AcquisitionPlan | undefined {
  const source = sources[0];
  return source ? planAcquisition(source, required) : undefined;
}

export interface RecipeRequirement {
  materialKey: string;
  materialName: string;
  /** Total units needed for the whole craft. */
  required: number;
  /** Per single output. */
  perUnit: number;
  rarity: string;
  /** Best sources, best first. */
  sources: ComponentSource[];
  /** The recommended item to disassemble. */
  best?: AcquisitionPlan;
  excluded: { untradeable: number; unknownChance: number };
}

export interface RecipePlan {
  recipe: DatasetRecipe;
  /** How many of the product to make. */
  quantity: number;
  requirements: RecipeRequirement[];
  /** Requirements nothing tradeable can supply. */
  unsourcedMaterials: string[];
}

/**
 * The headline feature: pick a recipe and a quantity, get the full list of
 * components you need and the best item to disassemble for each.
 */
export function planRecipe(
  dataset: Dataset,
  recipe: DatasetRecipe,
  quantity: number,
  options: EngineOptions = DEFAULT_OPTIONS,
  sourcesPerMaterial = 10,
): RecipePlan {
  const crafts = Math.max(1, Math.ceil(quantity / Math.max(1, recipe.outputQty)));
  const requirements: RecipeRequirement[] = [];
  const unsourcedMaterials: string[] = [];

  for (const material of recipe.materials) {
    const required = material.quantity * crafts;
    const { sources, excluded } = rankComponentSources(dataset, material.key, options);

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
      // Surface the recommended source even when it did not make the top slice.
      if (!requirement.sources.includes(best.source)) requirement.sources.unshift(best.source);
    } else {
      unsourcedMaterials.push(material.name);
    }

    requirements.push(requirement);
  }

  return { recipe, quantity, requirements, unsourcedMaterials };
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
