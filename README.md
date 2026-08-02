# RS3 Invention Tracker

An **Alt1 Toolkit plugin** that answers the question you'd otherwise open six wiki
tabs for:

> *I want to make 20 ancient weapon gizmo shells. What parts do I need, how many,
> and what should I disassemble to get them?*

Pick what you're making, enter a quantity, and it tells you every component the
recipe needs and the best thing to disassemble for each.

No prices, no accounts, no network. It works offline.

---

## What it does

**What do I need?** — choose an Invention product and a quantity. You get a plain
list of every part it needs, then for each one the best item to disassemble and
how many of them.

**One component** — go straight to a single component (Historic, Precise,
Ancient…) and see everything that can be disassembled for it.

**Perks** — choose one or two perks and a minimum rank. You get the material
combinations most likely to produce them, with **exact** odds.

### What "best" means

The best item is the one with the **best odds** of giving you that component.

The obvious alternative — most components per item — sounds better and is
actively misleading without prices, because the highest-yielding source is
almost always wildly expensive top-tier gear. Ranking by odds and breaking ties
toward the lower-tier, non-upgraded item keeps the advice practical.

You always see the full table, so if you'd rather trade more gp for fewer trips
to the bank, the alternatives are right there.

It also warns you when the Grand Exchange **buy limit** is the real obstacle —
"disassemble 30,000 of these" is useless advice if you can only buy 1,000 every
four hours. Buy limits ship in the dataset, so this needs no network access.

---

## Install

### For your friend (one click)

With Alt1 installed, click this link:

```
alt1://addapp/https://jinxstalock.github.io/rs3-invention-tracker/appconfig.json
```

Or open <https://jinxstalock.github.io/rs3-invention-tracker/> in Alt1's own
browser and click **Add app**.

> Alt1 identifies an installed app by that `appconfig.json` URL, so **do not
> rename the repository** — it breaks the install for everyone who already
> added it.

It also runs as a plain website in any browser, if you just want the calculator
without Alt1.

### Permissions: none

The plugin declares `"permissions": ""`. It does not read the screen, does not
use the overlay, and does not read game state. It cannot send input to the game
and does not talk to Jagex servers. It makes **no network requests at all** —
the whole dataset is baked into the page at build time.

---

## Development

Requires **Node 20+**.

```bash
npm install
npm run dev
```

Then open <http://localhost:5173>.

```bash
npm test         # 63 unit tests
npm run typecheck
npm run build    # -> dist/
```

Print the same answer in your terminal:

```bash
npx tsx tools/demo.ts "Ancient weapon gizmo shell" 20
```

### Refreshing the dataset

The dataset is baked at build time and committed, so the app builds and runs
without network access and can't be broken by the wiki being down. Refresh it
when the game updates:

```bash
npm run data
```

That runs two stages. `data:fetch` pulls ~11k item pages and the wiki's Lua
modules into `tools/dataset/.cache/` (a few minutes, cached afterwards);
`data:build` transforms them into `src/data/dataset.json`. Use
`npm run data:fetch -- --force` to bypass the cache.

### Project layout

```
src/
  data/schema.ts        Dataset types, shared by the build and the app
  data/dataset.json     Baked dataset (committed)
  engine/disassembly.ts Junk, material yields, "what do I disassemble"
  engine/perks.ts       Exact gizmo perk probability solver
  main.ts               UI
tools/
  dataset/fetch.ts      Stage 1: pull upstream data into a local cache
  dataset/build.ts      Stage 2: transform into the shipped dataset
  dataset/lua.ts        Parser for the wiki's Lua data modules
  dataset/wikitext.ts   Parser for {{Disassembly}} and {{Infobox Recipe}}
  demo.ts               Terminal version of the same answer
tests/                  63 unit tests
```

---

## How the numbers are worked out

Every formula mirrors the RuneScape Wiki's own calculators, so the numbers match
what players see on the wiki.

### Disassembly

Two rules matter, and getting either wrong silently corrupts everything:

```
CATEGORY materials are reduced by junk:
    expected = (1 - junk/100) x chance x compQty

SPECIAL materials are rolled separately and are NOT reduced by junk:
    expected = quantity x chance
```

Special materials are how the recipe-critical components are actually obtained —
Historic, Classic, Timeworn and Vintage come from specific items (largely
Archaeology artefacts), not from any category table.

Junk chance comes from the item's Invention item level:

```
level >= 90        ->  0%
level 75..89       ->  lookup table, 4.2% down to 0.3%
level < 75         ->  100 - 1.1 x level
```

### Perks

A faithful port of `MediaWiki:Gadget-perkcalc-core.js`, the script behind the
wiki's `Calculator:Perks`. Probabilities are computed **exactly** — the uniform
contribution rolls are convolved and rank combinations enumerated — rather than
sampled, with a Monte-Carlo fallback for the rare material sets whose
combination space is too large to enumerate.

Ancient gizmos differ in three ways the tool accounts for:

- they hold **9** materials instead of 5;
- the perk budget rolls **6** dice instead of 5;
- **non-ancient materials contribute only 80%** (floored) inside them.

Jagex's own array sort is ported quirk-for-quirk, because its alternating
comparison decides which perk wins when two have equal rank cost.

---

## Data sources and accuracy

Everything comes from the [RuneScape Wiki](https://runescape.wiki), available
under [CC BY-NC-SA 3.0](https://runescape.wiki/w/RuneScape:Copyrights):

| Source | Used for |
| --- | --- |
| `Module:Disassemble/data` | Item categories, material lists, quantities |
| `Module:Disassembly material calculator/data` | Category material weights |
| `Module:Disassemble/matinfo` | Material rarity |
| `MediaWiki:Gadget-perkcalc-data.js` | Perk thresholds, costs, material contributions |
| `{{Disassembly}}` on ~11k item pages | Item level and special materials |
| `{{Infobox Recipe}}` on ~1k pages | Invention recipes |
| `prices.runescape.wiki/api/v2/rs/mapping` | Item ids and buy limits (build time only) |

The dataset build **fails loudly** if the wiki changes a constant the perk engine
depends on, rather than silently producing wrong odds.

### Known limitations

- **No prices.** The tool cannot tell you the cheapest route, only the most
  likely one. Cross-check the Grand Exchange before buying 30,000 of something.
- **Perk rank cross-check drift (~1.2%).** The test suite validates our perk
  contributions against `Module:Perks/materials`, a table the wiki maintains by
  hand separately from the gadget data its live calculator uses. Eight materials
  disagree between the two wiki sources. We follow the gadget, since that is what
  `Calculator:Perks` runs on, and the affected materials are listed explicitly in
  `tests/perks.test.ts` so a *new* divergence still fails the build.
- **Junk Chance Reduction is not modelled.** The Invention research perk reduces
  junk by up to 20% at high ranks. The wiki's own calculator does not model it
  either, so our numbers match the wiki but are slightly pessimistic if you have
  it researched.
- **Expected values, not guarantees.** Disassembly is random. The quantities are
  averages — budget for variance.

---

## Licence

MIT for the code. Game data belongs to Jagex; wiki-derived data is CC BY-NC-SA 3.0.
This is an unofficial fan tool, not affiliated with or endorsed by Jagex.
