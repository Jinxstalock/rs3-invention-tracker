/**
 * RS3 Invention Tracker — Alt1 plugin entry point.
 *
 * Answers three questions, in the order a player actually asks them:
 *   Craft     — "I want 20 ancient weapon gizmo shells. What do I buy?"
 *   Component — "What is the cheapest source of Historic components?"
 *   Perks     — "Which materials give me Precise 4, and what will it cost?"
 *
 * The app is calculator-only: it declares no Alt1 permissions, never reads the
 * screen, and never sends input to the game. Its single network call is to the
 * wiki's Grand Exchange price API.
 */

import './styles.css';

import datasetJson from './data/dataset.json';
import type { Dataset } from './data/schema.ts';
import { describeAge, loadPrices, type PriceSnapshot } from './api/prices.ts';
import {
  DEFAULT_OPTIONS,
  DISASSEMBLIES_PER_HOUR,
  chooseBestPlan,
  planAcquisition,
  planRecipe,
  rankComponentSources,
  type ComponentSource,
  type EngineOptions,
  type PriceBasis,
} from './engine/disassembly.ts';
import {
  SLOT_COUNT,
  findMaterialCombos,
  type GizmoKind,
  type GizmoType,
  type PerkTarget,
} from './engine/perks.ts';

const dataset = datasetJson as unknown as Dataset;

/* ------------------------------------------------------------------ state */

interface Settings extends EngineOptions {
  inventionLevel: number;
}

const SETTINGS_KEY = 'rs3inv.settings';

function loadSettings(): Settings {
  const defaults: Settings = { ...DEFAULT_OPTIONS, inventionLevel: 120 };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...defaults, ...(JSON.parse(raw) as Partial<Settings>) } : defaults;
  } catch {
    return defaults;
  }
}

function saveSettings(): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable; settings simply do not persist */
  }
}

const settings = loadSettings();
let snapshot: PriceSnapshot = { prices: {}, volumes: {}, fetchedAt: 0, fromCache: false };

/* ------------------------------------------------------------- formatting */

const nf = new Intl.NumberFormat('en-GB');

/** Compact gp: 1.2b / 340m / 12.4k / 850. */
function gp(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const n = Math.round(value);
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(abs >= 1e10 ? 0 : 2)}b`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(abs >= 1e7 ? 0 : 2)}m`;
  if (abs >= 1e4) return `${(n / 1e3).toFixed(abs >= 1e5 ? 0 : 1)}k`;
  return nf.format(n);
}

function pct(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—';
  if (value > 0 && value < 0.001) return '<0.1%';
  return `${(value * 100).toFixed(digits)}%`;
}

function num(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return '—';
  if (value >= 100) return nf.format(Math.round(value));
  return value.toFixed(digits);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}

function rarityBadge(rarity: string): string {
  return `<span class="badge rarity-${escapeHtml(rarity)}">${escapeHtml(rarity)}</span>`;
}

/** Describe how long buy limits will hold you up. */
function describeAttainability(plan: { buyLimitWindows?: number; volumeShare?: number }): string {
  const parts: string[] = [];
  if (plan.buyLimitWindows !== undefined && plan.buyLimitWindows > 1) {
    const hours = plan.buyLimitWindows * 4;
    parts.push(
      hours >= 48
        ? `<span class="bad">${Math.round(hours / 24)} days of buy limit</span>`
        : `<span class="warn">${plan.buyLimitWindows} buy-limit windows (${hours}h)</span>`,
    );
  }
  if (plan.volumeShare !== undefined && plan.volumeShare > 0.25) {
    parts.push(
      `<span class="${plan.volumeShare > 1 ? 'bad' : 'warn'}">${pct(plan.volumeShare, 0)} of daily volume</span>`,
    );
  }
  return parts.join(' · ');
}

/* --------------------------------------------------------------- elements */

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

/* --------------------------------------------------------- price loading */

async function refreshPrices(force = false): Promise<void> {
  const button = $('refresh');
  const status = $('price-status');
  button.classList.add('spinning');
  status.textContent = 'loading prices…';
  status.className = 'price-status';

  snapshot = await loadPrices(force);

  button.classList.remove('spinning');
  const priced = Object.keys(snapshot.prices).length;
  if (snapshot.error && priced === 0) {
    status.textContent = 'prices unavailable';
    status.className = 'price-status error';
    status.title = snapshot.error;
  } else {
    const age = describeAge(snapshot.fetchedAt);
    const stale = Date.now() - snapshot.fetchedAt > 15 * 60_000;
    status.textContent = snapshot.error ? `cached ${age}` : `prices ${age}`;
    status.className = `price-status${stale || snapshot.error ? ' stale' : ''}`;
    status.title = snapshot.error
      ? `Live refresh failed (${snapshot.error}). Showing cached prices from ${new Date(snapshot.fetchedAt).toLocaleString()}.`
      : `${nf.format(priced)} items priced at ${new Date(snapshot.fetchedAt).toLocaleTimeString()}`;
  }

  renderActiveView();
}

/* ------------------------------------------------------------ source table */

/**
 * Flag prices that come from an old trade.
 *
 * Most RS3 items trade rarely: the median price in /latest is a few hours old
 * and the slowest tenth is days old. An illiquid item can look like the
 * cheapest source purely because nobody has traded it recently, so the age has
 * to be visible on the row rather than buried in a global "prices updated"
 * label.
 */
function stalenessMark(ageSeconds: number | undefined): string {
  if (ageSeconds === undefined) return '';
  const hours = ageSeconds / 3600;
  if (hours < 6) return '';
  const label = hours >= 48 ? `${Math.round(hours / 24)}d` : `${Math.round(hours)}h`;
  const severity = hours >= 48 ? 'bad' : 'warn';
  return ` <span class="${severity}" title="Last traded ${label} ago — this price may not be achievable">${label}</span>`;
}

/**
 * The table at the heart of the tool: every item that yields the material,
 * cheapest per component first.
 */
function renderSourceTable(sources: ComponentSource[], required: number | undefined): string {
  if (sources.length === 0) {
    return '<p class="note warning">No priced source found for this component.</p>';
  }

  const rows = sources
    .map((source, index) => {
      const plan = required !== undefined ? planAcquisition(source, required) : undefined;
      const y = source.yield;
      return `
        <tr class="${index === 0 ? 'best' : ''}">
          <td class="name">${escapeHtml(source.item.name)}${
            y.viaSpecial ? ' <span class="badge rarity-ancient" title="Special material: rolled separately and unaffected by junk">special</span>' : ''
          }</td>
          <td class="num">${gp(source.unitPrice)}${stalenessMark(source.priceAgeSeconds)}</td>
          <td class="num">${pct(y.chance)}</td>
          <td class="num">${num(y.expectedPerDisassembly, 3)}</td>
          <td class="num"><strong>${gp(source.costPerComponent)}</strong></td>
          <td class="num optional">${plan ? nf.format(plan.itemsToBuy) : '—'}</td>
          <td class="num optional">${plan ? gp(plan.estimatedCost) : '—'}</td>
        </tr>`;
    })
    .join('');

  return `
    <table>
      <thead>
        <tr>
          <th>Item</th>
          <th title="Current Grand Exchange price">Price</th>
          <th title="Chance of the component per material roll">Chance</th>
          <th title="Expected components per disassembly, after junk">Per dis.</th>
          <th title="Price divided by expected components — the number to compare">GP / comp</th>
          <th class="optional" title="Items to buy to reach the amount you need">Buy</th>
          <th class="optional" title="Estimated total cost">Cost</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

/* ------------------------------------------------------------- craft view */

let selectedRecipe = dataset.recipes.find((r) => r.name === 'Ancient weapon gizmo shell') ?? null;

function renderCraft(): void {
  const out = $('craft-output');

  if (!selectedRecipe) {
    out.innerHTML =
      '<p class="placeholder">Search for something to make — a gizmo shell, an augmentor, a device.<br />The calculator works out every component it needs and the cheapest items to buy and disassemble for each.</p>';
    return;
  }

  const quantity = Math.max(1, Number(($('recipe-qty') as HTMLInputElement).value) || 1);
  const plan = planRecipe(dataset, selectedRecipe, quantity, snapshot.prices, snapshot.volumes, settings);
  const invention = selectedRecipe.skills.find((s) => s.skill.toLowerCase() === 'invention');

  const requirements = plan.requirements
    .map((req) => {
      const best = req.best;
      const material = dataset.materials[req.materialKey];
      const rarity = material?.rarity ?? 'common';

      const recommendation = best
        ? `<div class="card-body">
             <div><strong>Buy ${nf.format(best.itemsToBuy)} &times; ${escapeHtml(best.source.item.name)}</strong>
               &nbsp;<span class="dim">≈ ${gp(best.estimatedCost)}</span></div>
             <div class="note">
               ${num(best.disassembliesNeeded, 0)} disassemblies · about ${num(best.estimatedHours, 1)}h at ${nf.format(DISASSEMBLIES_PER_HOUR)}/h
               ${describeAttainability(best) ? ` · ${describeAttainability(best)}` : ''}
             </div>
           </div>`
        : '<div class="card-body"><p class="note warning">No priced source available for this component.</p></div>';

      const excludedNote =
        req.excluded.illiquid + req.excluded.noPrice + req.excluded.unknownChance > 0
          ? `<p class="note">Excluded: ${req.excluded.noPrice} unpriced, ${req.excluded.illiquid} illiquid, ${req.excluded.unknownChance} with unrecorded chance.</p>`
          : '';

      return `
        <div class="card">
          <div class="card-head">
            <span class="card-title">${nf.format(req.required)} &times; ${escapeHtml(req.materialName)} ${rarityBadge(rarity)}</span>
            <span class="card-sub">${nf.format(req.perUnit)} each</span>
          </div>
          ${recommendation}
          <div class="card-body">
            ${renderSourceTable(req.sources, req.required)}
            ${excludedNote}
          </div>
        </div>`;
    })
    .join('');

  const skills = selectedRecipe.skills
    .map((s) => `${escapeHtml(s.skill)}${s.level !== undefined ? ` ${s.level}` : ''}`)
    .join(', ');

  out.innerHTML = `
    <div class="card summary">
      <div class="card-head">
        <span class="card-title">${nf.format(quantity)} &times; ${escapeHtml(selectedRecipe.name)}</span>
        <span class="card-sub">${escapeHtml(skills)}${
          selectedRecipe.discovery ? ` · needs ${escapeHtml(selectedRecipe.discovery)}` : ''
        }</span>
      </div>
      <div class="card-body">
        <div class="big">${gp(plan.totalEstimatedCost)}</div>
        <div class="note">
          Estimated total for the materials, buying the cheapest source of each.
          ${invention?.experience ? `Crafting grants ${nf.format(invention.experience * quantity)} Invention xp.` : ''}
        </div>
        ${
          plan.unpricedMaterials.length > 0
            ? `<p class="note warning">Not included: ${plan.unpricedMaterials.map(escapeHtml).join(', ')} — no priced source found.</p>`
            : ''
        }
        <p class="note">
          Quantities are expected values. Disassembly is random, so buying this much lands you on target
          <em>on average</em> — budget for variance.
        </p>
      </div>
    </div>
    ${requirements}`;
}

/* --------------------------------------------------------- component view */

let selectedComponent: string | null = null;

function renderComponent(): void {
  const out = $('component-output');
  if (!selectedComponent) {
    out.innerHTML =
      '<p class="placeholder">Pick a component to see every item that can be disassembled for it, ranked by gp per component at current prices.</p>';
    return;
  }

  const required = Math.max(1, Number(($('component-qty') as HTMLInputElement).value) || 1);
  const material = dataset.materials[selectedComponent];
  const { sources, excluded } = rankComponentSources(
    dataset,
    selectedComponent,
    snapshot.prices,
    snapshot.volumes,
    settings,
  );

  const best = chooseBestPlan(sources, required);

  out.innerHTML = `
    <div class="card summary">
      <div class="card-head">
        <span class="card-title">${escapeHtml(material?.name ?? selectedComponent)} ${rarityBadge(material?.rarity ?? 'common')}</span>
        <span class="card-sub">${sources.length} tradeable sources</span>
      </div>
      <div class="card-body">
        ${
          best
            ? `<div class="big">${gp(best.source.costPerComponent)} <span class="card-sub">per component</span></div>
               <div class="note">Cheapest: buy ${nf.format(best.itemsToBuy)} &times; ${escapeHtml(best.source.item.name)}
                 for ${nf.format(required)} — about ${gp(best.estimatedCost)}.
                 ${describeAttainability(best) ? ` ${describeAttainability(best)}` : ''}</div>`
            : '<p class="note warning">No priced source available.</p>'
        }
      </div>
    </div>
    <div class="card">
      <div class="card-body">
        ${renderSourceTable(sources.slice(0, 40), required)}
        <p class="note">
          Showing ${Math.min(40, sources.length)} of ${sources.length}.
          Excluded: ${excluded.noPrice} unpriced, ${excluded.illiquid} illiquid, ${excluded.unknownChance} with unrecorded chance.
        </p>
      </div>
    </div>`;
}

/* ------------------------------------------------------------- perks view */

const perkTargets: PerkTarget[] = [];

function renderPerkChips(): void {
  const holder = $('perk-targets');
  holder.innerHTML = perkTargets
    .map(
      (t, i) =>
        `<span class="chip">${escapeHtml(t.perk)} ${t.minRank}+ <button type="button" data-remove="${i}" title="Remove">&times;</button></span>`,
    )
    .join('');
  holder.querySelectorAll<HTMLButtonElement>('button[data-remove]').forEach((button) => {
    button.addEventListener('click', () => {
      perkTargets.splice(Number(button.dataset['remove']), 1);
      renderPerkChips();
      renderPerks();
    });
  });
}

/**
 * Cost per unit of each perk material, taken from the disassembly ranking, so
 * combination suggestions can be priced in gp.
 */
function perkMaterialCosts(): Record<string, number> {
  const costs: Record<string, number> = {};
  for (const material of Object.values(dataset.perkMaterials)) {
    if (material.name === 'Junk') {
      costs[material.name] = 0;
      continue;
    }
    const { sources } = rankComponentSources(
      dataset,
      material.key,
      snapshot.prices,
      snapshot.volumes,
      settings,
    );
    const best = sources[0];
    if (best) costs[material.name] = best.costPerComponent;
  }
  return costs;
}

function renderPerks(): void {
  const out = $('perk-output');
  if (perkTargets.length === 0) {
    out.innerHTML =
      '<p class="placeholder">Add one or two perks you want. The solver searches material combinations, computes the exact odds of hitting them, and prices each combination using the cheapest disassembly source.</p>';
    return;
  }

  const gizmoType = ($('perk-gizmo') as HTMLSelectElement).value as GizmoType;
  const kind = ($('perk-kind') as HTMLSelectElement).value as GizmoKind;

  out.innerHTML = '<p class="placeholder">Solving…</p>';

  // Yield to the browser so the "Solving…" text paints before we block.
  setTimeout(() => {
    const costs = perkMaterialCosts();
    const combos = findMaterialCombos(dataset, perkTargets, {
      gizmoType,
      kind,
      inventionLevel: settings.inventionLevel,
      limit: 20,
      materialCosts: costs,
    });

    if (combos.length === 0) {
      out.innerHTML = `<p class="note warning">No material combination produces ${perkTargets
        .map((t) => `${escapeHtml(t.perk)} ${t.minRank}+`)
        .join(' and ')} on a ${kind} ${gizmoType} gizmo at Invention ${settings.inventionLevel}.</p>`;
      return;
    }

    const rows = combos
      .map((combo, index) => {
        const recipe = Object.entries(combo.materials)
          .map(([name, count]) => `${count}&times; ${escapeHtml(name)}`)
          .join(' + ');
        const equivalent =
          combo.equivalentCount && combo.equivalentCount > 1
            ? ` <span class="dim" title="${combo.equivalentCount - 1} other filler materials give identical odds">+${combo.equivalentCount - 1} equiv.</span>`
            : '';
        return `
          <tr class="${index === 0 ? 'best' : ''}">
            <td class="name">${recipe}${equivalent}</td>
            <td class="num"><strong>${pct(combo.successRate)}</strong></td>
            <td class="num optional">${gp(combo.cost)}</td>
            <td class="num">${combo.costPerSuccess !== undefined ? gp(combo.costPerSuccess) : '—'}</td>
          </tr>`;
      })
      .join('');

    out.innerHTML = `
      <div class="card">
        <div class="card-head">
          <span class="card-title">${perkTargets.map((t) => `${escapeHtml(t.perk)} ${t.minRank}+`).join(' + ')}</span>
          <span class="card-sub">${kind} ${gizmoType} · ${SLOT_COUNT[kind]} slots · Invention ${settings.inventionLevel}</span>
        </div>
        <div class="card-body">
          <table>
            <thead>
              <tr>
                <th>Materials</th>
                <th title="Exact probability of hitting your targets in one gizmo">Odds</th>
                <th class="optional" title="Cost to fill the gizmo once">Per try</th>
                <th title="Expected gp spent per success">GP / success</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
          <p class="note">
            Odds are computed exactly, not sampled. Material costs use the cheapest disassembly source
            at current prices and exclude the gizmo shell itself.
            ${
              kind === 'ancient'
                ? '<br />In an ancient gizmo, non-ancient materials contribute only 80% as much, and the perk budget rolls an extra die.'
                : ''
            }
          </p>
        </div>
      </div>`;
  }, 0);
}

/* -------------------------------------------------------------- searching */

interface SearchEntry {
  label: string;
  meta: string;
  value: string;
}

function attachSearch(
  inputId: string,
  resultsId: string,
  getEntries: (query: string) => SearchEntry[],
  onPick: (value: string) => void,
): void {
  const input = $<HTMLInputElement>(inputId);
  const results = $(resultsId);

  const close = (): void => {
    results.hidden = true;
    results.innerHTML = '';
  };

  const open = (): void => {
    const query = input.value.trim().toLowerCase();
    const entries = getEntries(query).slice(0, 40);
    if (entries.length === 0) {
      close();
      return;
    }
    results.innerHTML = entries
      .map(
        (e) =>
          `<div class="suggestion" data-value="${escapeHtml(e.value)}"><span>${escapeHtml(e.label)}</span><span class="meta">${escapeHtml(e.meta)}</span></div>`,
      )
      .join('');
    results.hidden = false;
    results.querySelectorAll<HTMLElement>('.suggestion').forEach((node) => {
      node.addEventListener('mousedown', (event) => {
        event.preventDefault();
        onPick(node.dataset['value']!);
        input.value = '';
        close();
      });
    });
  };

  input.addEventListener('input', open);
  input.addEventListener('focus', open);
  input.addEventListener('blur', () => setTimeout(close, 120));
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close();
    if (event.key === 'Enter') {
      const first = results.querySelector<HTMLElement>('.suggestion');
      if (first) {
        onPick(first.dataset['value']!);
        input.value = '';
        close();
      }
    }
  });
}

/** Rank matches so a typed prefix beats a mid-word hit. */
function score(name: string, query: string): number {
  const lower = name.toLowerCase();
  if (!query) return 1;
  if (lower === query) return 1000;
  if (lower.startsWith(query)) return 500 - lower.length;
  const index = lower.indexOf(query);
  return index === -1 ? -1 : 200 - index - lower.length * 0.1;
}

/* ------------------------------------------------------------------ views */

type ViewName = 'craft' | 'component' | 'perks';
let activeView: ViewName = 'craft';

function renderActiveView(): void {
  if (activeView === 'craft') renderCraft();
  else if (activeView === 'component') renderComponent();
  else renderPerks();
}

function showView(view: ViewName): void {
  activeView = view;
  for (const name of ['craft', 'component', 'perks'] as const) {
    $(`view-${name}`).hidden = name !== view;
  }
  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((tab) => {
    tab.setAttribute('aria-selected', String(tab.dataset['view'] === view));
  });
  renderActiveView();
}

/* ------------------------------------------------------------------- init */

function applySettingsToInputs(): void {
  $<HTMLInputElement>('opt-level').value = String(settings.inventionLevel);
  $<HTMLInputElement>('opt-master').checked = settings.masterInvention;
  $<HTMLSelectElement>('opt-basis').value = settings.priceBasis;
  $<HTMLInputElement>('opt-liquid').checked = settings.minDailyVolume > 0;
}

function bindSettings(): void {
  $('opt-level').addEventListener('change', (event) => {
    const value = Number((event.target as HTMLInputElement).value);
    settings.inventionLevel = Math.min(120, Math.max(1, Number.isFinite(value) ? value : 120));
    ($('opt-level') as HTMLInputElement).value = String(settings.inventionLevel);
    saveSettings();
    renderActiveView();
  });

  $('opt-master').addEventListener('change', (event) => {
    settings.masterInvention = (event.target as HTMLInputElement).checked;
    saveSettings();
    renderActiveView();
  });

  $('opt-basis').addEventListener('change', (event) => {
    settings.priceBasis = (event.target as HTMLSelectElement).value as PriceBasis;
    saveSettings();
    renderActiveView();
  });

  $('opt-liquid').addEventListener('change', (event) => {
    const on = (event.target as HTMLInputElement).checked;
    settings.minDailyVolume = on ? 100 : 0;
    settings.minBuyLimit = on ? 10 : 0;
    saveSettings();
    renderActiveView();
  });

  $('refresh').addEventListener('click', () => void refreshPrices(true));

  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((tab) => {
    tab.addEventListener('click', () => showView(tab.dataset['view'] as ViewName));
  });

  $('recipe-qty').addEventListener('input', renderCraft);
  $('component-qty').addEventListener('input', renderComponent);
  $('perk-gizmo').addEventListener('change', renderPerks);
  $('perk-kind').addEventListener('change', renderPerks);
}

function bindSearches(): void {
  attachSearch(
    'recipe-search',
    'recipe-results',
    (query) =>
      dataset.recipes
        .map((r) => ({ recipe: r, s: score(r.name, query) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .map(({ recipe }) => ({
          label: recipe.name,
          meta: recipe.materials.map((m) => `${m.quantity}× ${m.name}`).join(', ').slice(0, 60),
          value: recipe.name,
        })),
    (value) => {
      selectedRecipe = dataset.recipes.find((r) => r.name === value) ?? null;
      renderCraft();
    },
  );

  // Only components that something can actually produce are worth offering.
  const usableMaterials = Object.values(dataset.materials).filter((m) =>
    dataset.items.some(
      (item) =>
        item.specials?.some((s) => s.key === m.key) ||
        (item.category && dataset.categories[item.category]?.weights[m.key] !== undefined),
    ),
  );

  attachSearch(
    'component-search',
    'component-results',
    (query) =>
      usableMaterials
        .map((m) => ({ m, s: score(m.name, query) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .map(({ m }) => ({ label: m.name, meta: m.rarity, value: m.key })),
    (value) => {
      selectedComponent = value;
      renderComponent();
    },
  );

  attachSearch(
    'perk-search',
    'perk-results',
    (query) => {
      const gizmoType = ($('perk-gizmo') as HTMLSelectElement).value as GizmoType;
      return Object.values(dataset.perks)
        .filter((p) => p[gizmoType])
        .map((p) => ({ p, s: score(p.name, query) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .map(({ p }) => ({
          label: p.name,
          meta: `${p.ranks.length} rank${p.ranks.length === 1 ? '' : 's'}${p.doubleSlot ? ' · both slots' : ''}`,
          value: p.name,
        }));
    },
    (value) => {
      const rank = Math.max(1, Number(($('perk-rank') as HTMLInputElement).value) || 1);
      if (perkTargets.length >= 2) perkTargets.shift();
      if (!perkTargets.some((t) => t.perk === value)) perkTargets.push({ perk: value, minRank: rank });
      renderPerkChips();
      renderPerks();
    },
  );
}

interface Alt1Api {
  identifyAppUrl?: (url: string) => void;
}

/**
 * Tell Alt1 where our appconfig lives. Without this the "Add app" button never
 * appears when the page is opened inside the Alt1 browser. Outside Alt1 the
 * global is simply absent and the app runs as an ordinary web page.
 */
function announceToAlt1(): boolean {
  const alt1 = (window as { alt1?: Alt1Api }).alt1;
  if (!alt1) return false;
  try {
    alt1.identifyAppUrl?.(new URL('./appconfig.json', window.location.href).href);
  } catch {
    // Older Alt1 builds may not expose it; the app still works.
  }
  return true;
}

function showDatasetInfo(inAlt1: boolean): void {
  const built = new Date(dataset.meta.builtAt);
  $('dataset-info').textContent =
    `${nf.format(dataset.meta.tradeableItemCount)} tradeable items · ` +
    `${nf.format(dataset.meta.recipeCount)} recipes · ` +
    `data ${built.toLocaleDateString()}` +
    (inAlt1 ? ' · Alt1' : '');
}

function main(): void {
  const inAlt1 = announceToAlt1();
  applySettingsToInputs();
  bindSettings();
  bindSearches();
  showDatasetInfo(inAlt1);
  showView('craft');
  void refreshPrices();
}

main();
