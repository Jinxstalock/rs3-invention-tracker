import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Dataset, DatasetPerkContribution } from '../src/data/schema.ts';
import {
  SLOT_COUNT,
  budgetDistribution,
  cursedSort,
  findMaterialCombos,
  gizmoProbabilities,
  perkRankProbabilities,
  rollDice,
} from '../src/engine/perks.ts';

const dataset = JSON.parse(
  readFileSync(join(process.cwd(), 'src/data/dataset.json'), 'utf8'),
) as Dataset;

const fill = (n: number, material: string): string[] => new Array<string>(n).fill(material);
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

describe('rollDice', () => {
  it('a single die is uniform, offset by the base', () => {
    const d = rollDice([4], 10);
    expect(d.slice(0, 10).every((x) => x === 0)).toBe(true);
    expect(d.slice(10, 14)).toEqual([0.25, 0.25, 0.25, 0.25]);
    expect(sum(d)).toBeCloseTo(1, 10);
  });

  it('two dice convolve to a triangular distribution', () => {
    const d = rollDice([2, 2], 0);
    // 0+0=0, 0+1 and 1+0 = 1, 1+1 = 2
    expect(d).toEqual([0.25, 0.5, 0.25]);
  });

  it('always sums to 1', () => {
    for (const dice of [[33, 33, 33], [8], [45, 32, 15, 27], [50, 50, 50, 50, 50]]) {
      expect(sum(rollDice(dice, 7))).toBeCloseTo(1, 8);
    }
  });

  it('ignores degenerate dice', () => {
    expect(rollDice([0, 1], 3)).toEqual([0, 0, 0, 1]);
  });
});

describe('cursedSort', () => {
  it('sorts ascending', () => {
    const list = [5, 3, 9, 1, 7, 2];
    cursedSort(list, (a, b) => a - b);
    expect(list).toEqual([1, 2, 3, 5, 7, 9]);
  });

  it('sorts larger random inputs', () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const list = Array.from({ length: 300 }, () => Math.floor(rnd() * 500));
    const expected = [...list].sort((a, b) => a - b);
    cursedSort(list, (a, b) => a - b);
    expect(list).toEqual(expected);
  });

  it('handles empty and single-element lists', () => {
    expect(cursedSort([] as number[], (a, b) => a - b)).toEqual([]);
    expect(cursedSort([1], (a, b) => a - b)).toEqual([1]);
  });
});

describe('budgetDistribution', () => {
  it('rolls five dice normally and six for ancient gizmos', () => {
    const standard = budgetDistribution(120, 'standard');
    const ancient = budgetDistribution(120, 'ancient');
    const dieSize = 20 + 60; // 20 + floor(120/2)
    // Max value is dice * (dieSize - 1).
    expect(standard.length - 1).toBe(5 * (dieSize - 1));
    expect(ancient.length - 1).toBe(6 * (dieSize - 1));
  });

  it('is a probability distribution', () => {
    expect(sum(budgetDistribution(120, 'standard'))).toBeCloseTo(1, 8);
    expect(sum(budgetDistribution(1, 'ancient'))).toBeCloseTo(1, 8);
  });

  it('collapses everything below the player level onto the level', () => {
    const level = 99;
    const d = budgetDistribution(level, 'standard');
    for (let i = 0; i < level; i++) expect(d[i]).toBe(0);
    expect(d[level]).toBeGreaterThan(0);
  });

  it('gives ancient gizmos a larger budget on average', () => {
    const mean = (d: number[]) => d.reduce((acc, p, v) => acc + p * v, 0);
    expect(mean(budgetDistribution(120, 'ancient'))).toBeGreaterThan(
      mean(budgetDistribution(120, 'standard')),
    );
  });
});

/**
 * Cross-check against Module:Perks/materials, which the wiki maintains
 * separately from the contribution values our engine runs on.
 *
 * The published range is the span of ranks you can actually GET, so its lower
 * bound is the lowest non-zero rank; a roll too low to reach rank 1 shows up as
 * no perk rather than as "rank 0".
 */
describe('perk contributions cross-checked against the wiki rank tables', () => {
  const rankFor = (thresholds: number[], value: number): number => {
    let rank = 0;
    for (let j = 0; j < thresholds.length; j++) {
      if (value >= thresholds[j]!) rank = j + 1;
      else break;
    }
    return rank;
  };

  const findPerk = (name: string) =>
    dataset.perks[name] ??
    Object.values(dataset.perks).find((p) => p.name.toLowerCase() === name.toLowerCase());

  it('agrees on every (material, perk, count) rank range', () => {
    let checked = 0;
    const mismatches: string[] = [];

    for (const table of Object.values(dataset.perkRankTables)) {
      const material = dataset.perkMaterials[table.name];
      if (!material) continue;

      for (const [which, ranges] of [
        ['standard', table.standard],
        ['ancient', table.ancient],
      ] as const) {
        const ancient = which === 'ancient';

        for (const [perkKey, perCount] of Object.entries(ranges)) {
          const perk = findPerk(perkKey);
          if (!perk) continue;

          // Find the contribution on whichever gizmo type offers this perk.
          let contribution: DatasetPerkContribution | undefined;
          for (const gizmoType of ['weapon', 'armour', 'tool'] as const) {
            contribution = material[gizmoType].find(
              (c) => c.perk.toLowerCase() === perkKey.toLowerCase(),
            );
            if (contribution) break;
          }
          if (!contribution) continue;

          let { base, roll } = contribution;
          if (ancient && !material.ancient) {
            base = Math.floor(base * 0.8);
            roll = Math.floor(roll * 0.8);
          }

          const thresholds = perk.ranks
            .filter((r) => ancient || !r.ancientOnly)
            .map((r) => r.threshold);

          for (let n = 1; n <= perCount.length; n++) {
            const [expectedMin, expectedMax] = perCount[n - 1]!;
            const max = rankFor(thresholds, n * (base + Math.max(0, roll - 1)));
            const min = max === 0 ? 0 : Math.max(1, rankFor(thresholds, n * base));
            checked++;
            if (min !== expectedMin || max !== expectedMax) {
              mismatches.push(
                `${table.name} / ${perkKey} / ${which} n=${n}: wiki=[${expectedMin},${expectedMax}] ours=[${min},${max}]`,
              );
            }
          }
        }
      }
    }

    expect(checked).toBeGreaterThan(3000);

    // Module:Perks/materials is hand-maintained and has drifted from the
    // gadget data the live calculator actually runs on. The known-divergent
    // materials are listed explicitly so a NEW divergence still fails the test.
    // (Example of the staleness: the Lua table claims 5x Brassican components
    // cannot produce the Brassican perk, which is plainly wrong.)
    const KNOWN_STALE = new Set([
      'Dextrous components',
      'Light components',
      'Stunning components',
      'Brassican components',
      'Clockwork components',
      'Faceted components',
      'Fortunate components',
      'Manufactured components',
    ]);

    const unexpected = mismatches.filter((m) => !KNOWN_STALE.has(m.split(' / ')[0]!));
    expect(unexpected.slice(0, 10)).toEqual([]);

    // And the overall drift must stay small; a jump means the port broke.
    expect(mismatches.length / checked).toBeLessThan(0.02);
  });
});

describe('perkRankProbabilities', () => {
  it('each perk’s rank probabilities sum to 1', () => {
    const perks = perkRankProbabilities(dataset, fill(5, 'Precise components'), 'weapon', 'standard');
    expect(perks.length).toBeGreaterThan(0);
    for (const outcomes of perks) {
      expect(sum(outcomes.map((o) => o.probability))).toBeCloseTo(1, 8);
    }
  });

  it('excludes perks that cannot appear on the gizmo type', () => {
    // Devoted is armour-only.
    const weapon = perkRankProbabilities(dataset, fill(5, 'Armadyl components'), 'weapon', 'standard');
    const armour = perkRankProbabilities(dataset, fill(5, 'Armadyl components'), 'armour', 'standard');
    expect(weapon.map((o) => o[0]!.perk)).not.toContain('Devoted');
    expect(armour.map((o) => o[0]!.perk)).toContain('Devoted');
  });

  it('makes ancient-only ranks reachable only in an ancient gizmo', () => {
    const maxRank = (kind: 'standard' | 'ancient', n: number): number => {
      const perks = perkRankProbabilities(dataset, fill(n, 'Precise components'), 'weapon', kind);
      const precise = perks.find((o) => o[0]!.perk === 'Precise') ?? [];
      return Math.max(...precise.map((o) => o.rank), 0);
    };
    // Precise rank 6 is flagged ancientOnly in the wiki data.
    expect(dataset.perks['Precise']!.ranks.some((r) => r.rank === 6 && r.ancientOnly)).toBe(true);
    expect(maxRank('standard', 5)).toBeLessThanOrEqual(5);
    expect(maxRank('ancient', 9)).toBe(6);
  });

  it('weakens non-ancient materials inside an ancient gizmo', () => {
    const material = dataset.perkMaterials['Precise components']!;
    expect(material.ancient).toBe(false);

    const standard = perkRankProbabilities(dataset, fill(5, 'Precise components'), 'weapon', 'standard');
    const ancient = perkRankProbabilities(dataset, fill(5, 'Precise components'), 'weapon', 'ancient');

    const expected = (outcomes: ReturnType<typeof perkRankProbabilities>) => {
      const precise = outcomes.find((o) => o[0]!.perk === 'Precise') ?? [];
      return precise.reduce((acc, o) => acc + o.rank * o.probability, 0);
    };
    // Same five materials contribute less in an ancient gizmo.
    expect(expected(ancient)).toBeLessThan(expected(standard));
  });
});

describe('gizmoProbabilities', () => {
  it('produces an exact distribution summing to 1', () => {
    const result = gizmoProbabilities(dataset, fill(5, 'Precise components'), 'weapon', 'standard', 120);
    expect(result.exact).toBe(true);
    expect(sum(result.outcomes.map((o) => o.probability))).toBeCloseTo(1, 8);
  });

  it('never reports more than two perks, and never pairs a double-slot perk', () => {
    for (const material of ['Precise components', 'Ascended components', 'Armadyl components']) {
      const result = gizmoProbabilities(dataset, fill(5, material), 'weapon', 'standard', 120);
      for (const outcome of result.outcomes) {
        expect(outcome.perks.length).toBeLessThanOrEqual(2);
        if (outcome.perks.some((p) => dataset.perks[p.perk]?.doubleSlot)) {
          expect(outcome.perks).toHaveLength(1);
        }
      }
    }
  });

  it('gives 5x Precise components a strong Precise chance, paired with its real partners', () => {
    const result = gizmoProbabilities(dataset, fill(5, 'Precise components'), 'weapon', 'standard', 120);

    const precise = result.perkAtLeastRank.get('Precise');
    expect(precise).toBeDefined();
    expect(precise![0]).toBeGreaterThan(0.5);

    // These materials contribute to exactly three weapon perks; the partner
    // perks come from the live calculator data, not the stale Lua module.
    const contributing = new Set(
      dataset.perkMaterials['Precise components']!.weapon.map((c) => c.perk),
    );
    expect(contributing).toEqual(new Set(['Eruptive', 'Precise', 'Flanking']));
    for (const perk of result.perkAtLeastRank.keys()) expect(contributing.has(perk)).toBe(true);

    expect(result.emptyRate).toBeLessThan(0.05);
  });

  it('handles materials that give no perks at all', () => {
    const result = gizmoProbabilities(dataset, fill(5, 'Junk'), 'weapon', 'standard', 120);
    expect(result.emptyRate).toBe(1);
  });

  it('a higher Invention level never reduces the headline perk chance', () => {
    const rate = (level: number) =>
      gizmoProbabilities(dataset, fill(5, 'Precise components'), 'weapon', 'standard', level)
        .perkAtLeastRank.get('Precise')?.[0] ?? 0;
    expect(rate(120)).toBeGreaterThanOrEqual(rate(80) - 1e-9);
  });

  it('ancient gizmos take nine materials', () => {
    expect(SLOT_COUNT).toEqual({ standard: 5, ancient: 9 });
    const result = gizmoProbabilities(
      dataset,
      fill(9, 'Precise components'),
      'weapon',
      'ancient',
      120,
    );
    expect(sum(result.outcomes.map((o) => o.probability))).toBeCloseTo(1, 8);
  });
});

describe('findMaterialCombos', () => {
  it('finds and ranks combinations for a requested perk', () => {
    const combos = findMaterialCombos(dataset, [{ perk: 'Precise', minRank: 3 }], {
      gizmoType: 'weapon',
      kind: 'standard',
      inventionLevel: 120,
      limit: 8,
      allowedMaterials: ['Precise components', 'Armadyl components', 'Junk', 'Base parts'],
    });

    expect(combos.length).toBeGreaterThan(0);
    expect(combos[0]!.successRate).toBeGreaterThan(0);
    for (let i = 1; i < combos.length; i++) {
      expect(combos[i - 1]!.successRate).toBeGreaterThanOrEqual(combos[i]!.successRate);
    }
    for (const c of combos) expect(c.slots).toHaveLength(5);
  });

  it('costs combinations when material prices are supplied', () => {
    const combos = findMaterialCombos(dataset, [{ perk: 'Precise', minRank: 1 }], {
      gizmoType: 'weapon',
      kind: 'standard',
      inventionLevel: 120,
      limit: 5,
      allowedMaterials: ['Precise components', 'Junk'],
      materialCosts: { 'Precise components': 1000, Junk: 0 },
    });
    const priced = combos.find((c) => c.cost !== undefined);
    expect(priced).toBeDefined();
    expect(priced!.costPerSuccess).toBeGreaterThan(0);
  });

  it('returns nothing for a perk no material provides', () => {
    expect(
      findMaterialCombos(dataset, [{ perk: 'Not A Perk', minRank: 1 }], {
        gizmoType: 'weapon',
        kind: 'standard',
        inventionLevel: 120,
        limit: 5,
      }),
    ).toEqual([]);
  });
});
