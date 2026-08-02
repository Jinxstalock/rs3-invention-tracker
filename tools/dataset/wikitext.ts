/**
 * Minimal, brace-aware extraction of MediaWiki template invocations.
 *
 * Two templates carry the data this plugin is built on, and both live in item
 * page wikitext rather than in any Lua module:
 *
 *   {{Disassembly     |level = 60 |category = gizmo shell}}
 *   {{Infobox Recipe  |mat1 = Blade parts |mat1qty = 20 |output1 = ... }}
 *
 * Splitting on `|` naively breaks on nested templates and wiki links (e.g.
 * `|mat1 = {{plink|Blade parts}}`), so we track nesting depth instead.
 */

export type TemplateParams = Record<string, string>;

export interface TemplateInvocation {
  name: string;
  params: TemplateParams;
  /** Positional (unnamed) arguments, in order. */
  positional: string[];
}

/** Strip HTML comments, which may appear anywhere and can contain braces/pipes. */
function stripComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * Split a template body on top-level `|` only — ignoring pipes nested inside
 * `{{...}}`, `[[...]]`, `{|...|}` tables, or `<...>` tags.
 */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depthBrace = 0;
  let depthBracket = 0;
  let current = '';

  for (let i = 0; i < body.length; i++) {
    const two = body.slice(i, i + 2);
    if (two === '{{' || two === '{|') {
      depthBrace++;
      current += two;
      i++;
      continue;
    }
    if (two === '}}' || two === '|}') {
      depthBrace = Math.max(0, depthBrace - 1);
      current += two;
      i++;
      continue;
    }
    if (two === '[[') {
      depthBracket++;
      current += two;
      i++;
      continue;
    }
    if (two === ']]') {
      depthBracket = Math.max(0, depthBracket - 1);
      current += two;
      i++;
      continue;
    }
    const ch = body[i]!;
    if (ch === '|' && depthBrace === 0 && depthBracket === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * Find every invocation of `templateName` in `wikitext`.
 * Matching is case-insensitive on the first letter and tolerant of underscores,
 * matching MediaWiki's own title normalisation.
 */
export function findTemplates(wikitext: string, templateName: string): TemplateInvocation[] {
  const text = stripComments(wikitext);
  const wanted = normaliseTitle(templateName);
  const found: TemplateInvocation[] = [];

  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] !== '{' || text[i + 1] !== '{') continue;

    // Walk to the matching close brace, tracking nesting.
    let depth = 0;
    let end = -1;
    for (let j = i; j < text.length - 1; j++) {
      const two = text.slice(j, j + 2);
      if (two === '{{') {
        depth++;
        j++;
      } else if (two === '}}') {
        depth--;
        j++;
        if (depth === 0) {
          end = j + 1;
          break;
        }
      }
    }
    if (end === -1) continue;

    const inner = text.slice(i + 2, end - 2);
    const parts = splitTopLevel(inner);
    const rawName = (parts[0] ?? '').trim();
    if (normaliseTitle(rawName) !== wanted) continue;

    const params: TemplateParams = {};
    const positional: string[] = [];
    for (const part of parts.slice(1)) {
      const eq = indexOfTopLevelEquals(part);
      if (eq === -1) {
        positional.push(part.trim());
      } else {
        const key = part.slice(0, eq).trim().toLowerCase();
        const value = part.slice(eq + 1).trim();
        if (key) params[key] = value;
      }
    }

    found.push({ name: rawName, params, positional });
    i = end - 1;
  }

  return found;
}

/** Position of the first `=` that is not inside a nested template or link. */
function indexOfTopLevelEquals(part: string): number {
  let depthBrace = 0;
  let depthBracket = 0;
  for (let i = 0; i < part.length; i++) {
    const two = part.slice(i, i + 2);
    if (two === '{{' || two === '{|') {
      depthBrace++;
      i++;
      continue;
    }
    if (two === '}}' || two === '|}') {
      depthBrace = Math.max(0, depthBrace - 1);
      i++;
      continue;
    }
    if (two === '[[') {
      depthBracket++;
      i++;
      continue;
    }
    if (two === ']]') {
      depthBracket = Math.max(0, depthBracket - 1);
      i++;
      continue;
    }
    if (part[i] === '=' && depthBrace === 0 && depthBracket === 0) return i;
  }
  return -1;
}

function normaliseTitle(title: string): string {
  const t = title.replace(/_/g, ' ').trim().replace(/^Template:/i, '');
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}

/**
 * Reduce a wiki value to plain text: unwrap links, drop simple formatting.
 * Used for material and output names, which are occasionally wrapped in links.
 */
export function plainValue(value: string): string {
  return value
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/'''?/g, '')
    .replace(/<[^>]+>/g, '')
    .trim();
}

/** Parse a wiki numeric value, tolerating commas and stray text. */
export function numericValue(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const match = plainValue(value).replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  return match ? Number(match[0]) : undefined;
}

/** `Yes`/`No` style wiki booleans. */
export function booleanValue(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const v = plainValue(value).toLowerCase();
  if (['yes', 'true', '1'].includes(v)) return true;
  if (['no', 'false', '0'].includes(v)) return false;
  return undefined;
}

export interface RecipeMaterial {
  name: string;
  quantity: number;
}

export interface RecipeSkill {
  skill: string;
  level?: number;
  experience?: number;
}

export interface ParsedRecipe {
  /** Page the recipe was found on. */
  page: string;
  outputs: RecipeMaterial[];
  materials: RecipeMaterial[];
  skills: RecipeSkill[];
  facility?: string;
  /** Blueprint / discovery required to unlock the recipe, if any. */
  discovery?: string;
  members?: boolean;
}

/**
 * Interpret an {{Infobox Recipe}} invocation.
 * Handles both `matNqty` and the older `matqtyN` spelling.
 */
export function parseRecipe(page: string, tpl: TemplateInvocation): ParsedRecipe {
  const p = tpl.params;

  const indexed = <T>(
    read: (index: number) => T | undefined,
  ): T[] => {
    const out: T[] = [];
    for (let n = 1; n <= 30; n++) {
      const value = read(n);
      if (value === undefined) continue;
      out.push(value);
    }
    return out;
  };

  const qtyFor = (prefix: string, n: number): number => {
    const raw = p[`${prefix}${n}qty`] ?? p[`${prefix}qty${n}`];
    const num = numericValue(raw);
    return num === undefined || Number.isNaN(num) ? 1 : num;
  };

  const materials = indexed<RecipeMaterial>((n) => {
    const name = p[`mat${n}`];
    if (!name) return undefined;
    const clean = plainValue(name);
    return clean ? { name: clean, quantity: qtyFor('mat', n) } : undefined;
  });

  const outputs = indexed<RecipeMaterial>((n) => {
    const name = p[`output${n}`];
    if (!name) return undefined;
    const clean = plainValue(name);
    return clean ? { name: clean, quantity: qtyFor('output', n) } : undefined;
  });

  const skills = indexed<RecipeSkill>((n) => {
    const name = p[`skill${n}`];
    if (!name) return undefined;
    const clean = plainValue(name);
    if (!clean) return undefined;
    return {
      skill: clean,
      level: numericValue(p[`skill${n}lvl`]),
      experience: numericValue(p[`skill${n}exp`]),
    };
  });

  const recipe: ParsedRecipe = { page, outputs, materials, skills };
  const facility = p['facility'] ? plainValue(p['facility']) : undefined;
  if (facility) recipe.facility = facility;
  const discovery = p['discovery'] ? plainValue(p['discovery']) : undefined;
  if (discovery) recipe.discovery = discovery;
  const members = booleanValue(p['members']);
  if (members !== undefined) recipe.members = members;
  return recipe;
}

export interface ParsedSpecialMaterial {
  /** Normalised material key, e.g. "historic". */
  key: string;
  /** Materials granted when the roll succeeds. */
  quantity: number;
  /**
   * Probability of the roll succeeding, 0..1.
   * `undefined` means the wiki records the material but not its chance.
   */
  chance?: number;
}

/**
 * Parse the `special` parameter of {{Disassembly}}.
 *
 * Syntax (comma separated):  `name[quantity]{numerator/denominator}`
 *   historic[20]{80/100}  -> 20 Historic components, 80% of the time
 *   Ascended components   -> 1, chance unrecorded
 *   Fortunate[1]          -> 1, chance unrecorded
 *
 * A bare number in braces is a 1-in-N shorthand when it divides 100 exactly,
 * otherwise a percentage. Mirrors getSpecMat() in
 * Module:Disassembly material calculator, including its tolerance of the
 * unclosed braces that appear on a number of pages.
 */
export function parseSpecialMaterials(raw: string | undefined): ParsedSpecialMaterial[] {
  if (!raw) return [];
  const out: ParsedSpecialMaterial[] = [];

  for (const rawPart of plainValue(raw).split(/\s*,\s*/)) {
    const part = rawPart
      .toLowerCase()
      .replace(/ ?components?/g, '')
      .replace(/ ?parts?/g, '')
      .trim();
    if (!part) continue;

    const match = part.match(/^([\w -]+?)\s*(?:\[(\d*)\])?\s*(?:\{([\d.]*(?:\/[\d.]*)?)\}?)?$/);
    if (!match) continue;

    const key = (match[1] ?? '').trim();
    if (!key) continue;

    const quantity = match[2] ? Number(match[2]) : 1;
    const chanceText = match[3];

    let chance: number | undefined;
    if (chanceText) {
      if (chanceText.includes('/')) {
        const [numText, denText] = chanceText.split('/');
        const num = Number(numText);
        const den = Number(denText);
        if (Number.isFinite(num) && Number.isFinite(den) && den > 0) chance = num / den;
      } else {
        const c = Number(chanceText);
        if (Number.isFinite(c) && c > 0) {
          // `{4}` means 1-in-25 when 100/4 is whole; otherwise it is a percent.
          chance = Number.isInteger(100 / c) ? 1 / (100 / c) : c / 100;
        }
      }
    }

    const entry: ParsedSpecialMaterial = { key, quantity: Number.isFinite(quantity) ? quantity : 1 };
    if (chance !== undefined) entry.chance = chance;
    out.push(entry);
  }

  return out;
}

export interface ParsedDisassembly {
  page: string;
  /** Invention "item level", which drives junk chance. */
  level?: number;
  /** Disassembly category, joining to the material weight tables. */
  category?: string;
  /**
   * Special materials, which are rolled independently of the category table
   * and — importantly — are NOT reduced by junk chance.
   */
  specials: ParsedSpecialMaterial[];
  /** Some pages declare per-item overrides. */
  params: TemplateParams;
}

/** Interpret a {{Disassembly}} invocation. */
export function parseDisassembly(page: string, tpl: TemplateInvocation): ParsedDisassembly {
  const specials = parseSpecialMaterials(tpl.params['special']);

  // When the item always yields a special material and only one is possible,
  // that material is guaranteed regardless of the chance written down.
  const always = booleanValue(tpl.params['alwaysgivesaspecialmaterial']) === true;
  const allSpecials = booleanValue(tpl.params['allspecmats']) === true;
  if (always && (specials.length === 1 || allSpecials)) {
    for (const s of specials) s.chance = 1;
  }

  const out: ParsedDisassembly = { page, specials, params: tpl.params };
  const level = numericValue(tpl.params['level']);
  if (level !== undefined) out.level = level;
  const category = tpl.params['category'] ? plainValue(tpl.params['category']) : undefined;
  if (category) out.category = category;
  return out;
}
