/**
 * The shape of the baked dataset, shared by the build script and the plugin.
 *
 * Everything here is derived from the RuneScape Wiki at build time. Nothing in
 * this file is fetched at runtime — the only live request the plugin makes is
 * for Grand Exchange prices.
 */

/**
 * Material names are normalised to a short key before use, because the wiki's
 * weight tables and rarity table are keyed that way:
 *   "Historic components" -> "historic"
 *   "Blade parts"         -> "blade"
 * Mirrors get_chance() in Module:Disassembly material calculator.
 */
export const MATERIAL_KEY_STRIP = / (parts?|components?)$/;

export type MaterialRarity = 'common' | 'uncommon' | 'rare' | 'ancient';

export interface DatasetMaterial {
  key: string;
  /** Display name, e.g. "Historic components". */
  name: string;
  rarity: MaterialRarity;
}

/**
 * A disassembly "chance category" — the material distribution shared by every
 * item of that kind (e.g. every set of "melee body base" armour).
 */
export interface DatasetCategory {
  /** Raw material weights, keyed by material key. */
  weights: Record<string, number>;
  /** Sum of all weights; the denominator when converting a weight to a chance. */
  total: number;
  /**
   * Applied to COMMON material chances when Master Invention is active, to
   * offset the flat 1.2x that uncommon/rare materials receive.
   */
  masterModifier: number;
}

/**
 * A material an item yields outside its category's weight table.
 *
 * Special materials are how the rare, recipe-critical components are actually
 * obtained — Historic, Classic, Timeworn, Ancient and friends come from
 * specific items (largely Archaeology artefacts) rather than from any category.
 * Two things make them behave differently from category materials:
 *   - they are rolled independently, at a flat `chance`;
 *   - they are NOT reduced by junk.
 */
export interface DatasetSpecialMaterial {
  key: string;
  /** Materials granted when the roll succeeds. */
  quantity: number;
  /** Success probability 0..1; absent when the wiki does not record one. */
  chance?: number;
}

export interface DatasetItem {
  /** Wiki page name, which is also the display name. */
  name: string;
  /** Grand Exchange item id. Absent for untradeable items. */
  geId?: number;
  /** Invention item level, which determines junk chance. */
  level: number;
  /** Junk chance as a percentage, precomputed from `level`. */
  junk: number;
  /** Key into `Dataset.categories`. */
  category: string;
  /** Materials produced per disassembly, before junk. */
  compQty: number;
  /** Items consumed per disassembly (>1 for things disassembled in bulk). */
  itemQty: number;
  /** Buy limit per 4 hours, from the GE mapping endpoint. */
  buyLimit?: number;
  members?: boolean;
  /** Item is disassembled 10 at a time. */
  x10?: boolean;
  /** Materials rolled independently of the category table. */
  specials?: DatasetSpecialMaterial[];
}

export interface DatasetRecipeMaterial {
  /** Display name as written in the recipe, e.g. "Historic components". */
  name: string;
  /** Normalised key, joining to `Dataset.materials`. */
  key: string;
  quantity: number;
}

export interface DatasetRecipeSkill {
  skill: string;
  level?: number;
  experience?: number;
}

export interface DatasetRecipe {
  /** The produced item. */
  name: string;
  /** Wiki page the recipe was read from. */
  page: string;
  geId?: number;
  outputQty: number;
  materials: DatasetRecipeMaterial[];
  skills: DatasetRecipeSkill[];
  facility?: string;
  /** Blueprint or discovery that unlocks the recipe. */
  discovery?: string;
}

/** One rank of a perk. */
export interface DatasetPerkRank {
  rank: number;
  /** Contribution needed to reach this rank. */
  threshold: number;
  /** Budget the rank consumes when the gizmo picks perks. */
  cost: number;
  /** Rank exists only on ancient gizmos (e.g. Precise 6). */
  ancientOnly: boolean;
}

export interface DatasetPerk {
  name: string;
  ranks: DatasetPerkRank[];
  /** Perk occupies both perk slots, so it can never be paired. */
  doubleSlot: boolean;
  /** Which gizmo types the perk can appear on, derived from the material data. */
  weapon: boolean;
  armour: boolean;
  tool: boolean;
}

/** One material's contribution to one perk, for one gizmo type. */
export interface DatasetPerkContribution {
  perk: string;
  /** Guaranteed contribution. */
  base: number;
  /** Additional uniform random contribution in [0, roll). */
  roll: number;
}

export interface DatasetPerkMaterial {
  /** Display name, e.g. "Ancient components". */
  name: string;
  key: string;
  /**
   * Ancient materials keep their full contribution inside an ancient gizmo.
   * Non-ancient materials are scaled to 80% there, so this flag is load-bearing.
   */
  ancient: boolean;
  weapon: DatasetPerkContribution[];
  armour: DatasetPerkContribution[];
  tool: DatasetPerkContribution[];
}


/**
 * The wiki's own table of achievable perk ranks for N copies of a material,
 * maintained separately from the contribution values we simulate with.
 *
 * It is shipped purely so the test suite can cross-check our ported algorithm
 * against an independent source: if our fixed/rand values or threshold logic
 * ever drift, the ranks stop matching and the tests fail.
 */
export interface DatasetPerkRankTable {
  /** Material display name. */
  name: string;
  /** perk key -> [minRank, maxRank] indexed by (material count - 1). */
  standard: Record<string, Array<[number, number]>>;
  /** Same, for the 9 slots of an ancient gizmo. */
  ancient: Record<string, Array<[number, number]>>;
}

export interface DatasetMeta {
  builtAt: string;
  itemCount: number;
  tradeableItemCount: number;
  recipeCount: number;
  perkCount: number;
  sources: string[];
}

export interface Dataset {
  meta: DatasetMeta;
  materials: Record<string, DatasetMaterial>;
  categories: Record<string, DatasetCategory>;
  items: DatasetItem[];
  recipes: DatasetRecipe[];
  perks: Record<string, DatasetPerk>;
  perkMaterials: Record<string, DatasetPerkMaterial>;
  /** Independent cross-check data; see DatasetPerkRankTable. */
  perkRankTables: Record<string, DatasetPerkRankTable>;
}
