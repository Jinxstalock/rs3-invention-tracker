import { describe, expect, it } from 'vitest';

import { luaToJs, parseLuaModule, parseLuaModuleToJs } from '../tools/dataset/lua.ts';

/**
 * Every snippet below is shaped after real content in the wiki modules we
 * parse. The escaped-quote and `mw.loadData` cases in particular are the ones
 * that make naive regex extraction quietly drop or mangle entries.
 */
describe('parseLuaModule', () => {
  it('parses a plain `return {}` module', () => {
    const out = parseLuaModuleToJs(`return { ['base'] = 'common', ['blade'] = 'common' }`);
    expect(out).toEqual({ base: 'common', blade: 'common' });
  });

  it('skips `local x = mw.loadData(...)` and finds the real data table', () => {
    const src = `
-- <nowiki>
local info = mw.loadData('Module:Disassemble/matinfo')

local data = {
  ['default'] = { simple = 99, variable = 1 }, -- 10741
  ['logs'] = { simple = 99, living = 1 },
}

return data
`;
    expect(parseLuaModuleToJs(src)).toEqual({
      default: { simple: 99, variable: 1 },
      logs: { simple: 99, living: 1 },
    });
  });

  it('honours an explicit localName', () => {
    const src = `
local first = { a = 1 }
local data = { b = 2 }
return data
`;
    expect(parseLuaModuleToJs(src, { localName: 'data' })).toEqual({ b: 2 });
    expect(parseLuaModuleToJs(src, { localName: 'first' })).toEqual({ a: 1 });
  });

  it('handles escaped single quotes in keys (Axeman\'s folly)', () => {
    const src = String.raw`return {
  ['Axeman\'s folly (keg)'] = { 'Axeman\'s folly (1)', 'Axeman\'s folly (4)' },
  ['trophy-taker\'s'] = { name = 'Trophy-taker\'s' },
}`;
    expect(parseLuaModuleToJs(src)).toEqual({
      "Axeman's folly (keg)": ["Axeman's folly (1)", "Axeman's folly (4)"],
      'trophy-taker\'s': { name: "Trophy-taker's" },
    });
  });

  it('parses arrays of pairs as used by perk rank ranges', () => {
    const src = `return {
  ['charitable'] = { {0, 0}, {1, 1}, {1, 2}, {1, 2}, {1, 2} },
}`;
    expect(parseLuaModuleToJs(src)).toEqual({
      charitable: [
        [0, 0],
        [1, 1],
        [1, 2],
        [1, 2],
        [1, 2],
      ],
    });
  });

  it('parses the perk definition shape verbatim', () => {
    const src = `return {
    ['Absorbative'] = { armour = true, ranks = 3, thresholds = { 55, 115, 220 }, values = { 40, 90, 175 } },
    ['Enhanced Devoted'] = { doubleslot = true, armour = true, ranks = 3, thresholds = { 40, 140, 230 }, values = { 30, 120, 220 } },
}`;
    expect(parseLuaModuleToJs(src)).toEqual({
      Absorbative: { armour: true, ranks: 3, thresholds: [55, 115, 220], values: [40, 90, 175] },
      'Enhanced Devoted': {
        doubleslot: true,
        armour: true,
        ranks: 3,
        thresholds: [40, 140, 230],
        values: [30, 120, 220],
      },
    });
  });

  it('parses the material contribution shape verbatim', () => {
    const src = `return {
    ['Ancient components'] = {
        { perk = 'Demon Slayer', fixed = 44, rand = 8 },
        { perk = 'Prosper', fixed = 50, rand = 50 },
    },
}`;
    expect(parseLuaModuleToJs(src)).toEqual({
      'Ancient components': [
        { perk: 'Demon Slayer', fixed: 44, rand: 8 },
        { perk: 'Prosper', fixed: 50, rand: 50 },
      ],
    });
  });

  it('ignores line, block and long-bracket comments', () => {
    const src = `
-- a line comment with a stray { brace
--[[ a block comment
     spanning lines with 'quotes' and { braces }
--]]
return {
  a = 1, -- trailing
  --[==[ long bracket level 2 { ]==]
  b = 2,
}`;
    expect(parseLuaModuleToJs(src)).toEqual({ a: 1, b: 2 });
  });

  it('handles decimals, negatives and both separators', () => {
    const src = `return { [75] = 4.2; [76] = 3.8, [77] = -3.4 }`;
    expect(parseLuaModuleToJs(src)).toEqual({ '75': 4.2, '76': 3.8, '77': -3.4 });
  });

  it('keeps positional and keyed entries distinct', () => {
    const table = parseLuaModule(`return { 'x', 'y', k = 'v' }`);
    expect(table.array).toEqual(['x', 'y']);
    expect(table.map.get('k')).toBe('v');
    expect(luaToJs(table)).toEqual({ '1': 'x', '2': 'y', k: 'v' });
  });

  it('parses booleans and nil', () => {
    expect(parseLuaModuleToJs(`return { a = true, b = false, c = nil }`)).toEqual({
      a: true,
      b: false,
      c: null,
    });
  });

  it('parses a group entry with nested members, as in Disassemble/data', () => {
    const src = String.raw`
local data = {
	['all clothing'] = { group = true, often = 'cover, simple, padded', rarely = 'variable', compqty = 1, x10 = true,
			cat = 'clothing', name = 'Clothing',
			members = {
				['clothing'] = { compqty = 1 },
				['hunter gear'] = { compqty = 1, special = 'offcut', alias = { 'hunter clothing' } }
			}
	},
}
return data`;
    expect(parseLuaModuleToJs(src)).toEqual({
      'all clothing': {
        group: true,
        often: 'cover, simple, padded',
        rarely: 'variable',
        compqty: 1,
        x10: true,
        cat: 'clothing',
        name: 'Clothing',
        members: {
          clothing: { compqty: 1 },
          'hunter gear': { compqty: 1, special: 'offcut', alias: ['hunter clothing'] },
        },
      },
    });
  });

  it('throws a located error on malformed input rather than guessing', () => {
    expect(() => parseLuaModule(`return { a = }`)).toThrow(/unexpected value/);
    expect(() => parseLuaModule(`return { a = 1`)).toThrow(/unterminated table|expected/);
    expect(() => parseLuaModule(`local x = 5`)).toThrow(/Could not locate a data table/);
  });
});
