/**
 * Stage 2 of the dataset build: turn the cached wiki + GE inputs into the
 * single JSON file the plugin ships with.
 *
 * The transform mirrors the wiki's own Module:Disassembly material calculator
 * so our numbers match the numbers players see on the wiki. Where that module
 * does something non-obvious, the reason is noted inline.
 *
 * Run: npm run data:build
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseLuaModuleToJs } from './lua.ts';
import { findTemplates, parseDisassembly, parseRecipe } from './wikitext.ts';
import { WIKI_MODULES } from './sources.ts';
import {
  MATERIAL_KEY_STRIP,
  type Dataset,
  type DatasetCategory,
  type DatasetItem,
  type DatasetMaterial,
  type DatasetPerk,
  type DatasetPerkMaterial,
  type DatasetPerkRankTable,
  type DatasetRecipe,
} from '../../src/data/schema.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = join(HERE, '.cache');
const OUT_DIR = join(HERE, '..', '..', 'src', 'data');

async function readCache(file: string): Promise<string> {
  return readFile(join(CACHE_DIR, file), 'utf8');
}

async function readCacheJson<T>(file: string): Promise<T> {
  return JSON.parse(await readCache(file)) as T;
}

function moduleFile(page: string): string {
  const mod = WIKI_MODULES.find((m) => m.page === page);
  if (!mod) throw new Error(`No cached module registered for ${page}`);
  return mod.file;
}

async function parseModule(page: string): Promise<Record<string, unknown>> {
  const mod = WIKI_MODULES.find((m) => m.page === page)!;
  const source = await readCache(moduleFile(page));
  const opts = mod.localName ? { localName: mod.localName } : undefined;
  return parseLuaModuleToJs(source, opts) as Record<string, unknown>;
}

/**
 * Normalise a material name to the key used by the weight tables and matinfo.
 * Mirrors Module:Disassembly material calculator's get_chance:
 *   lower(name), strip " part"/" parts", strip " component"/" components".
 * e.g. "Historic components" -> "historic", "Blade parts" -> "blade".
 */
export function materialKey(name: string): string {
  return name.toLowerCase().replace(MATERIAL_KEY_STRIP, '').trim();
}

type Rec = Record<string, unknown>;

const asRec = (v: unknown): Rec | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
const asNum = (v: unknown): number | undefined =>
  typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : undefined;
const asStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * Replicate the group-unpacking and aliasing that Module:Disassemble/data
 * performs before returning. Group entries expand into their members, which
 * inherit a fixed set of fields and may override any of them; every entry's
 * `alias` list then becomes an additional key for the same entry.
 */
function buildAllCategories(data: Rec): Map<string, Rec> {
  const COPIED_FIELDS = ['often', 'sometimes', 'rarely', 'x10', 'name', 'cat', 'nocalc'];
  const all = new Map<string, Rec>();

  for (const [key, rawEntry] of Object.entries(data)) {
    const entry = asRec(rawEntry);
    if (!entry) continue;
    if (entry['group'] === true) {
      const members = asRec(entry['members']) ?? {};
      for (const [memberKey, rawMember] of Object.entries(members)) {
        const member = asRec(rawMember) ?? {};
        const merged: Rec = {};
        for (const f of COPIED_FIELDS) {
          if (entry[f] !== undefined) merged[f] = entry[f];
        }
        Object.assign(merged, member);
        all.set(memberKey, merged);
      }
    } else {
      all.set(key, entry);
    }
  }

  // Aliases are applied after unpacking, over a snapshot of the real names.
  for (const name of [...all.keys()]) {
    const entry = all.get(name)!;
    const alias = entry['alias'];
    if (Array.isArray(alias)) {
      for (const a of alias) {
        if (typeof a === 'string') all.set(a, entry);
      }
    }
  }

  return all;
}

/**
 * Recompute the per-category totals exactly as the weight module does at load:
 *   commontotal = sum of weights for materials whose rarity is 'common'
 *   unctotal    = sum of everything else
 *   masterModifier = (total - unctotal*1.2) / commontotal, else 1
 * The modifier exists because Master Invention raises uncommon/rare chances by
 * 20%, and the common materials absorb the difference.
 */
function buildCategoryWeights(
  weights: Rec,
  matinfo: Record<string, string>,
): Map<string, DatasetCategory> {
  const out = new Map<string, DatasetCategory>();

  for (const [catName, rawTable] of Object.entries(weights)) {
    const table = asRec(rawTable);
    if (!table) continue;

    const materialWeights: Record<string, number> = {};
    let commonTotal = 0;
    let uncommonTotal = 0;

    for (const [mat, rawWeight] of Object.entries(table)) {
      if (mat.startsWith('_')) continue;
      const w = asNum(rawWeight);
      if (w === undefined) continue;
      materialWeights[mat] = w;
      if (matinfo[mat] === 'common') commonTotal += w;
      else uncommonTotal += w;
    }

    const total = commonTotal + uncommonTotal;
    const masterModifier =
      commonTotal > 0 && uncommonTotal > 0 ? (total - uncommonTotal * 1.2) / commonTotal : 1;

    out.set(catName, { weights: materialWeights, total, masterModifier });
  }

  return out;
}

/** The junk-chance curve, from Module:Disassembly material calculator. */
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

interface GeMappingEntry {
  id: number;
  name: string;
  limit?: number;
  members?: boolean;
  value?: number;
  highalch?: number;
  lowalch?: number;
  examine?: string;
  icon?: string;
}


const GIZMO_TYPES = ['weapon', 'armour', 'tool'] as const;

interface GadgetContribution {
  perk: string;
  base: number;
  roll: number;
}

interface GadgetData {
  comps: Record<
    string,
    { weapon?: GadgetContribution[]; armour?: GadgetContribution[]; tool?: GadgetContribution[]; ancient?: boolean }
  >;
  perks: Record<
    string,
    { doubleslot?: boolean; ranks: Array<{ rank?: number; threshold: number; cost: number; ancientOnly?: number | boolean }> }
  >;
}

/**
 * The gadget is a JS file of the form `const data = {...}` followed by loader
 * plumbing. Extract the object literal and parse it as JSON — it is pure data.
 */
function parseGadgetData(source: string): GadgetData {
  const start = source.indexOf('{', source.indexOf('const data'));
  if (start === -1) throw new Error('Gadget-perkcalc-data.js: could not find the data object');

  let depth = 0;
  let end = -1;
  let inString: string | null = null;
  for (let i = start; i < source.length; i++) {
    const ch = source[i]!;
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") inString = ch;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end === -1) throw new Error('Gadget-perkcalc-data.js: unbalanced braces');
  return JSON.parse(source.slice(start, end)) as GadgetData;
}

/**
 * Fail the build if upstream changes the two constants we hard-coded into the
 * engine. Silently drifting from the reference implementation would make every
 * ancient-gizmo probability wrong with no visible symptom.
 */
function assertGadgetConstants(core: string): void {
  const normalised = core.replace(/\s+/g, ' ');
  const checks: Array<[string, RegExp]> = [
    ['ancient gizmos roll 6 budget dice (5 otherwise)', /\(\s*ancient\s*\?\s*6\s*:\s*5\s*\)/],
    ['non-ancient materials are scaled to 0.8 in ancient gizmos', /\*\s*0\.8\s*\)/],
    ['budget die size is 20 + floor(level/2)', /20\s*\+\s*\(?~~\(?\s*invLevel\s*\/\s*2/],
  ];
  const failed = checks.filter(([, re]) => !re.test(normalised)).map(([what]) => what);
  if (failed.length > 0) {
    throw new Error(
      'Gadget-perkcalc-core.js no longer matches the constants ported into ' +
        'src/engine/perks.ts. Re-read it before trusting any perk odds.\n  - ' +
        failed.join('\n  - '),
    );
  }
}

async function main(): Promise<void> {
  process.stdout.write('Parsing wiki Lua modules…\n');

  const disassembleData = await parseModule('Module:Disassemble/data');
  const weightData = await parseModule('Module:Disassembly material calculator/data');
  const matinfoRaw = await parseModule('Module:Disassemble/matinfo');
  const overrides = await parseModule('Module:Disassembly category calculator/data');

  const matinfo: Record<string, string> = {};
  for (const [k, v] of Object.entries(matinfoRaw)) {
    if (typeof v === 'string') matinfo[k] = v;
  }

  const allCategories = buildAllCategories(disassembleData);
  const categoryWeights = buildCategoryWeights(weightData, matinfo);
  process.stdout.write(
    `  ${allCategories.size} disassembly categories, ${categoryWeights.size} weight tables, ` +
      `${Object.keys(matinfo).length} materials\n`,
  );

  // ---- Grand Exchange identity -------------------------------------------
  process.stdout.write('\nJoining item names to Grand Exchange IDs…\n');
  const mapping = await readCacheJson<GeMappingEntry[]>('ge-mapping.json');
  const byName = new Map<string, GeMappingEntry>();
  for (const entry of mapping) {
    // Keep the lowest ID on duplicate names; historical//reworked duplicates
    // sort higher and have no live price.
    const existing = byName.get(entry.name);
    if (!existing || entry.id < existing.id) byName.set(entry.name, entry);
  }

  // The wiki maps some page names to different Grand Exchange names.
  const gemwNames = asRec(overrides['gemwnames']) ?? {};
  const genericNames = asRec(overrides['names']) ?? {};
  const geNameFor = (page: string): string =>
    asStr(gemwNames[page]) ?? asStr(genericNames[page]) ?? page;

  // ---- Items --------------------------------------------------------------
  process.stdout.write('\nParsing {{Disassembly}} from item pages…\n');
  const itemWikitext = await readCacheJson<Record<string, string>>('item-wikitext.json');

  const items: DatasetItem[] = [];
  const unmatchedCategory = new Map<string, number>();
  let noGeId = 0;
  let noCategory = 0;

  let specialOnlyItems = 0;

  for (const [page, text] of Object.entries(itemWikitext)) {
    const templates = findTemplates(text, 'Disassembly');
    if (templates.length === 0) continue;
    const parsed = parseDisassembly(page, templates[0]!);
    if (!parsed.category) {
      noCategory++;
      continue;
    }

    const catKey = parsed.category.toLowerCase();
    const cat = allCategories.get(catKey);

    // `category = no` means the item has no category materials at all — but it
    // may still yield special materials, which is exactly how the rare
    // components are obtained. Keep those rather than dropping them.
    if (!cat && catKey !== 'no') {
      unmatchedCategory.set(catKey, (unmatchedCategory.get(catKey) ?? 0) + 1);
    }
    if (cat?.['nocalc'] === true) continue;

    const chanceCategory = cat ? asStr(cat['cat']) : undefined;
    const hasWeights = chanceCategory !== undefined && categoryWeights.has(chanceCategory);
    const specials = parsed.specials.filter((s) => s.key.length > 0);

    // Nothing useful to say about this item.
    if (!hasWeights && specials.length === 0) continue;
    if (!hasWeights) specialOnlyItems++;

    const ge = byName.get(geNameFor(page));
    if (!ge) noGeId++;

    const level = parsed.level ?? 1;
    const item: DatasetItem = {
      name: page,
      level,
      junk: Number(junkChancePercent(level).toFixed(2)),
      category: hasWeights ? chanceCategory! : '',
      compQty: asNum(cat?.['compqty']) ?? 1,
      itemQty: asNum(cat?.['itemqty']) ?? 1,
    };
    if (ge) {
      item.geId = ge.id;
      if (ge.limit !== undefined) item.buyLimit = ge.limit;
      if (ge.members !== undefined) item.members = ge.members;
    }
    // Groups that consume 10 items per disassembly are flagged x10 upstream.
    if (cat?.['x10'] === true) item.x10 = true;
    if (specials.length > 0) {
      item.specials = specials.map((s) => ({
        key: s.key,
        quantity: s.quantity,
        ...(s.chance !== undefined ? { chance: s.chance } : {}),
      }));
    }

    items.push(item);
  }

  items.sort((a, b) => a.name.localeCompare(b.name));
  process.stdout.write(
    `  ${items.length} disassemblable items (${items.filter((i) => i.geId !== undefined).length} tradeable)\n`,
  );
  process.stdout.write(`  skipped: ${noCategory} without a category, ${noGeId} without a GE id\n`);
  process.stdout.write(
    `  ${items.filter((i) => i.specials?.length).length} items yield special materials ` +
      `(${specialOnlyItems} yield ONLY specials)\n`,
  );
  if (unmatchedCategory.size > 0) {
    const worst = [...unmatchedCategory.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    process.stdout.write(
      `  ${unmatchedCategory.size} unknown category names, most common: ` +
        worst.map(([k, n]) => `${k} (${n})`).join(', ') +
        '\n',
    );
  }

  // ---- Recipes ------------------------------------------------------------
  process.stdout.write('\nParsing {{Infobox Recipe}} for Invention products…\n');
  const recipeWikitext = await readCacheJson<Record<string, string>>('recipe-wikitext.json');
  const recipePages = await readCacheJson<string[]>('recipe-pages.json');
  const recipeSource: Record<string, string> = { ...recipeWikitext };
  for (const page of recipePages) {
    if (!recipeSource[page] && itemWikitext[page]) recipeSource[page] = itemWikitext[page]!;
  }

  const recipes: DatasetRecipe[] = [];
  for (const [page, text] of Object.entries(recipeSource)) {
    for (const tpl of findTemplates(text, 'Infobox Recipe')) {
      const parsed = parseRecipe(page, tpl);
      const invention = parsed.skills.find((s) => s.skill.toLowerCase() === 'invention');
      if (!invention) continue;
      if (parsed.materials.length === 0) continue;

      const output = parsed.outputs[0];
      const recipe: DatasetRecipe = {
        name: output?.name ?? page,
        page,
        outputQty: output?.quantity ?? 1,
        materials: parsed.materials.map((m) => ({
          name: m.name,
          key: materialKey(m.name),
          quantity: m.quantity,
        })),
        skills: parsed.skills.map((s) => ({
          skill: s.skill,
          ...(s.level !== undefined ? { level: s.level } : {}),
          ...(s.experience !== undefined ? { experience: s.experience } : {}),
        })),
      };
      if (parsed.facility) recipe.facility = parsed.facility;
      if (parsed.discovery) recipe.discovery = parsed.discovery;

      const ge = byName.get(geNameFor(recipe.name));
      if (ge) recipe.geId = ge.id;

      recipes.push(recipe);
    }
  }

  // De-duplicate recipes that produce the same item (keep the first).
  const seenRecipe = new Set<string>();
  const uniqueRecipes = recipes.filter((r) => {
    const key = `${r.name}::${r.materials.map((m) => `${m.key}x${m.quantity}`).join('|')}`;
    if (seenRecipe.has(key)) return false;
    seenRecipe.add(key);
    return true;
  });
  uniqueRecipes.sort((a, b) => a.name.localeCompare(b.name));
  process.stdout.write(`  ${uniqueRecipes.length} Invention recipes\n`);

  // ---- Materials ----------------------------------------------------------
  const materials: Record<string, DatasetMaterial> = {};
  const displayNames = new Map<string, string>();
  for (const recipe of uniqueRecipes) {
    for (const m of recipe.materials) displayNames.set(m.key, m.name);
  }

  for (const [key, rarity] of Object.entries(matinfo)) {
    materials[key] = {
      key,
      name: displayNames.get(key) ?? key,
      rarity: rarity as DatasetMaterial['rarity'],
    };
  }
  // Materials that appear in weight tables but not matinfo still need an entry.
  for (const cat of categoryWeights.values()) {
    for (const mat of Object.keys(cat.weights)) {
      if (!materials[mat]) {
        materials[mat] = { key: mat, name: displayNames.get(mat) ?? mat, rarity: 'common' };
      }
    }
  }

  // ---- Perks --------------------------------------------------------------
  // The wiki's perk calculator gadget is the authoritative source: it resolves
  // contributions per gizmo type, flags ancient materials, and records
  // ancient-only ranks. The Lua modules do none of those things.
  const gadget = parseGadgetData(await readCache('perkcalc-data.js'));
  assertGadgetConstants(await readCache('perkcalc-core.js'));

  const perkAppliesTo: Record<string, { weapon: boolean; armour: boolean; tool: boolean }> = {};
  for (const comp of Object.values(gadget.comps)) {
    for (const gizmoType of GIZMO_TYPES) {
      for (const c of comp[gizmoType] ?? []) {
        const entry = (perkAppliesTo[c.perk] ??= { weapon: false, armour: false, tool: false });
        entry[gizmoType] = true;
      }
    }
  }

  const perks: Record<string, DatasetPerk> = {};
  for (const [name, def] of Object.entries(gadget.perks)) {
    const applies = perkAppliesTo[name] ?? { weapon: false, armour: false, tool: false };
    perks[name] = {
      name,
      ranks: (def.ranks ?? []).map((r, i) => ({
        rank: r.rank ?? i + 1,
        threshold: r.threshold,
        cost: r.cost,
        ancientOnly: r.ancientOnly === 1 || r.ancientOnly === true,
      })),
      doubleSlot: def.doubleslot === true,
      ...applies,
    };
  }

  const perkMaterials: Record<string, DatasetPerkMaterial> = {};
  for (const [name, comp] of Object.entries(gadget.comps)) {
    perkMaterials[name] = {
      name,
      key: materialKey(name),
      ancient: comp.ancient === true,
      weapon: comp.weapon ?? [],
      armour: comp.armour ?? [],
      tool: comp.tool ?? [],
    };
  }

  // Independent rank tables, shipped so tests can validate our port of the
  // generation algorithm against a source we did not derive it from.
  const perkRankSource = await parseModule('Module:Perks/materials');
  const perkRankTables: Record<string, DatasetPerkRankTable> = {};
  for (const [key, rawEntry] of Object.entries(perkRankSource)) {
    const entry = asRec(rawEntry);
    if (!entry) continue;
    const readRanges = (raw: unknown): Record<string, Array<[number, number]>> => {
      const table = asRec(raw);
      if (!table) return {};
      const out: Record<string, Array<[number, number]>> = {};
      for (const [perk, rawRanges] of Object.entries(table)) {
        if (!Array.isArray(rawRanges)) continue;
        const ranges: Array<[number, number]> = [];
        for (const pair of rawRanges) {
          if (Array.isArray(pair) && pair.length >= 2) {
            ranges.push([Number(pair[0]), Number(pair[1])]);
          }
        }
        if (ranges.length > 0) out[perk] = ranges;
      }
      return out;
    };
    perkRankTables[key] = {
      name: asStr(entry['name']) ?? key,
      standard: readRanges(entry['perks']),
      ancient: readRanges(entry['ancientperks']),
    };
  }

  process.stdout.write(
    `  ${Object.keys(perks).length} perks, ${Object.keys(perkMaterials).length} perk materials, ` +
      `${Object.keys(perkRankTables).length} rank cross-check tables\n`,
  );

  // ---- Emit ---------------------------------------------------------------
  const categories: Record<string, DatasetCategory> = {};
  for (const [k, v] of categoryWeights) categories[k] = v;

  const dataset: Dataset = {
    meta: {
      builtAt: new Date().toISOString(),
      itemCount: items.length,
      tradeableItemCount: items.filter((i) => i.geId !== undefined).length,
      recipeCount: uniqueRecipes.length,
      perkCount: Object.keys(perks).length,
      sources: WIKI_MODULES.map((m) => m.page).concat([
        'Template:Disassembly (item pages)',
        'Template:Infobox Recipe (item pages)',
        'https://prices.runescape.wiki/api/v2/rs/mapping',
      ]),
    },
    materials,
    categories,
    items,
    recipes: uniqueRecipes,
    perks,
    perkMaterials,
    perkRankTables,
  };

  await mkdir(OUT_DIR, { recursive: true });
  const outPath = join(OUT_DIR, 'dataset.json');
  await writeFile(outPath, JSON.stringify(dataset), 'utf8');
  const bytes = JSON.stringify(dataset).length;
  process.stdout.write(
    `\nWrote ${outPath} (${(bytes / 1024 / 1024).toFixed(2)} MB)\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`\nbuild failed: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exitCode = 1;
});
