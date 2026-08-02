/**
 * RS3 Invention Tracker — Alt1 plugin entry point.
 *
 * Answers three questions:
 *   What do I need?  — "I want 20 ancient weapon gizmo shells. What parts, how
 *                       many, and what do I disassemble to get them?"
 *   One component    — "What's the best thing to disassemble for Historic?"
 *   Perks            — "Which materials give me Precise 4, and what are the odds?"
 *
 * Entirely offline: the dataset is baked in at build time and the app makes no
 * network requests at all. It declares no Alt1 permissions, never reads the
 * screen, and never sends input to the game.
 */

import './styles.css';

import datasetJson from './data/dataset.json';
import type { Dataset } from './data/schema.ts';
import {
  DEFAULT_OPTIONS,
  DISASSEMBLIES_PER_HOUR,
  chooseBestPlan,
  planAcquisition,
  planRecipe,
  rankComponentSources,
  type ComponentSource,
  type EngineOptions,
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

const SETTINGS_KEY = 'rs3inv.settings';

interface Settings extends EngineOptions {
  inventionLevel: number;
}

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

/* ------------------------------------------------------------- formatting */

const nf = new Intl.NumberFormat('en-GB');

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

/**
 * Warn when the Grand Exchange buy limit is the real obstacle.
 *
 * Buy limits ship in the dataset, so this needs no network access — and it is
 * worth keeping even in a stripped-down tool, because "disassemble 25,000 of
 * these" is useless advice if you can only buy 1,000 every four hours.
 */
function limitNote(plan: { itemsNeeded: number; buyLimitWindows?: number }): string {
  if (plan.buyLimitWindows === undefined || plan.buyLimitWindows <= 1) return '';
  const hours = plan.buyLimitWindows * 4;
  return hours >= 48
    ? ` <span class="bad">— buying takes ~${Math.round(hours / 24)} days at the buy limit</span>`
    : ` <span class="warn">— ${plan.buyLimitWindows} buy-limit windows (~${hours}h)</span>`;
}

/* --------------------------------------------------------------- elements */

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

/* ------------------------------------------------------------ source table */

/** Every item that yields the material, best first. */
function renderSourceTable(sources: ComponentSource[], required: number): string {
  if (sources.length === 0) {
    return '<p class="note warning">Nothing tradeable gives this component.</p>';
  }

  const rows = sources
    .map((source, index) => {
      const plan = planAcquisition(source, required);
      const y = source.yield;
      return `
        <tr class="${index === 0 ? 'best' : ''}">
          <td class="name">${escapeHtml(source.item.name)}${
            y.viaSpecial
              ? ' <span class="badge rarity-ancient" title="Special material: rolled separately and unaffected by junk">special</span>'
              : ''
          }</td>
          <td class="num">${pct(y.chance)}</td>
          <td class="num">${num(y.expectedPerDisassembly, 3)}</td>
          <td class="num"><strong>${nf.format(plan.itemsNeeded)}</strong></td>
        </tr>`;
    })
    .join('');

  return `
    <table>
      <thead>
        <tr>
          <th>Disassemble this</th>
          <th title="Chance of getting the component per material roll">Chance</th>
          <th title="Components you get per disassembly, on average, after junk">Per dis.</th>
          <th title="How many of the item you need">You need</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

/* ------------------------------------------------------- what do I need? */

let selectedRecipe = dataset.recipes.find((r) => r.name === 'Ancient weapon gizmo shell') ?? null;

function renderCraft(): void {
  const out = $('craft-output');

  if (!selectedRecipe) {
    out.innerHTML =
      '<p class="placeholder">Search for whatever you want to make.<br />You will get every part it needs, how many, and the best thing to disassemble for each.</p>';
    return;
  }

  const quantity = Math.max(1, Number(($('recipe-qty') as HTMLInputElement).value) || 1);
  const plan = planRecipe(dataset, selectedRecipe, quantity, settings);

  // The plain shopping list first — this is the answer most of the time.
  const checklist = plan.requirements
    .map(
      (req) =>
        `<li><strong>${nf.format(req.required)}</strong> &times; ${escapeHtml(req.materialName)} ${rarityBadge(req.rarity)}</li>`,
    )
    .join('');

  const details = plan.requirements
    .map((req) => {
      const best = req.best;
      const recommendation = best
        ? `<div class="card-body">
             <div><strong>Disassemble ${nf.format(best.itemsNeeded)} &times; ${escapeHtml(best.source.item.name)}</strong>${limitNote(best)}</div>
             <div class="note">
               ${num(best.source.yield.expectedPerDisassembly, 3)} per disassembly ·
               about ${num(best.estimatedHours, 1)}h at ${nf.format(DISASSEMBLIES_PER_HOUR)}/h
             </div>
           </div>`
        : '<div class="card-body"><p class="note warning">Nothing tradeable gives this component.</p></div>';

      return `
        <div class="card">
          <div class="card-head">
            <span class="card-title">${nf.format(req.required)} &times; ${escapeHtml(req.materialName)} ${rarityBadge(req.rarity)}</span>
            <span class="card-sub">${nf.format(req.perUnit)} each</span>
          </div>
          ${recommendation}
          <div class="card-body">${renderSourceTable(req.sources, req.required)}</div>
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
        <ul class="checklist">${checklist}</ul>
        ${
          plan.unsourcedMaterials.length > 0
            ? `<p class="note warning">No tradeable source for: ${plan.unsourcedMaterials.map(escapeHtml).join(', ')}.</p>`
            : ''
        }
        <p class="note">
          Amounts below are averages — disassembly is random, so expect to need a bit more or less.
        </p>
      </div>
    </div>
    ${details}`;
}

/* --------------------------------------------------------- one component */

let selectedComponent: string | null = null;

function renderComponent(): void {
  const out = $('component-output');
  if (!selectedComponent) {
    out.innerHTML =
      '<p class="placeholder">Pick a component to see everything that can be disassembled for it, best first.</p>';
    return;
  }

  const required = Math.max(1, Number(($('component-qty') as HTMLInputElement).value) || 1);
  const material = dataset.materials[selectedComponent];
  const { sources, excluded } = rankComponentSources(dataset, selectedComponent, settings);
  const best = chooseBestPlan(sources, required);

  out.innerHTML = `
    <div class="card summary">
      <div class="card-head">
        <span class="card-title">${nf.format(required)} &times; ${escapeHtml(material?.name ?? selectedComponent)} ${rarityBadge(material?.rarity ?? 'common')}</span>
        <span class="card-sub">${sources.length} sources</span>
      </div>
      <div class="card-body">
        ${
          best
            ? `<div class="big">${nf.format(best.itemsNeeded)} &times; ${escapeHtml(best.source.item.name)}</div>
               <div class="note">${num(best.source.yield.expectedPerDisassembly, 3)} per disassembly${limitNote(best)}</div>`
            : '<p class="note warning">Nothing tradeable gives this component.</p>'
        }
      </div>
    </div>
    <div class="card">
      <div class="card-body">
        ${renderSourceTable(sources.slice(0, 40), required)}
        <p class="note">
          Showing ${Math.min(40, sources.length)} of ${sources.length}${
            excluded.untradeable > 0 ? ` · ${excluded.untradeable} untradeable sources hidden` : ''
          }.
        </p>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ perks */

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

function renderPerks(): void {
  const out = $('perk-output');
  if (perkTargets.length === 0) {
    out.innerHTML =
      '<p class="placeholder">Add one or two perks you want. You will get the material combinations most likely to produce them, with exact odds.</p>';
    return;
  }

  const gizmoType = ($('perk-gizmo') as HTMLSelectElement).value as GizmoType;
  const kind = ($('perk-kind') as HTMLSelectElement).value as GizmoKind;

  out.innerHTML = '<p class="placeholder">Working it out…</p>';

  // Yield to the browser so the placeholder paints before we block.
  setTimeout(() => {
    const combos = findMaterialCombos(dataset, perkTargets, {
      gizmoType,
      kind,
      inventionLevel: settings.inventionLevel,
      limit: 15,
    });

    if (combos.length === 0) {
      out.innerHTML = `<p class="note warning">No material combination gives ${perkTargets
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
                <th>Fill the gizmo with</th>
                <th title="Chance of getting what you asked for, per gizmo">Odds</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
          <p class="note">
            Odds are exact, not estimated.
            ${
              kind === 'ancient'
                ? '<br />In an ancient gizmo, non-ancient materials only count for 80%.'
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

function bindInputs(): void {
  const master = $<HTMLInputElement>('opt-master');
  master.checked = settings.masterInvention;
  master.addEventListener('change', () => {
    settings.masterInvention = master.checked;
    saveSettings();
    renderActiveView();
  });

  const level = $<HTMLInputElement>('perk-level');
  level.value = String(settings.inventionLevel);
  level.addEventListener('change', () => {
    const value = Number(level.value);
    settings.inventionLevel = Math.min(120, Math.max(1, Number.isFinite(value) ? value : 120));
    level.value = String(settings.inventionLevel);
    saveSettings();
    renderPerks();
  });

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
          meta: recipe.materials
            .map((m) => `${m.quantity}× ${m.name}`)
            .join(', ')
            .slice(0, 60),
          value: recipe.name,
        })),
    (value) => {
      selectedRecipe = dataset.recipes.find((r) => r.name === value) ?? null;
      renderCraft();
    },
  );

  // Only components something can actually produce are worth offering.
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

function main(): void {
  const inAlt1 = announceToAlt1();
  bindInputs();
  bindSearches();
  $('dataset-info').textContent =
    `${nf.format(dataset.meta.recipeCount)} recipes · ` +
    `${nf.format(dataset.meta.itemCount)} items · ` +
    `data ${new Date(dataset.meta.builtAt).toLocaleDateString()}` +
    (inAlt1 ? ' · Alt1' : '');
  showView('craft');
}

main();
