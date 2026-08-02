import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Dataset, DatasetItem } from '../src/data/schema.ts';
import {
  DEFAULT_OPTIONS,
  chooseBestPlan,
  junkChancePercent,
  materialYield,
  planAcquisition,
  planRecipe,
  priceOf,
  rankComponentSources,
  type EngineOptions,
  type PriceMap,
} from '../src/engine/disassembly.ts';

/** A tiny hand-built dataset so the maths is checkable by hand. */
function fixture(): Dataset {
  return {
    meta: {
      builtAt: '2026-01-01T00:00:00.000Z',
      itemCount: 0,
      tradeableItemCount: 0,
      recipeCount: 0,
      perkCount: 0,
      sources: [],
    },
    materials: {
      simple: { key: 'simple', name: 'Simple parts', rarity: 'common' },
      blade: { key: 'blade', name: 'Blade parts', rarity: 'common' },
      strong: { key: 'strong', name: 'Strong components', rarity: 'uncommon' },
      historic: { key: 'historic', name: 'Historic components', rarity: 'ancient' },
    },
    categories: {
      // 80 common + 20 uncommon = 100 total.
      testcat: {
        weights: { simple: 50, blade: 30, strong: 20 },
        total: 100,
        // (100 - 20*1.2) / 80 = 0.95
        masterModifier: 0.95,
      },
    },
    items: [],
    recipes: [],
    perks: {},
    perkMaterials: {},
    perkRankTables: {},
  };
}

const baseItem = (over: Partial<DatasetItem> = {}): DatasetItem => ({
  name: 'Test item',
  geId: 1,
  level: 50,
  junk: junkChancePercent(50),
  category: 'testcat',
  compQty: 2,
  itemQty: 1,
  ...over,
});

describe('junkChancePercent', () => {
  it('is a straight line below level 75', () => {
    expect(junkChancePercent(1)).toBeCloseTo(98.9, 5);
    expect(junkChancePercent(50)).toBeCloseTo(45, 5);
    expect(junkChancePercent(74)).toBeCloseTo(18.6, 5);
  });

  it('uses the lookup table for 75-89', () => {
    expect(junkChancePercent(75)).toBe(4.2);
    expect(junkChancePercent(85)).toBe(1.0);
    expect(junkChancePercent(89)).toBe(0.3);
  });

  it('is zero at 90 and above', () => {
    expect(junkChancePercent(90)).toBe(0);
    expect(junkChancePercent(120)).toBe(0);
  });

  it('has a discontinuity at 75 — the curve is not continuous, by design', () => {
    // 100 - 1.1*74 = 18.6, but level 75 drops to 4.2. This mirrors the wiki.
    expect(junkChancePercent(74)).toBeGreaterThan(junkChancePercent(75));
  });
});

describe('materialYield — category materials', () => {
  it('applies junk: expected = (1 - junk) x chance x compQty', () => {
    const ds = fixture();
    const item = baseItem({ level: 50, junk: 45 });
    const y = materialYield(ds, item, 'strong');
    // chance = 20/100 = 0.2; junk 45% -> 0.55; compQty 2
    expect(y.chance).toBeCloseTo(0.2, 10);
    expect(y.expectedPerDisassembly).toBeCloseTo(0.55 * 0.2 * 2, 10);
    expect(y.viaSpecial).toBe(false);
  });

  it('yields nothing for a material the category does not produce', () => {
    const ds = fixture();
    expect(materialYield(ds, baseItem(), 'historic').expectedPerDisassembly).toBe(0);
  });

  it('a level 90+ item suffers no junk', () => {
    const ds = fixture();
    const item = baseItem({ level: 90, junk: junkChancePercent(90) });
    expect(materialYield(ds, item, 'strong').expectedPerDisassembly).toBeCloseTo(0.2 * 2, 10);
  });
});

describe('materialYield — Master Invention', () => {
  const opts: EngineOptions = { ...DEFAULT_OPTIONS, masterInvention: true };

  it('raises uncommon/rare/ancient chances by 20%', () => {
    const ds = fixture();
    const item = baseItem({ level: 90, junk: 0 });
    const plain = materialYield(ds, item, 'strong');
    const master = materialYield(ds, item, 'strong', opts);
    expect(master.chance).toBeCloseTo(plain.chance * 1.2, 10);
  });

  it('applies the balancing modifier to common materials', () => {
    const ds = fixture();
    const item = baseItem({ level: 90, junk: 0 });
    const master = materialYield(ds, item, 'simple', opts);
    // 0.5 * 0.95
    expect(master.chance).toBeCloseTo(0.475, 10);
  });
});

describe('materialYield — special materials', () => {
  it('ignores junk entirely', () => {
    const ds = fixture();
    // A level 24 item would otherwise lose 73.6% to junk.
    const item = baseItem({
      level: 24,
      junk: junkChancePercent(24),
      category: '',
      specials: [{ key: 'historic', quantity: 20, chance: 0.8 }],
    });
    const y = materialYield(ds, item, 'historic');
    expect(y.viaSpecial).toBe(true);
    expect(y.expectedPerDisassembly).toBeCloseTo(16, 10); // 20 * 0.8, no junk
  });

  it('reports an unknown chance rather than assuming one', () => {
    const ds = fixture();
    const item = baseItem({ category: '', specials: [{ key: 'historic', quantity: 1 }] });
    const y = materialYield(ds, item, 'historic');
    expect(y.chanceUnknown).toBe(true);
    expect(y.expectedPerDisassembly).toBe(0);
  });

  it('adds special and category yields when an item provides both', () => {
    const ds = fixture();
    const item = baseItem({
      level: 90,
      junk: 0,
      specials: [{ key: 'strong', quantity: 5, chance: 0.5 }],
    });
    const y = materialYield(ds, item, 'strong');
    // special 5*0.5 = 2.5, category 1*0.2*2 = 0.4
    expect(y.expectedPerDisassembly).toBeCloseTo(2.9, 10);
  });
});

describe('priceOf', () => {
  it('defaults to the instant-buy side, because you are buying', () => {
    expect(priceOf({ high: 100, low: 80 }, 'high')).toBe(100);
    expect(priceOf({ high: 100, low: 80 }, 'low')).toBe(80);
    expect(priceOf({ high: 100, low: 80 }, 'mid')).toBe(90);
  });

  it('falls back to whichever side exists', () => {
    expect(priceOf({ low: 80 }, 'high')).toBe(80);
    expect(priceOf({ high: 100 }, 'low')).toBe(100);
    expect(priceOf(undefined, 'high')).toBeUndefined();
  });
});

describe('rankComponentSources', () => {
  const ds = (): Dataset => {
    const d = fixture();
    d.items = [
      baseItem({ name: 'Cheap', geId: 1, level: 90, junk: 0, buyLimit: 100 }),
      baseItem({ name: 'Pricey', geId: 2, level: 90, junk: 0, buyLimit: 100 }),
      baseItem({ name: 'Untradeable', geId: undefined }),
      baseItem({ name: 'Unpriced', geId: 99, level: 90, junk: 0 }),
    ];
    return d;
  };

  const prices: PriceMap = {
    '1': { high: 100 },
    '2': { high: 1000 },
  };

  it('sorts cheapest cost-per-component first', () => {
    const { sources } = rankComponentSources(ds(), 'strong', prices, {}, DEFAULT_OPTIONS);
    expect(sources.map((s) => s.item.name)).toEqual(['Cheap', 'Pricey']);
    // 100 gp / (0.2 * 2) = 250
    expect(sources[0]!.costPerComponent).toBeCloseTo(250, 10);
  });

  it('excludes untradeable and unpriced items, and counts them', () => {
    const { sources, excluded } = rankComponentSources(ds(), 'strong', prices, {}, DEFAULT_OPTIONS);
    expect(sources).toHaveLength(2);
    expect(excluded.noPrice).toBe(1);
  });

  it('honours the liquidity filters', () => {
    const volumes = { '1': 5, '2': 100000 };
    const { sources } = rankComponentSources(ds(), 'strong', prices, volumes, {
      ...DEFAULT_OPTIONS,
      minDailyVolume: 1000,
    });
    // "Cheap" is cheapest but barely trades, so it is filtered out.
    expect(sources.map((s) => s.item.name)).toEqual(['Pricey']);
  });

  it('accounts for items consumed in bulk via itemQty', () => {
    const d = ds();
    d.items = [baseItem({ name: 'Bulk', geId: 1, level: 90, junk: 0, itemQty: 10 })];
    const { sources } = rankComponentSources(d, 'strong', prices, {}, DEFAULT_OPTIONS);
    // 10 items at 100 gp each per disassembly = 1000 gp / 0.4 mats
    expect(sources[0]!.pricePerDisassembly).toBe(1000);
    expect(sources[0]!.costPerComponent).toBeCloseTo(2500, 10);
  });
});

describe('chooseBestPlan', () => {
  /**
   * Regression: a bulk item can win on cost-per-component and still cost more
   * in practice, because you cannot buy a fraction of it. Recommending by
   * cost-per-component told players to spend 2.8m on a 100-component crate when
   * they needed 40 and 1.2m of a cheaper source would do.
   */
  it('prefers real total cost over cost-per-component for lumpy sources', () => {
    const d = fixture();
    d.items = [
      // Crate: one purchase yields 100, at 280 gp per component.
      baseItem({
        name: 'Crate',
        geId: 1,
        level: 90,
        junk: 0,
        category: '',
        compQty: 0,
        specials: [{ key: 'strong', quantity: 100, chance: 1 }],
      }),
      // Trickle: 0.4 per disassembly at 290 gp per component — nominally worse.
      baseItem({ name: 'Trickle', geId: 2, level: 90, junk: 0 }),
    ];
    const prices: PriceMap = { '1': { high: 28_000 }, '2': { high: 116 } };

    const { sources } = rankComponentSources(d, 'strong', prices, {}, DEFAULT_OPTIONS);
    // The crate does rank first on cost per component.
    expect(sources[0]!.item.name).toBe('Crate');
    expect(sources[0]!.costPerComponent).toBeLessThan(sources[1]!.costPerComponent);

    // But for 40 components the trickle is genuinely cheaper overall.
    const best = chooseBestPlan(sources, 40)!;
    expect(best.source.item.name).toBe('Trickle');
    expect(best.estimatedCost).toBeLessThan(28_000);
  });

  it('still picks the bulk source when the quantity justifies it', () => {
    const d = fixture();
    d.items = [
      baseItem({
        name: 'Crate',
        geId: 1,
        level: 90,
        junk: 0,
        category: '',
        compQty: 0,
        specials: [{ key: 'strong', quantity: 100, chance: 1 }],
      }),
      baseItem({ name: 'Trickle', geId: 2, level: 90, junk: 0 }),
    ];
    const prices: PriceMap = { '1': { high: 28_000 }, '2': { high: 116 } };
    const { sources } = rankComponentSources(d, 'strong', prices, {}, DEFAULT_OPTIONS);
    expect(chooseBestPlan(sources, 1000)!.source.item.name).toBe('Crate');
  });

  it('returns undefined when there are no sources', () => {
    expect(chooseBestPlan([], 10)).toBeUndefined();
  });
});

describe('planAcquisition', () => {
  it('converts a material target into an item shopping quantity', () => {
    const d = fixture();
    d.items = [baseItem({ name: 'Src', geId: 1, level: 90, junk: 0, buyLimit: 100 })];
    const { sources } = rankComponentSources(d, 'strong', { '1': { high: 100 } }, { '1': 50_000 });
    const plan = planAcquisition(sources[0]!, 400);

    // expected 0.4 per disassembly -> 1000 disassemblies -> 1000 items
    expect(plan.disassembliesNeeded).toBeCloseTo(1000, 10);
    expect(plan.itemsToBuy).toBe(1000);
    expect(plan.estimatedCost).toBe(100_000);
    expect(plan.buyLimitWindows).toBe(10); // 1000 / 100 per 4h
    expect(plan.volumeShare).toBeCloseTo(0.02, 10);
  });

  it('rounds items up — you cannot buy a fraction of an item', () => {
    const d = fixture();
    d.items = [baseItem({ name: 'Src', geId: 1, level: 90, junk: 0 })];
    const { sources } = rankComponentSources(d, 'strong', { '1': { high: 7 } }, {});
    expect(planAcquisition(sources[0]!, 1).itemsToBuy).toBe(3); // 1/0.4 = 2.5 -> 3
  });
});

/**
 * End-to-end against the real committed dataset. This is the test that would
 * have caught special materials being missed: before that fix, Historic
 * components had zero sources and the whole feature silently returned nothing.
 */
describe('planRecipe against the shipped dataset', () => {
  const dataset = JSON.parse(
    readFileSync(join(process.cwd(), 'src/data/dataset.json'), 'utf8'),
  ) as Dataset;

  it('knows the Ancient weapon gizmo shell recipe', () => {
    const recipe = dataset.recipes.find((r) => r.name === 'Ancient weapon gizmo shell');
    expect(recipe).toBeDefined();
    const mats = Object.fromEntries(recipe!.materials.map((m) => [m.key, m.quantity]));
    expect(mats).toEqual({ blade: 20, historic: 20, classic: 2, strong: 2 });
  });

  it('finds priced sources for every material of that recipe', () => {
    const recipe = dataset.recipes.find((r) => r.name === 'Ancient weapon gizmo shell')!;

    // Price every tradeable item at a flat 1000gp so the test does not depend
    // on live market data; we are asserting reachability, not gp values.
    const prices: PriceMap = {};
    for (const item of dataset.items) {
      if (item.geId !== undefined) prices[String(item.geId)] = { high: 1000 };
    }

    const plan = planRecipe(dataset, recipe, 20, prices, {}, DEFAULT_OPTIONS);
    expect(plan.unpricedMaterials).toEqual([]);

    const historic = plan.requirements.find((r) => r.materialKey === 'historic')!;
    expect(historic.required).toBe(400); // 20 per shell x 20 shells
    expect(historic.sources.length).toBeGreaterThan(0);
    expect(historic.best!.itemsToBuy).toBeGreaterThan(0);

    // Historic components are ancient-rarity and come via special materials.
    expect(historic.rarity).toBe('ancient');
    expect(historic.sources[0]!.yield.viaSpecial).toBe(true);
  });

  it('scales requirements with the requested quantity', () => {
    const recipe = dataset.recipes.find((r) => r.name === 'Ancient weapon gizmo shell')!;
    const prices: PriceMap = {};
    for (const item of dataset.items) {
      if (item.geId !== undefined) prices[String(item.geId)] = { high: 1000 };
    }
    const one = planRecipe(dataset, recipe, 1, prices, {});
    const twenty = planRecipe(dataset, recipe, 20, prices, {});
    expect(one.requirements[0]!.required * 20).toBe(twenty.requirements[0]!.required);
  });
});
