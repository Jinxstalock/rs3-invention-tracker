/**
 * Gizmo perk generation — an exact port of the RuneScape Wiki's perk
 * calculator (MediaWiki:Gadget-perkcalc-core.js), which is what
 * Calculator:Perks runs on.
 *
 * The generation rules, in order:
 *   1. Each material contributes `base + uniform[0, roll)` to each perk it can
 *      produce on this gizmo type. Contributions from all slots are summed.
 *      In an ANCIENT gizmo, materials that are not themselves ancient have both
 *      numbers scaled to 80% (floored).
 *   2. Each perk's total is converted to a rank via its thresholds. Some ranks
 *      exist only on ancient gizmos (Precise 6, for example).
 *   3. A budget is rolled: five dice of size `20 + floor(level/2)` — SIX dice
 *      for an ancient gizmo. A budget below your Invention level is raised to it.
 *   4. Perks are sorted by the cost of their achieved rank using Jagex's own
 *      quicksort, then taken most-expensive-first while the budget strictly
 *      exceeds the cost, to a maximum of two. A double-slot perk fills the gizmo
 *      alone.
 *
 * Probabilities are computed EXACTLY by convolving the uniform distributions
 * and enumerating rank combinations — no sampling — whenever the combination
 * space is small enough. A Monte-Carlo fallback covers the rare blow-ups, and
 * says so in its result.
 */

import type { Dataset, DatasetPerkContribution } from '../data/schema.ts';

export type GizmoType = 'weapon' | 'armour' | 'tool';
export type GizmoKind = 'standard' | 'ancient';

/** Standard gizmos hold 5 materials; ancient gizmos hold 9. */
export const SLOT_COUNT: Record<GizmoKind, number> = { standard: 5, ancient: 9 };

/** Budget dice. Ancient gizmos roll one extra. */
const BUDGET_DICE: Record<GizmoKind, number> = { standard: 5, ancient: 6 };

/** Non-ancient materials are weakened inside an ancient gizmo. */
const NON_ANCIENT_PENALTY = 0.8;

/** The gadget stops tracking new perks past this many. */
const MAX_TRACKED_PERKS = 20;

/** Above this many rank combinations we sample instead of enumerating. */
const EXACT_COMBINATION_LIMIT = 250_000;

/**
 * Distribution of `base + sum of uniform[0, d) for d in dice`, as an array
 * indexed by value. Port of the gadget's rollDice: a sliding-window
 * convolution, which is exact and linear in the output size.
 */
export function rollDice(dice: number[], base: number): number[] {
  let probabilities = [1];

  for (const die of dice) {
    if (die <= 1) continue; // a zero-width roll contributes nothing
    const newSize = probabilities.length + die - 1;
    const next = new Array<number>(newSize).fill(0);
    let total = 0;
    for (let i = 0; i < newSize; i++) {
      if (i < probabilities.length) total += probabilities[i]!;
      if (i - die >= 0) total -= probabilities[i - die]!;
      next[i] = total / die;
    }
    probabilities = next;
  }

  const out = new Array<number>(base).fill(0);
  return out.concat(probabilities);
}

/**
 * Jagex's in-place quicksort, ported from the gadget.
 *
 * It is not stable and its comparison alternates between `<` and `<=` on
 * successive iterations, which decides which perk wins when two have equal
 * rank cost. That tie-breaking is observable, so the quirk is preserved.
 */
export function cursedSort<T>(
  arr: T[],
  compare: (a: T, b: T) => number,
  low = 0,
  high = arr.length - 1,
): T[] {
  if (low >= high) return arr;

  const pivotIndex = Math.floor((low + high) / 2);
  const pivotValue = arr[pivotIndex]!;
  arr[pivotIndex] = arr[high]!;
  arr[high] = pivotValue;

  let counter = low;
  let loopIndex = low;
  while (loopIndex < high) {
    if (compare(arr[loopIndex]!, pivotValue) < (loopIndex & 1)) {
      const tmp = arr[loopIndex]!;
      arr[loopIndex] = arr[counter]!;
      arr[counter] = tmp;
      counter++;
    }
    loopIndex++;
  }
  arr[high] = arr[counter]!;
  arr[counter] = pivotValue;

  if (low < counter - 1) cursedSort(arr, compare, low, counter - 1);
  if (counter + 1 < high) cursedSort(arr, compare, counter + 1, high);
  return arr;
}

export interface RankOutcome {
  perk: string;
  rank: number;
  /** Budget this rank consumes. 0 when rank is 0. */
  cost: number;
  probability: number;
}

/**
 * For each perk the materials can produce, the probability of landing on each
 * rank (including rank 0, meaning "not enough contribution").
 */
export function perkRankProbabilities(
  dataset: Dataset,
  materials: string[],
  gizmoType: GizmoType,
  kind: GizmoKind,
): RankOutcome[][] {
  const ancient = kind === 'ancient';
  const bases = new Map<string, number>();
  const dice = new Map<string, number[]>();
  const order: string[] = [];

  for (const materialName of materials) {
    if (!materialName) continue;
    const material = dataset.perkMaterials[materialName];
    if (!material) continue;

    const contributions: DatasetPerkContribution[] = material[gizmoType] ?? [];
    for (const c of contributions) {
      if (order.length >= MAX_TRACKED_PERKS && !bases.has(c.perk)) continue;

      let base = c.base;
      let roll = c.roll;
      if (ancient && !material.ancient) {
        base = Math.floor(base * NON_ANCIENT_PENALTY);
        roll = Math.floor(roll * NON_ANCIENT_PENALTY);
      }

      if (!bases.has(c.perk)) {
        order.push(c.perk);
        bases.set(c.perk, base);
        dice.set(c.perk, [roll]);
      } else {
        bases.set(c.perk, bases.get(c.perk)! + base);
        dice.get(c.perk)!.push(roll);
      }
    }
  }

  const result: RankOutcome[][] = [];
  for (const perkName of order) {
    const perk = dataset.perks[perkName];
    if (!perk) continue;

    const distribution = rollDice(dice.get(perkName)!, bases.get(perkName)!);

    // Thresholds available on this gizmo kind, ascending, bracketed by 0 and a
    // sentinel so each rank owns a contiguous slice of the distribution.
    const usableRanks = perk.ranks.filter((r) => ancient || !r.ancientOnly);
    const bounds = [0, ...usableRanks.map((r) => r.threshold), Number.MAX_SAFE_INTEGER];

    const outcomes: RankOutcome[] = [];
    for (let rank = 0; rank < bounds.length - 1; rank++) {
      const low = bounds[rank]!;
      const high = Math.min(bounds[rank + 1]!, distribution.length);
      let probability = 0;
      for (let v = low; v < high; v++) probability += distribution[v] ?? 0;
      if (probability <= 0) continue;
      outcomes.push({
        perk: perkName,
        rank,
        cost: rank > 0 ? (usableRanks[rank - 1]?.cost ?? 0) : 0,
        probability,
      });
    }
    if (outcomes.length > 0) result.push(outcomes);
  }

  return result;
}

/**
 * Distribution of the invention-value budget, indexed by value.
 * Everything below the player's level is collapsed onto their level.
 */
export function budgetDistribution(inventionLevel: number, kind: GizmoKind): number[] {
  const dieSize = 20 + Math.floor(inventionLevel / 2);
  const dice = new Array<number>(BUDGET_DICE[kind]).fill(dieSize);
  const distribution = rollDice(dice, 0);

  const level = Math.max(0, Math.min(inventionLevel, distribution.length - 1));
  let below = 0;
  for (let i = 0; i < level; i++) {
    below += distribution[i]!;
    distribution[i] = 0;
  }
  distribution[level] = (distribution[level] ?? 0) + below;
  return distribution;
}

export interface GizmoOutcome {
  /** e.g. "Precise 4 + Equilibrium 1", or "(no effect)". */
  label: string;
  perks: Array<{ perk: string; rank: number }>;
  probability: number;
}

export interface GizmoProbabilities {
  outcomes: GizmoOutcome[];
  /** Probability the gizmo produces nothing. */
  emptyRate: number;
  /** P(perk appears at >= rank), keyed by perk then rank index (0 = rank 1). */
  perkAtLeastRank: Map<string, number[]>;
  /** False when the result was sampled rather than enumerated. */
  exact: boolean;
  /** Populated when sampling was used. */
  trials?: number;
}

const NO_EFFECT = '(no effect)';

function labelFor(dataset: Dataset, perks: Array<{ perk: string; rank: number }>): string {
  if (perks.length === 0) return NO_EFFECT;
  return perks
    .map((p) => {
      const def = dataset.perks[p.perk];
      // Single-rank perks are written without a rank number, as in game.
      return def && def.ranks.length > 1 ? `${p.perk} ${p.rank}` : p.perk;
    })
    .join(' + ');
}

/**
 * Given one concrete set of per-perk ranks and a budget, decide which perks the
 * gizmo actually ends up with. This is step 4 of the algorithm.
 */
function selectPerks(
  dataset: Dataset,
  sortedCombo: RankOutcome[],
  budget: number,
): Array<{ perk: string; rank: number }> {
  const chosen: Array<{ perk: string; rank: number }> = [];
  let remaining = budget;

  for (let i = sortedCombo.length - 1; i >= 0; i--) {
    const outcome = sortedCombo[i]!;
    if (outcome.cost === 0) continue;
    // Note: strictly greater-than, matching the reference implementation.
    if (remaining > outcome.cost) {
      chosen.push({ perk: outcome.perk, rank: outcome.rank });
      remaining -= outcome.cost;
      if (chosen.length === 2) break;
    }
  }

  // A double-slot perk fills the gizmo by itself.
  if (chosen.some((c) => dataset.perks[c.perk]?.doubleSlot)) return chosen.slice(0, 1);
  return chosen;
}

/** Compute the full outcome distribution for a fixed set of materials. */
export function gizmoProbabilities(
  dataset: Dataset,
  materials: string[],
  gizmoType: GizmoType,
  kind: GizmoKind,
  inventionLevel: number,
): GizmoProbabilities {
  const perkOutcomes = perkRankProbabilities(dataset, materials, gizmoType, kind);
  const budget = budgetDistribution(inventionLevel, kind);

  const combinationCount = perkOutcomes.reduce((n, o) => n * o.length, 1);
  if (perkOutcomes.length === 0) {
    return {
      outcomes: [{ label: NO_EFFECT, perks: [], probability: 1 }],
      emptyRate: 1,
      perkAtLeastRank: new Map(),
      exact: true,
    };
  }
  if (combinationCount > EXACT_COMBINATION_LIMIT) {
    return sampleGizmo(dataset, perkOutcomes, budget, 200_000);
  }

  // Budget values worth iterating: everything with non-zero probability.
  const budgetValues: Array<[number, number]> = [];
  for (let v = 0; v < budget.length; v++) {
    if (budget[v]! > 0) budgetValues.push([v, budget[v]!]);
  }

  const totals = new Map<string, { perks: Array<{ perk: string; rank: number }>; probability: number }>();
  // Selection depends only on the multiset of (cost, perk, rank), so results
  // are cached per rank-combination and reused across budget values.
  const indices = new Array<number>(perkOutcomes.length).fill(0);

  for (;;) {
    const combo: RankOutcome[] = [];
    let comboProbability = 1;
    for (let i = 0; i < perkOutcomes.length; i++) {
      const outcome = perkOutcomes[i]![indices[i]!]!;
      combo.push(outcome);
      comboProbability *= outcome.probability;
    }

    if (comboProbability > 0) {
      cursedSort(combo, (a, b) => a.cost - b.cost);
      for (const [value, probability] of budgetValues) {
        const perks = selectPerks(dataset, combo, value);
        const label = labelFor(dataset, perks);
        const entry = totals.get(label);
        const p = comboProbability * probability;
        if (entry) entry.probability += p;
        else totals.set(label, { perks, probability: p });
      }
    }

    // Odometer increment over the rank combinations.
    let carry = perkOutcomes.length - 1;
    while (carry >= 0) {
      indices[carry]!++;
      if (indices[carry]! < perkOutcomes[carry]!.length) break;
      indices[carry] = 0;
      carry--;
    }
    if (carry < 0) break;
  }

  return summarise(dataset, totals, true);
}

function summarise(
  dataset: Dataset,
  totals: Map<string, { perks: Array<{ perk: string; rank: number }>; probability: number }>,
  exact: boolean,
  trials?: number,
): GizmoProbabilities {
  const outcomes: GizmoOutcome[] = [...totals.entries()]
    .map(([label, v]) => ({ label, perks: v.perks, probability: v.probability }))
    .sort((a, b) => b.probability - a.probability);

  const perkAtLeastRank = new Map<string, number[]>();
  let emptyRate = 0;
  for (const outcome of outcomes) {
    if (outcome.perks.length === 0) emptyRate += outcome.probability;
    for (const p of outcome.perks) {
      const def = dataset.perks[p.perk];
      if (!def) continue;
      let tally = perkAtLeastRank.get(p.perk);
      if (!tally) {
        tally = new Array<number>(def.ranks.length).fill(0);
        perkAtLeastRank.set(p.perk, tally);
      }
      for (let r = 0; r < p.rank && r < tally.length; r++) tally[r]! += outcome.probability;
    }
  }

  const result: GizmoProbabilities = { outcomes, emptyRate, perkAtLeastRank, exact };
  if (trials !== undefined) result.trials = trials;
  return result;
}

/** Deterministic PRNG, so sampled results are reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Draw an index from a probability array. */
function sampleIndex(weights: number[], random: () => number): number {
  let r = random();
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i]!;
    if (r <= 0) return i;
  }
  return weights.length - 1;
}

/** Fallback for material sets whose rank-combination space is too large. */
function sampleGizmo(
  dataset: Dataset,
  perkOutcomes: RankOutcome[][],
  /** Budget distribution indexed by value, as returned by budgetDistribution. */
  budget: number[],
  trials: number,
  seed = 0x5eed,
): GizmoProbabilities {
  const random = mulberry32(seed);
  const perkWeights = perkOutcomes.map((o) => o.map((x) => x.probability));
  const totals = new Map<string, { perks: Array<{ perk: string; rank: number }>; probability: number }>();
  const step = 1 / trials;

  for (let t = 0; t < trials; t++) {
    const combo: RankOutcome[] = [];
    for (let i = 0; i < perkOutcomes.length; i++) {
      combo.push(perkOutcomes[i]![sampleIndex(perkWeights[i]!, random)]!);
    }
    cursedSort(combo, (a, b) => a.cost - b.cost);
    const perks = selectPerks(dataset, combo, sampleIndex(budget, random));
    const label = labelFor(dataset, perks);
    const entry = totals.get(label);
    if (entry) entry.probability += step;
    else totals.set(label, { perks, probability: step });
  }

  return summarise(dataset, totals, false, trials);
}

export interface PerkTarget {
  perk: string;
  /** Minimum acceptable rank. */
  minRank: number;
}

export interface ComboCandidate {
  /** Material name -> slots filled. */
  materials: Record<string, number>;
  slots: string[];
  /** Probability of satisfying every target. */
  successRate: number;
  /** Probability of getting the targets and nothing else. */
  exactRate: number;
  /** gp to fill the gizmo once, when material costs are known. */
  cost?: number;
  /** Expected gp spent per success. */
  costPerSuccess?: number;
  /** Best single outcome label, for display. */
  topOutcome?: string;
  /**
   * Set when other material combinations give identical odds — they differ only
   * in which inert filler occupies the spare slots.
   */
  equivalentCount?: number;
}

export interface ComboSearchOptions {
  gizmoType: GizmoType;
  kind: GizmoKind;
  inventionLevel: number;
  limit: number;
  /**
   * gp per unit of each material, keyed by material name. Feed the disassembly
   * ranking in here to get cost-aware suggestions.
   */
  materialCosts?: Record<string, number>;
  /** Restrict the filler/partner materials considered. */
  allowedMaterials?: string[];
}

function satisfies(perks: Array<{ perk: string; rank: number }>, targets: PerkTarget[]): boolean {
  return targets.every((t) => perks.some((p) => p.perk === t.perk && p.rank >= t.minRank));
}

/**
 * Search material combinations for the ones most likely to produce the wanted
 * perk(s), ranked by success rate and by gp per success.
 *
 * The full space (83 materials over 9 slots) cannot be enumerated, so the
 * search covers how players actually build gizmos: one or two distinct
 * materials filling the gizmo. Every candidate is evaluated exactly.
 */
export function findMaterialCombos(
  dataset: Dataset,
  targets: PerkTarget[],
  options: ComboSearchOptions,
): ComboCandidate[] {
  const slots = SLOT_COUNT[options.kind];
  const targetPerks = new Set(targets.map((t) => t.perk));

  const allMaterials = Object.values(dataset.perkMaterials);
  const allowed = options.allowedMaterials ? new Set(options.allowedMaterials) : undefined;

  const contributes = (name: string): boolean => {
    const m = dataset.perkMaterials[name];
    return !!m && m[options.gizmoType].some((c) => targetPerks.has(c.perk));
  };

  const primaries = allMaterials
    .map((m) => m.name)
    .filter((name) => contributes(name) && (!allowed || allowed.has(name)));
  if (primaries.length === 0) return [];

  // Partners: other contributors, plus materials that add nothing on this gizmo
  // type — the classic dilution fillers, of which "Junk" is the purest.
  const partners = allMaterials
    .filter((m) => !allowed || allowed.has(m.name) || m.name === 'Junk')
    .filter((m) => contributes(m.name) || m[options.gizmoType].length === 0)
    .map((m) => m.name);

  const candidates: Array<{ materials: Record<string, number>; slots: string[] }> = [];
  for (const primary of primaries) {
    candidates.push({
      materials: { [primary]: slots },
      slots: new Array<string>(slots).fill(primary),
    });
    for (const partner of partners) {
      if (partner === primary) continue;
      for (let count = 1; count < slots; count++) {
        candidates.push({
          materials: { [primary]: count, [partner]: slots - count },
          slots: [
            ...new Array<string>(count).fill(primary),
            ...new Array<string>(slots - count).fill(partner),
          ],
        });
      }
    }
  }

  const scored: ComboCandidate[] = [];
  for (const candidate of candidates) {
    const probabilities = gizmoProbabilities(
      dataset,
      candidate.slots,
      options.gizmoType,
      options.kind,
      options.inventionLevel,
    );

    let successRate = 0;
    let exactRate = 0;
    let topOutcome: string | undefined;
    let topProbability = 0;
    for (const outcome of probabilities.outcomes) {
      if (!satisfies(outcome.perks, targets)) continue;
      successRate += outcome.probability;
      if (outcome.perks.length === targets.length) exactRate += outcome.probability;
      if (outcome.probability > topProbability) {
        topProbability = outcome.probability;
        topOutcome = outcome.label;
      }
    }
    if (successRate <= 0) continue;

    const entry: ComboCandidate = {
      materials: candidate.materials,
      slots: candidate.slots,
      successRate,
      exactRate,
    };
    if (topOutcome) entry.topOutcome = topOutcome;

    if (options.materialCosts) {
      let cost = 0;
      let priced = true;
      for (const [material, count] of Object.entries(candidate.materials)) {
        const unit = options.materialCosts[material];
        if (unit === undefined) {
          priced = false;
          break;
        }
        cost += unit * count;
      }
      if (priced) {
        entry.cost = cost;
        entry.costPerSuccess = cost / successRate;
      }
    }

    scored.push(entry);
  }

  /*
   * Collapse interchangeable results.
   *
   * A filler material that contributes nothing on this gizmo type is
   * indistinguishable from any other such filler, so "4x Armadyl + 1 Junk" and
   * "4x Armadyl + 1 Plated parts" are the same suggestion with the same odds.
   * Listing both wastes the window; keep the cheapest and note the rest.
   */
  const isInert = (name: string): boolean => {
    const m = dataset.perkMaterials[name];
    return !m || m[options.gizmoType].length === 0;
  };

  const groups = new Map<string, ComboCandidate[]>();
  for (const candidate of scored) {
    const contributing = Object.entries(candidate.materials)
      .filter(([name]) => !isInert(name))
      .map(([name, count]) => `${name}x${count}`)
      .sort()
      .join('+');
    const inertSlots = Object.entries(candidate.materials)
      .filter(([name]) => isInert(name))
      .reduce((n, [, count]) => n + count, 0);
    const key = `${contributing}|${inertSlots}|${candidate.successRate.toFixed(6)}`;
    const group = groups.get(key);
    if (group) group.push(candidate);
    else groups.set(key, [candidate]);
  }

  const deduped: ComboCandidate[] = [];
  for (const group of groups.values()) {
    // Cheapest wins; unpriced combinations sort last.
    group.sort((a, b) => (a.cost ?? Infinity) - (b.cost ?? Infinity));
    const best = group[0]!;
    if (group.length > 1) best.equivalentCount = group.length;
    deduped.push(best);
  }

  deduped.sort((a, b) => {
    if (b.successRate !== a.successRate) return b.successRate - a.successRate;
    return (a.costPerSuccess ?? Infinity) - (b.costPerSuccess ?? Infinity);
  });
  return deduped.slice(0, options.limit);
}
