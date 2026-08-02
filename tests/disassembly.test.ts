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
  rankComponentSources,
  type EngineOptions,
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

describe('rankComponentSources', () => {
  const ds = (): Dataset => {
    const d = fixture();
    d.items = [
      baseItem({ name: 'Poor', geId: 1, level: 50, junk: 45 }),
      baseItem({ name: 'Good', geId: 2, level: 90, junk: 0 }),
      baseItem({ name: 'Untradeable', geId: undefined, level: 90, junk: 0 }),
    ];
    return d;
  };

  it('ranks by odds, not by yield', () => {
    const d = ds();
    // 'Blade' has a better chance (30%) than 'strong' (20%) in the fixture.
    d.items = [
      baseItem({ name: 'BetterOdds', geId: 1, level: 90, junk: 0 }),
      baseItem({ name: 'WorseOdds', geId: 2, level: 90, junk: 0 }),
    ];
    const blade = rankComponentSources(d, 'blade').sources[0]!;
    const strong = rankComponentSources(d, 'strong').sources[0]!;
    expect(blade.yield.chance).toBeGreaterThan(strong.yield.chance);
  });

  /**
   * Regression: ranking by components-per-item recommended three Elder rune
   * swords over twenty-five thousand mithril javelins. Without prices, the
   * high-yield item is nearly always the wildly expensive one, so equal odds
   * must resolve toward the lower-tier item.
   */
  it('breaks ties toward the cheaper, lower-level item', () => {
    const d = ds();
    const { sources } = rankComponentSources(d, 'strong');
    // 'Poor' is level 50, 'Good' is level 90; both have the same 20% chance.
    expect(sources.map((s) => s.item.name)).toEqual(['Poor', 'Good']);
    expect(sources[0]!.yield.chance).toBeCloseTo(sources[1]!.yield.chance, 10);
    // The lower-tier pick genuinely yields less per disassembly — that is the
    // trade being made deliberately.
    expect(sources[0]!.yield.expectedPerDisassembly).toBeLessThan(
      sources[1]!.yield.expectedPerDisassembly,
    );
  });

  it('prefers the plain item over its upgraded variant at equal odds and level', () => {
    const d = fixture();
    d.items = [
      baseItem({ name: 'Elder rune platebody + 5', geId: 1, level: 90, junk: 0, compQty: 288 }),
      baseItem({ name: 'Elder rune platebody', geId: 2, level: 90, junk: 0, compQty: 4 }),
    ];
    const { sources } = rankComponentSources(d, 'strong');
    expect(sources[0]!.item.name).toBe('Elder rune platebody');
  });

  it('excludes untradeable items by default and counts them', () => {
    const { sources, excluded } = rankComponentSources(ds(), 'strong');
    expect(sources).toHaveLength(2);
    expect(excluded.untradeable).toBe(1);
  });

  it('can include untradeable items when asked', () => {
    const { sources } = rankComponentSources(ds(), 'strong', {
      ...DEFAULT_OPTIONS,
      tradeableOnly: false,
    });
    expect(sources).toHaveLength(3);
  });

  it('reports yield per item consumed, not per action, for bulk items', () => {
    const d = fixture();
    d.items = [
      // Same yield per action, but consumes 10 items to get it.
      baseItem({ name: 'Bulk', geId: 1, level: 90, junk: 0, itemQty: 10 }),
      baseItem({ name: 'Single', geId: 2, level: 90, junk: 0, itemQty: 1 }),
    ];
    const { sources } = rankComponentSources(d, 'strong');
    const bulk = sources.find((s) => s.item.name === 'Bulk')!;
    const single = sources.find((s) => s.item.name === 'Single')!;
    expect(single.perItem).toBeCloseTo(0.4, 10);
    expect(bulk.perItem).toBeCloseTo(0.04, 10);
    // And that feeds the item count you are told to buy.
    expect(planAcquisition(bulk, 40).itemsNeeded).toBe(1000);
    expect(planAcquisition(single, 40).itemsNeeded).toBe(100);
  });
});

describe('planAcquisition', () => {
  it('converts a material target into a number of items', () => {
    const d = fixture();
    d.items = [baseItem({ name: 'Src', geId: 1, level: 90, junk: 0, buyLimit: 100 })];
    const { sources } = rankComponentSources(d, 'strong');
    const plan = planAcquisition(sources[0]!, 400);

    // 0.4 per disassembly -> 1000 disassemblies -> 1000 items
    expect(plan.disassembliesNeeded).toBeCloseTo(1000, 10);
    expect(plan.itemsNeeded).toBe(1000);
    expect(plan.buyLimitWindows).toBe(10); // 1000 / 100 per 4h
  });

  it('rounds up — you cannot disassemble a fraction of an item', () => {
    const d = fixture();
    d.items = [baseItem({ name: 'Src', geId: 1, level: 90, junk: 0 })];
    const { sources } = rankComponentSources(d, 'strong');
    expect(planAcquisition(sources[0]!, 1).itemsNeeded).toBe(3); // 1/0.4 = 2.5 -> 3
  });
});

describe('chooseBestPlan', () => {
  /**
   * Regression: rounding matters at small quantities. Needing 40 of something a
   * crate supplies 100 of costs exactly one crate, which is genuinely fewer
   * items than a thousand of a low-yield source.
   */
  it('accounts for rounding at small quantities', () => {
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
    const { sources } = rankComponentSources(d, 'strong');
    expect(chooseBestPlan(sources, 40)!.source.item.name).toBe('Crate');
    expect(chooseBestPlan(sources, 40)!.itemsNeeded).toBe(1);
  });

  it('returns undefined when there are no sources', () => {
    expect(chooseBestPlan([], 10)).toBeUndefined();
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

  it('finds a source for every material of that recipe', () => {
    const recipe = dataset.recipes.find((r) => r.name === 'Ancient weapon gizmo shell')!;
    const plan = planRecipe(dataset, recipe, 20);

    expect(plan.unsourcedMaterials).toEqual([]);

    const historic = plan.requirements.find((r) => r.materialKey === 'historic')!;
    expect(historic.required).toBe(400); // 20 per shell x 20 shells
    expect(historic.sources.length).toBeGreaterThan(0);
    expect(historic.best!.itemsNeeded).toBeGreaterThan(0);

    // Historic components are ancient-rarity and come via special materials.
    expect(historic.rarity).toBe('ancient');
    expect(historic.sources[0]!.yield.viaSpecial).toBe(true);
  });

  it('scales requirements with the requested quantity', () => {
    const recipe = dataset.recipes.find((r) => r.name === 'Ancient weapon gizmo shell')!;
    const one = planRecipe(dataset, recipe, 1);
    const twenty = planRecipe(dataset, recipe, 20);
    expect(one.requirements[0]!.required * 20).toBe(twenty.requirements[0]!.required);
  });

  it('needs no network access — the dataset carries everything', () => {
    const recipe = dataset.recipes.find((r) => r.name === 'Ancient weapon gizmo shell')!;
    const plan = planRecipe(dataset, recipe, 5);
    // Buy limits come from the baked dataset, not a live call.
    expect(plan.requirements.some((r) => r.best?.buyLimitWindows !== undefined)).toBe(true);
  });
});
