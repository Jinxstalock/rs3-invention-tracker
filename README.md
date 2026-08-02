# RS3 Invention Tracker

An **Alt1 Toolkit plugin** that answers the question you'd otherwise open six wiki
tabs for:

> *I want to make 20 ancient weapon gizmo shells. Which items should I buy and
> disassemble, and what will it cost me at current Grand Exchange prices?*

Pick what you want to craft, enter a quantity, and it works out every component
the recipe needs, finds every item in the game that can be disassembled for each
one, ranks them by **gp per component** at live prices, and tells you how many
to buy.

---

## What it does

**Craft** — choose an Invention product and a quantity. For each component the
recipe needs you get a recommended purchase, an estimated total, and the full
ranked table of alternatives.

**Component** — go straight to one component (Historic, Precise, Ancient…) and
see every tradeable source ranked cheapest first.

**Perks** — choose one or two perks and a minimum rank. The solver searches
material combinations, computes the **exact** probability of hitting them, and
prices each combination using the cheapest disassembly source it found.

Every table shows the same columns your friend asked for: item name, current GE
price, chance of the component, expected components per disassembly, and average
gp per component.

### It also tells you when the cheapest answer is a trap

- **Buy limits.** An item can be cheapest per component and still take four days
  of buy-limit windows to acquire. That's shown next to the recommendation.
- **Thin markets.** Items trading under 100/day are hidden by default.
- **Stale prices.** Most RS3 items trade rarely — the median price in the API is
  hours old and the slowest tenth is days old. Any price older than six hours is
  labelled with its age on the row, because an illiquid item can look cheapest
  purely because nobody has traded it recently.
- **Lumpy purchases.** A crate yielding 100 components can win on gp-per-component
  and still be the more expensive choice when you only need 40. The recommendation
  is chosen by real total spend, not by unit price.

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
and does not talk to Jagex servers. It is a calculator that happens to live in
an Alt1 window.

Its only network request is a `GET` to the RuneScape Wiki's public price API.

---

## Development

Requires **Node 20+**.

```bash
npm install
npm run dev
```

Then open <http://localhost:5173>. The app runs fine as an ordinary web page —
Alt1 is only needed for the in-game window.

```bash
npm test         # 64 unit tests
npm run typecheck
npm run build    # -> dist/
```

Print the same numbers the Craft tab shows, in your terminal, against live
prices:

```bash
npx tsx tools/demo.ts "Ancient weapon gizmo shell" 20
```

### Refreshing the dataset

The dataset is **baked at build time** and committed, so the app builds and runs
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
  engine/disassembly.ts Junk, material yields, cost-per-component, shopping lists
  engine/perks.ts       Exact gizmo perk probability solver
  api/prices.ts         Live GE prices, cached in localStorage
  main.ts               UI
tools/
  dataset/fetch.ts      Stage 1: pull upstream data into a local cache
  dataset/build.ts      Stage 2: transform into the shipped dataset
  dataset/lua.ts        Parser for the wiki's Lua data modules
  dataset/wikitext.ts   Parser for {{Disassembly}} and {{Infobox Recipe}}
  demo.ts               Terminal smoke check against live prices
tests/                  64 unit tests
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

Cost per component is then `price x itemQty / expected`, and the recommended
purchase is whichever source costs least in total for the quantity you need.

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

Everything Invention-related comes from the [RuneScape Wiki](https://runescape.wiki),
which is available under [CC BY-NC-SA 3.0](https://runescape.wiki/w/RuneScape:Copyrights):

| Source | Used for |
| --- | --- |
| `Module:Disassemble/data` | Item categories, material lists, quantities |
| `Module:Disassembly material calculator/data` | Category material weights |
| `Module:Disassemble/matinfo` | Material rarity |
| `MediaWiki:Gadget-perkcalc-data.js` | Perk thresholds, costs, material contributions |
| `{{Disassembly}}` on ~11k item pages | Item level and special materials |
| `{{Infobox Recipe}}` on ~1k pages | Invention recipes |
| [`prices.runescape.wiki/api/v2/rs`](https://prices.runescape.wiki/rs) | Live prices, buy limits, volumes |

The dataset build **fails loudly** if the wiki changes a constant the perk engine
depends on, rather than silently producing wrong odds.

### Known limitations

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
- **Expected values, not guarantees.** Disassembly is random. Buying the
  recommended quantity lands you on target *on average* — budget for variance.
- Prices are what the API last observed, not what you will necessarily get filled at.

---

## Licence

MIT for the code. Game data belongs to Jagex; wiki-derived data is CC BY-NC-SA 3.0.
This is an unofficial fan tool, not affiliated with or endorsed by Jagex.
