/**
 * The upstream data this plugin is built from.
 *
 * Everything Invention-related comes from the RuneScape Wiki's Lua data
 * modules, which are the maintained, machine-readable source behind the wiki's
 * own disassembly and perk calculators. Item identity and live prices come from
 * the wiki's real-time Grand Exchange API.
 *
 * All of it is fetched at BUILD time and baked into the shipped dataset, so the
 * plugin makes exactly one kind of network request at runtime: live prices.
 */

/** Sent on every request, as the wiki asks. */
export const USER_AGENT =
  'RS3-Invention-Tracker/0.1 (Alt1 plugin; dataset build script; contact: ryback222@gmail.com)';

export const PRICES_API = 'https://prices.runescape.wiki/api/v2/rs';
export const WIKI = 'https://runescape.wiki';

export interface WikiModule {
  /** Full wiki page title. */
  page: string;
  /** Filename used in the local cache. */
  file: string;
  /**
   * When the module assigns its table to a local rather than returning it
   * directly, name that local so the parser picks the right table.
   */
  localName?: string;
  /** What we use it for — kept next to the source so it stays honest. */
  purpose: string;
}

export const WIKI_MODULES: WikiModule[] = [
  {
    page: 'Module:Disassemble/data',
    file: 'disassemble-data.lua',
    localName: 'data',
    purpose:
      'Per-item and per-group disassembly definitions: material category, ' +
      'often/sometimes/rarely material lists, component quantity, aliases.',
  },
  {
    page: 'Module:Disassembly material calculator/data',
    file: 'material-weights.lua',
    localName: 'data',
    purpose:
      'Category -> material weight distribution (the relative chance of each ' +
      'material rolling for items in that category).',
  },
  {
    page: 'Module:Disassemble/matinfo',
    file: 'matinfo.lua',
    purpose: 'Material -> rarity class (common / uncommon / rare).',
  },
  {
    page: 'Module:Disassembly category calculator/data',
    file: 'category-overrides.lua',
    purpose:
      'Page-name -> Grand Exchange name / image name mappings, and charge ' +
      'variants ("versions") such as Amulet of glory (4). Needed to join wiki ' +
      'item names onto Grand Exchange item IDs.',
  },
  {
    page: 'Module:Perk calculator/mats',
    file: 'perk-mats.lua',
    purpose:
      'Legacy perk contribution values, kept only as a secondary reference. ' +
      'The authoritative source is MediaWiki:Gadget-perkcalc-data.js, which ' +
      'resolves contributions per gizmo type and flags ancient materials.',
  },
  {
    page: 'Module:Perk calculator/perk',
    file: 'perk-defs.lua',
    purpose:
      'Legacy perk definitions, superseded by Gadget-perkcalc-data.js (which ' +
      'additionally records ancient-only ranks such as Precise 6).',
  },
  {
    page: 'Module:Perks/data',
    file: 'perk-meta.lua',
    purpose: 'Perk display names and per-rank weights (used for labelling).',
  },
  {
    page: 'Module:Perks/materials',
    file: 'perk-material-ranks.lua',
    purpose:
      'Per-material achievable perk rank ranges for 1..5 (standard) and 1..9 ' +
      '(ancient) material counts. Used to show attainable ranks in the UI and ' +
      'as an independent cross-check on our own solver.',
  },
  {
    page: 'Module:Disassembly junk calculator',
    file: 'junk-calculator.lua',
    purpose:
      'Reference implementation of the junk-chance curve and the wiki ' +
      "calculator's own cost maths. Parsed as text, not data.",
  },
];

/**
 * The wiki's own perk calculator gadget.
 *
 * This is the authoritative input for perk generation — it is exactly what
 * Calculator:Perks runs on. It beats the Lua modules for our purposes because
 * it already resolves contributions per gizmo type, flags which materials are
 * "ancient", and records ancient-only perk ranks (e.g. Precise rank 6).
 *
 * `core.js` is fetched too, not to execute but so the dataset build can assert
 * that the constants we ported (budget dice counts, the 0.8 penalty applied to
 * non-ancient materials in ancient gizmos) still match upstream.
 */
export const PERK_GADGETS = [
  { page: 'MediaWiki:Gadget-perkcalc-data.js', file: 'perkcalc-data.js' },
  { page: 'MediaWiki:Gadget-perkcalc-core.js', file: 'perkcalc-core.js' },
] as const;

/** Endpoints of the real-time Grand Exchange API (v2 — note: NOT the v1 path OSRS uses). */
export const PRICE_ENDPOINTS = {
  /** [{id, name, examine, members, limit, value, lowalch, highalch, icon}] */
  mapping: `${PRICES_API}/mapping`,
  /** {data: {[id]: {high, highTime, low, lowTime}}} */
  latest: `${PRICES_API}/latest`,
  /** {timestamp, data: {[id]: dailyVolume}} */
  volumes: `${PRICES_API}/volumes`,
} as const;
