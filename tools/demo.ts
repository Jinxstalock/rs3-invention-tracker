/**
 * Prints the same answer the app shows, in the terminal.
 *
 * Handy for sanity-checking the maths without opening Alt1. Needs no network
 * access — everything comes from the baked dataset.
 *
 * Run: npx tsx tools/demo.ts "Ancient weapon gizmo shell" 20
 */

import { readFileSync } from 'node:fs';

import type { Dataset } from '../src/data/schema.ts';
import { DEFAULT_OPTIONS, planRecipe, type EngineOptions } from '../src/engine/disassembly.ts';

const dataset = JSON.parse(readFileSync('src/data/dataset.json', 'utf8')) as Dataset;

const recipeName = process.argv[2] ?? 'Ancient weapon gizmo shell';
const quantity = Number(process.argv[3] ?? 20);

const nf = new Intl.NumberFormat('en-GB');

const recipe = dataset.recipes.find((r) => r.name.toLowerCase() === recipeName.toLowerCase());
if (!recipe) {
  console.error(`No Invention recipe named "${recipeName}".`);
  process.exitCode = 1;
} else {
  const options: EngineOptions = { ...DEFAULT_OPTIONS };
  const plan = planRecipe(dataset, recipe, quantity, options);

  console.log(`\n=== ${quantity} x ${recipe.name} ===`);
  console.log(
    `Requires: ${recipe.skills.map((s) => `${s.skill} ${s.level ?? ''}`.trim()).join(', ')}` +
      (recipe.discovery ? ` · unlock: ${recipe.discovery}` : ''),
  );

  console.log('\nYOU NEED:');
  for (const req of plan.requirements) {
    const rarity = dataset.materials[req.materialKey]?.rarity ?? '?';
    console.log(`  ${nf.format(req.required).padStart(7)} x ${req.materialName}  (${rarity})`);
  }

  console.log('\nBEST THING TO DISASSEMBLE:');
  for (const req of plan.requirements) {
    const best = req.best;
    if (!best) {
      console.log(`\n  ${req.materialName}: nothing tradeable gives this component`);
      continue;
    }
    const limit =
      best.buyLimitWindows && best.buyLimitWindows > 1
        ? `  [${best.buyLimitWindows} buy-limit windows, ~${best.buyLimitWindows * 4}h]`
        : '';
    console.log(
      `\n  ${req.materialName} (need ${nf.format(req.required)})` +
        `\n    -> ${nf.format(best.itemsNeeded)} x ${best.source.item.name}` +
        `  (${best.source.yield.expectedPerDisassembly.toFixed(3)} per disassembly,` +
        ` ${(best.source.yield.chance * 100).toFixed(2)}% chance` +
        `${best.source.yield.viaSpecial ? ', special' : ''})${limit}`,
    );
    for (const s of req.sources.filter((x) => x !== best.source).slice(0, 3)) {
      console.log(
        `       or ${s.item.name.slice(0, 34).padEnd(34)} ` +
          `${s.yield.expectedPerDisassembly.toFixed(3).padStart(8)}/dis  ` +
          `${(s.yield.chance * 100).toFixed(2).padStart(6)}%`,
      );
    }
  }

  if (plan.unsourcedMaterials.length > 0) {
    console.log(`\nNO TRADEABLE SOURCE: ${plan.unsourcedMaterials.join(', ')}`);
  }
  console.log();
}
