/**
 * Stage 1 of the dataset build: pull every upstream input into a local cache.
 *
 * Split from the transform stage (build.ts) on purpose — fetching hits the wiki
 * a few hundred times, so you want to do it once and then iterate on the
 * transform offline.
 *
 * Run: npm run data:fetch
 *      npm run data:fetch -- --force    (ignore the cache)
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PERK_GADGETS, PRICE_ENDPOINTS, USER_AGENT, WIKI, WIKI_MODULES } from './sources.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = join(HERE, '.cache');

const FORCE = process.argv.includes('--force');

/** Be a good citizen: the wiki asks for a descriptive UA, so also pace requests. */
const REQUEST_DELAY_MS = 120;
let lastRequestAt = 0;

async function paced<T>(fn: () => Promise<T>): Promise<T> {
  const wait = Math.max(0, lastRequestAt + REQUEST_DELAY_MS - Date.now());
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();
  return fn();
}

async function get(url: string, attempt = 1): Promise<Response> {
  const MAX_ATTEMPTS = 4;
  try {
    const res = await paced(() => fetch(url, { headers: { 'User-Agent': USER_AGENT } }));
    if (res.status === 429 || res.status >= 500) {
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res;
  } catch (err) {
    if (attempt >= MAX_ATTEMPTS) throw err;
    const backoff = 500 * 2 ** (attempt - 1);
    process.stderr.write(`  retry ${attempt}/${MAX_ATTEMPTS - 1} after ${backoff}ms (${String(err)})\n`);
    await new Promise((r) => setTimeout(r, backoff));
    return get(url, attempt + 1);
  }
}

async function getText(url: string): Promise<string> {
  return (await get(url)).text();
}

async function getJson<T>(url: string): Promise<T> {
  return (await get(url)).json() as Promise<T>;
}

async function cached(file: string, produce: () => Promise<string>): Promise<string> {
  const path = join(CACHE_DIR, file);
  if (!FORCE && existsSync(path)) {
    process.stdout.write(`  cached  ${file}\n`);
    return readFile(path, 'utf8');
  }
  const content = await produce();
  await writeFile(path, content, 'utf8');
  process.stdout.write(`  fetched ${file} (${content.length.toLocaleString()} bytes)\n`);
  return content;
}

/** Fetch a wiki page's raw wikitext / Lua source. */
function rawPageUrl(title: string): string {
  return `${WIKI}/w/${encodeURIComponent(title.replace(/ /g, '_'))}?action=raw`;
}

interface ContinueEnvelope {
  continue?: Record<string, string>;
}

/**
 * Walk a MediaWiki list/prop query to exhaustion, following `continue`.
 * MediaWiki paginates everything; missing this is how you silently ship a
 * dataset containing only the first 500 items.
 */
async function queryAll<T>(
  params: Record<string, string>,
  extract: (page: unknown) => T[],
): Promise<T[]> {
  const out: T[] = [];
  let cont: Record<string, string> = {};
  let page = 0;
  for (;;) {
    const qs = new URLSearchParams({ action: 'query', format: 'json', ...params, ...cont });
    const body = await getJson<ContinueEnvelope>(`${WIKI}/api.php?${qs}`);
    out.push(...extract(body));
    page++;
    process.stdout.write(`\r    page ${page}, ${out.length} items…`);
    if (!body.continue) break;
    cont = body.continue;
  }
  process.stdout.write('\n');
  return out;
}

interface TranscludedInResponse {
  query?: {
    pages?: Record<string, { transcludedin?: Array<{ title: string; pageid: number }> }>;
  };
}

/** Every mainspace article that transcludes {{Disassembly}}. */
async function fetchDisassemblyPageTitles(): Promise<string[]> {
  const titles = await queryAll<string>(
    {
      prop: 'transcludedin',
      titles: 'Template:Disassembly',
      tilimit: '500',
      tinamespace: '0',
    },
    (body) => {
      const pages = (body as TranscludedInResponse).query?.pages ?? {};
      const found: string[] = [];
      for (const p of Object.values(pages)) {
        for (const t of p.transcludedin ?? []) found.push(t.title);
      }
      return found;
    },
  );
  return [...new Set(titles)].sort();
}

interface RevisionsResponse {
  query?: {
    pages?: Record<
      string,
      { title?: string; missing?: string; revisions?: Array<{ slots?: { main?: { '*'?: string; content?: string } }; '*'?: string }> }
    >;
  };
}

/**
 * Fetch wikitext for many pages. MediaWiki caps `titles` at 50 per request for
 * anonymous clients, so batch accordingly.
 */
async function fetchWikitextBatched(titles: string[]): Promise<Record<string, string>> {
  const BATCH = 50;
  const out: Record<string, string> = {};
  for (let i = 0; i < titles.length; i += BATCH) {
    const batch = titles.slice(i, i + BATCH);
    const qs = new URLSearchParams({
      action: 'query',
      format: 'json',
      formatversion: '1',
      prop: 'revisions',
      rvprop: 'content',
      rvslots: 'main',
      titles: batch.join('|'),
    });
    const body = await getJson<RevisionsResponse>(`${WIKI}/api.php?${qs}`);
    for (const p of Object.values(body.query?.pages ?? {})) {
      if (!p.title || p.missing !== undefined) continue;
      const rev = p.revisions?.[0];
      const text = rev?.slots?.main?.['*'] ?? rev?.slots?.main?.content ?? rev?.['*'];
      if (typeof text === 'string') out[p.title] = text;
    }
    process.stdout.write(
      `\r    ${Math.min(i + BATCH, titles.length)}/${titles.length} pages…`,
    );
  }
  process.stdout.write('\n');
  return out;
}

interface SearchResponse {
  query?: { search?: Array<{ title: string }> };
}

/**
 * Every mainspace page whose recipe lists Invention as a required skill.
 *
 * Recipes live in {{Infobox Recipe}} on the *product's* page, so this is how we
 * learn that an Ancient weapon gizmo shell costs 20 Blade parts + 20 Historic
 * components + 2 Classic components + 2 Strong components. Filtering by skill
 * keeps this to ~1k pages instead of the ~10.5k pages that have any recipe.
 */
async function fetchInventionRecipePageTitles(): Promise<string[]> {
  const titles: string[] = [];
  let offset = 0;
  for (;;) {
    const qs = new URLSearchParams({
      action: 'query',
      format: 'json',
      list: 'search',
      srsearch: 'insource:/skill[0-9] = Invention/',
      srnamespace: '0',
      srlimit: '500',
      sroffset: String(offset),
    });
    const body = await getJson<SearchResponse & ContinueEnvelope>(`${WIKI}/api.php?${qs}`);
    const batch = body.query?.search ?? [];
    titles.push(...batch.map((s) => s.title));
    process.stdout.write(`\r    ${titles.length} pages…`);
    const next = body.continue?.['sroffset'];
    if (next === undefined || batch.length === 0) break;
    offset = Number(next);
  }
  process.stdout.write('\n');
  return [...new Set(titles)].sort();
}

async function main(): Promise<void> {
  await mkdir(CACHE_DIR, { recursive: true });

  process.stdout.write('Wiki Lua data modules:\n');
  for (const mod of WIKI_MODULES) {
    await cached(mod.file, () => getText(rawPageUrl(mod.page)));
  }

  process.stdout.write('\nPerk calculator gadget (authoritative perk data):\n');
  for (const gadget of PERK_GADGETS) {
    await cached(gadget.file, () => getText(rawPageUrl(gadget.page)));
  }

  process.stdout.write('\nGrand Exchange real-time API:\n');
  await cached('ge-mapping.json', async () =>
    JSON.stringify(await getJson(PRICE_ENDPOINTS.mapping)),
  );
  // Prices and volumes are fetched live by the plugin; a snapshot is kept only
  // so the dataset build can sanity-check ID joins and report coverage.
  await cached('ge-latest.json', async () => JSON.stringify(await getJson(PRICE_ENDPOINTS.latest)));
  await cached('ge-volumes.json', async () =>
    JSON.stringify(await getJson(PRICE_ENDPOINTS.volumes)),
  );

  process.stdout.write('\nItem pages transcluding {{Disassembly}} (level + category live here):\n');
  const titlesJson = await cached('disassembly-pages.json', async () =>
    JSON.stringify(await fetchDisassemblyPageTitles()),
  );
  const titles = JSON.parse(titlesJson) as string[];
  process.stdout.write(`  ${titles.length} item pages\n`);

  const itemWikitextJson = await cached('item-wikitext.json', async () =>
    JSON.stringify(await fetchWikitextBatched(titles)),
  );

  process.stdout.write('\nInvention recipes ({{Infobox Recipe}} with an Invention skill):\n');
  const recipeTitlesJson = await cached('recipe-pages.json', async () =>
    JSON.stringify(await fetchInventionRecipePageTitles()),
  );
  const recipeTitles = JSON.parse(recipeTitlesJson) as string[];
  process.stdout.write(`  ${recipeTitles.length} recipe pages\n`);

  // Most Invention products also have disassembly data, so their wikitext is
  // already cached. Only fetch the remainder.
  const alreadyHave = new Set(Object.keys(JSON.parse(itemWikitextJson) as Record<string, string>));
  const missing = recipeTitles.filter((t) => !alreadyHave.has(t));
  process.stdout.write(`  ${missing.length} not already cached\n`);
  await cached('recipe-wikitext.json', async () => JSON.stringify(await fetchWikitextBatched(missing)));

  process.stdout.write('\nDone. Now run: npm run data:build\n');
}

main().catch((err) => {
  process.stderr.write(`\nfetch failed: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exitCode = 1;
});
