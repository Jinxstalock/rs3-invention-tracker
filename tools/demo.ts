/**
 * End-to-end smoke check against LIVE Grand Exchange prices.
 *
 * Prints the same numbers the Craft tab shows, in the terminal, so the maths
 * can be sanity-checked without opening Alt1.
 *
 * Run: npx tsx tools/demo.ts "Ancient weapon gizmo shell" 20
 */

import { readFileSync } from 'node:fs';

import type { Dataset } from '../src/data/schema.ts';
import {
  DEFAULT_OPTIONS,
  planRecipe,
  type EngineOptions,
  type PriceMap,
  type VolumeMap,
} from '../src/engine/disassembly.ts';
import { USER_AGENT } from './dataset/sources.ts';

const dataset = JSON.parse(readFileSync('src/data/dataset.json', 'utf8')) as Dataset;

const recipeName = process.argv[2] ?? 'Ancient weapon gizmo shell';
const quantity = Number(process.argv[3] ?? 20);

const nf = new Intl.NumberFormat('en-GB');
const gp = (v: number | undefined): string => {
  if (v === undefined || !Number.isFinite(v)) return '—';
  const n = Math.round(v);
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}b`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(2)}m`;
  if (abs >= 1e4) return `${(n / 1e3).toFixed(1)}k`;
  return nf.format(n);
};

async function main(): Promise<void> {
  const headers = { 'User-Agent': USER_AGENT };
  const [latest, volumes] = await Promise.all([
    fetch('https://prices.runescape.wiki/api/v2/rs/latest', { headers }).then(
      (r) => r.json() as Promise<{ data: PriceMap }>,
    ),
    fetch('https://prices.runescape.wiki/api/v2/rs/volumes', { headers }).then(
      (r) => r.json() as Promise<{ data: VolumeMap }>,
    ),
  ]);

  const recipe = dataset.recipes.find(
    (r) => r.name.toLowerCase() === recipeName.toLowerCase(),
  );
  if (!recipe) {
    console.error(`No Invention recipe named "${recipeName}".`);
    process.exitCode = 1;
    return;
  }

  const options: EngineOptions = { ...DEFAULT_OPTIONS, minDailyVolume: 100, minBuyLimit: 10 };
  const plan = planRecipe(dataset, recipe, quantity, latest.data, volumes.data, options);

  console.log(`\n=== ${quantity} x ${recipe.name} ===`);
  console.log(
    `Requires: ${recipe.skills.map((s) => `${s.skill} ${s.level ?? ''}`).join(', ')}` +
      (recipe.discovery ? ` · unlock: ${recipe.discovery}` : ''),
  );
  console.log(`\nESTIMATED TOTAL: ${gp(plan.totalEstimatedCost)}\n`);

  for (const req of plan.requirements) {
    const rarity = dataset.materials[req.materialKey]?.rarity ?? '?';
    console.log(`--- ${nf.format(req.required)} x ${req.materialName} (${rarity}) ---`);
    if (!req.best) {
      console.log('    no priced source found\n');
      continue;
    }
    const b = req.best;
    console.log(
      `  RECOMMENDED: buy ${nf.format(b.itemsToBuy)} x ${b.source.item.name}  ≈ ${gp(b.estimatedCost)}`,
    );
    console.log(
      `               ${b.source.yield.viaSpecial ? 'special' : 'category'} material · ` +
        `chance ${(b.source.yield.chance * 100).toFixed(2)}% · ` +
        `${b.source.yield.expectedPerDisassembly.toFixed(3)}/disassembly · ` +
        `${gp(b.source.costPerComponent)} per component` +
        (b.buyLimitWindows && b.buyLimitWindows > 1
          ? ` · ${b.buyLimitWindows} buy-limit windows (${b.buyLimitWindows * 4}h)`
          : ''),
    );
    console.log('  alternatives:');
    for (const s of req.sources.slice(1, 5)) {
      console.log(
        `    ${s.item.name.slice(0, 32).padEnd(32)} ${gp(s.unitPrice).padStart(9)}  ` +
          `${(s.yield.chance * 100).toFixed(2).padStart(6)}%  ` +
          `${s.yield.expectedPerDisassembly.toFixed(3).padStart(8)}/dis  ` +
          `${gp(s.costPerComponent).padStart(9)}/comp  limit ${s.buyLimit ?? '—'}`,
      );
    }
    console.log();
  }

  if (plan.unpricedMaterials.length > 0) {
    console.log(`NOT PRICED: ${plan.unpricedMaterials.join(', ')}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
