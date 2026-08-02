/**
 * A small, strict parser for the subset of Lua used by the RuneScape Wiki's
 * data modules.
 *
 * The wiki publishes its Invention data as Lua tables (Module:Disassemble/data,
 * Module:Perk calculator/mats, ...). Those are the authoritative, maintained
 * source, so we parse them properly rather than pattern-matching them: several
 * entries contain escaped quotes (`['Axeman\'s folly (keg)']`), nested tables
 * and interleaved comments, all of which defeat regex extraction quietly — and
 * quietly-wrong data is the worst failure mode for a calculator.
 *
 * Supported: comments (line, block, long-bracket), single/double quoted strings
 * with escapes, long-bracket strings, numbers (int/float/exponent/hex), the
 * literals true/false/nil, and table constructors with `[expr] = v`, `k = v`
 * and positional entries separated by `,` or `;`.
 *
 * Deliberately NOT supported: function values, operators, concatenation. The
 * data modules do not use them inside the tables we read, and failing loudly on
 * anything unexpected is the point.
 */

export type LuaValue = string | number | boolean | null | LuaTable;

/**
 * A parsed Lua table. Lua conflates arrays and maps, so both are kept:
 * `array` holds positional entries (1-based in Lua, 0-based here) and `map`
 * holds keyed entries.
 */
export interface LuaTable {
  array: LuaValue[];
  map: Map<string | number, LuaValue>;
}

export class LuaParseError extends Error {
  constructor(message: string, source: string, index: number) {
    const before = source.slice(0, index);
    const line = before.split('\n').length;
    const column = index - before.lastIndexOf('\n');
    const excerpt = source.slice(Math.max(0, index - 60), index + 60).replace(/\n/g, '\\n');
    super(`${message} (line ${line}, column ${column})\n  near: ...${excerpt}...`);
    this.name = 'LuaParseError';
  }
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;

class Parser {
  private i = 0;

  constructor(private readonly src: string) {}

  get index(): number {
    return this.i;
  }

  fail(message: string): never {
    throw new LuaParseError(message, this.src, this.i);
  }

  /** Advance past whitespace and every form of Lua comment. */
  skipTrivia(): void {
    for (;;) {
      const before = this.i;
      while (this.i < this.src.length && /\s/.test(this.src[this.i]!)) this.i++;
      if (this.src.startsWith('--', this.i)) {
        this.i += 2;
        const long = this.tryReadLongBracket();
        if (long === null) {
          while (this.i < this.src.length && this.src[this.i] !== '\n') this.i++;
        }
      }
      if (this.i === before) return;
    }
  }

  /**
   * Read a Lua long bracket (`[[...]]`, `[==[...]==]`) starting at the cursor.
   * Returns its contents, or null if the cursor is not on one (cursor unmoved).
   */
  private tryReadLongBracket(): string | null {
    const start = this.i;
    if (this.src[this.i] !== '[') return null;
    let j = this.i + 1;
    let level = 0;
    while (this.src[j] === '=') {
      level++;
      j++;
    }
    if (this.src[j] !== '[') {
      this.i = start;
      return null;
    }
    j++;
    // Lua skips a newline immediately following the opening bracket.
    if (this.src[j] === '\n') j++;
    const close = `]${'='.repeat(level)}]`;
    const end = this.src.indexOf(close, j);
    if (end === -1) {
      this.i = j;
      this.fail('unterminated long bracket');
    }
    const contents = this.src.slice(j, end);
    this.i = end + close.length;
    return contents;
  }

  peek(): string | undefined {
    return this.src[this.i];
  }

  /** Consume `text` if present at the cursor. */
  eat(text: string): boolean {
    this.skipTrivia();
    if (this.src.startsWith(text, this.i)) {
      this.i += text.length;
      return true;
    }
    return false;
  }

  expect(text: string): void {
    if (!this.eat(text)) this.fail(`expected ${JSON.stringify(text)}`);
  }

  /** Consume `word` only when it stands alone (not as part of an identifier). */
  eatKeyword(word: string): boolean {
    this.skipTrivia();
    if (!this.src.startsWith(word, this.i)) return false;
    const after = this.src[this.i + word.length];
    if (after !== undefined && IDENT_PART.test(after)) return false;
    this.i += word.length;
    return true;
  }

  readIdentifier(): string | null {
    this.skipTrivia();
    const ch = this.src[this.i];
    if (ch === undefined || !IDENT_START.test(ch)) return null;
    const start = this.i;
    while (this.i < this.src.length && IDENT_PART.test(this.src[this.i]!)) this.i++;
    return this.src.slice(start, this.i);
  }

  readString(): string {
    this.skipTrivia();
    const long = this.tryReadLongBracket();
    if (long !== null) return long;

    const quote = this.src[this.i];
    if (quote !== "'" && quote !== '"') this.fail('expected a string');
    this.i++;
    let out = '';
    while (this.i < this.src.length) {
      const ch = this.src[this.i]!;
      if (ch === '\\') {
        this.i++;
        const esc = this.src[this.i];
        if (esc === undefined) this.fail('unterminated string escape');
        switch (esc) {
          case 'n': out += '\n'; break;
          case 't': out += '\t'; break;
          case 'r': out += '\r'; break;
          case 'a': out += '\x07'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'v': out += '\v'; break;
          case '\\': out += '\\'; break;
          case "'": out += "'"; break;
          case '"': out += '"'; break;
          case '\n': out += '\n'; break;
          case 'x': {
            const hex = this.src.slice(this.i + 1, this.i + 3);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) this.fail('bad \\x escape');
            out += String.fromCharCode(parseInt(hex, 16));
            this.i += 2;
            break;
          }
          default:
            if (/[0-9]/.test(esc)) {
              let digits = '';
              while (digits.length < 3 && /[0-9]/.test(this.src[this.i] ?? '')) {
                digits += this.src[this.i];
                this.i++;
              }
              this.i--;
              out += String.fromCharCode(parseInt(digits, 10));
            } else {
              this.fail(`unknown string escape \\${esc}`);
            }
        }
        this.i++;
      } else if (ch === quote) {
        this.i++;
        return out;
      } else {
        out += ch;
        this.i++;
      }
    }
    this.fail('unterminated string');
  }

  readNumber(): number {
    this.skipTrivia();
    const start = this.i;
    if (this.src[this.i] === '-' || this.src[this.i] === '+') this.i++;
    if (/^0[xX]/.test(this.src.slice(this.i, this.i + 2))) {
      this.i += 2;
      while (/[0-9a-fA-F]/.test(this.src[this.i] ?? '')) this.i++;
      return parseInt(this.src.slice(start), 16);
    }
    while (/[0-9]/.test(this.src[this.i] ?? '')) this.i++;
    if (this.src[this.i] === '.') {
      this.i++;
      while (/[0-9]/.test(this.src[this.i] ?? '')) this.i++;
    }
    if (/[eE]/.test(this.src[this.i] ?? '')) {
      this.i++;
      if (this.src[this.i] === '-' || this.src[this.i] === '+') this.i++;
      while (/[0-9]/.test(this.src[this.i] ?? '')) this.i++;
    }
    const text = this.src.slice(start, this.i);
    const value = Number(text);
    if (text === '' || Number.isNaN(value)) this.fail('expected a number');
    return value;
  }

  readValue(): LuaValue {
    this.skipTrivia();
    const ch = this.peek();
    if (ch === undefined) this.fail('unexpected end of input');
    if (ch === '{') return this.readTable();
    if (ch === "'" || ch === '"') return this.readString();
    if (ch === '[') {
      const long = this.tryReadLongBracket();
      if (long !== null) return long;
      this.fail('unexpected "["');
    }
    if (this.eatKeyword('true')) return true;
    if (this.eatKeyword('false')) return false;
    if (this.eatKeyword('nil')) return null;
    if (/[-+0-9.]/.test(ch)) return this.readNumber();
    this.fail('unexpected value');
  }

  readTable(): LuaTable {
    this.expect('{');
    const table: LuaTable = { array: [], map: new Map() };

    for (;;) {
      this.skipTrivia();
      if (this.eat('}')) return table;
      if (this.i >= this.src.length) this.fail('unterminated table');

      let key: string | number | undefined;

      if (this.peek() === '[') {
        // Could be a `[key] =` entry or a long-bracket string as a positional
        // value. Try the bracketed-key form, and rewind if it isn't one.
        const save = this.i;
        this.i++;
        try {
          this.skipTrivia();
          const kc = this.peek();
          if (kc === "'" || kc === '"') key = this.readString();
          else if (kc !== undefined && /[-+0-9.]/.test(kc)) key = this.readNumber();
          else throw new Error('not a bracketed key');
          this.skipTrivia();
          if (!this.eat(']')) throw new Error('not a bracketed key');
          if (!this.eat('=')) throw new Error('not a bracketed key');
        } catch {
          this.i = save;
          key = undefined;
        }
      } else {
        // `identifier =` is a keyed entry; a bare identifier would be an
        // expression, which we do not support.
        const save = this.i;
        const ident = this.readIdentifier();
        if (ident !== null && !['true', 'false', 'nil'].includes(ident)) {
          this.skipTrivia();
          // Guard against `==`, which would mean this is an expression.
          if (this.src[this.i] === '=' && this.src[this.i + 1] !== '=') {
            this.i++;
            key = ident;
          } else {
            this.i = save;
          }
        } else {
          this.i = save;
        }
      }

      const value = this.readValue();
      if (key === undefined) table.array.push(value);
      else table.map.set(key, value);

      this.skipTrivia();
      if (this.eat(',') || this.eat(';')) continue;
      this.skipTrivia();
      if (this.eat('}')) return table;
      this.fail('expected "," or "}" after table entry');
    }
  }
}

/**
 * Locate and parse the principal data table of a wiki Lua module.
 *
 * Wiki data modules take one of two shapes:
 *   `return { ... }`                 (e.g. Module:Perk calculator/mats)
 *   `local data = { ... } ... return data`  (e.g. Module:Disassemble/data)
 *
 * We take the first table constructor that is the direct right-hand side of a
 * `return` or a `local <name> =`. Assignments such as
 * `local info = mw.loadData(...)` are skipped because their value is not a
 * table constructor.
 */
export function parseLuaModule(source: string, options: { localName?: string } = {}): LuaTable {
  const scan = new Parser(source);
  const positions: number[] = [];

  // Find candidate table-constructor starts by walking tokens, ignoring any
  // `{` that appears inside a string or comment.
  const walker = new Parser(source);
  const anchors: Array<{ at: number; name: string | null }> = [];
  for (;;) {
    walker.skipTrivia();
    const at = walker.index;
    if (at >= source.length) break;
    const ch = source[at]!;

    if (ch === "'" || ch === '"') {
      walker.readString();
      continue;
    }
    if (IDENT_START.test(ch)) {
      const word = walker.readIdentifier()!;
      if (word === 'return') {
        walker.skipTrivia();
        if (walker.peek() === '{') anchors.push({ at: walker.index, name: null });
      } else if (word === 'local') {
        const name = walker.readIdentifier();
        walker.skipTrivia();
        if (name !== null && source[walker.index] === '=' && source[walker.index + 1] !== '=') {
          // step over '='
          (walker as unknown as { i: number }).i = walker.index + 1;
          walker.skipTrivia();
          if (walker.peek() === '{') anchors.push({ at: walker.index, name });
        }
      }
      continue;
    }
    // Any other character: advance one.
    (walker as unknown as { i: number }).i = at + 1;
  }

  const chosen = options.localName
    ? anchors.find((a) => a.name === options.localName)
    : anchors[0];

  if (!chosen) {
    const detail = options.localName
      ? `no table assigned to local "${options.localName}"`
      : 'no `return {` or `local x = {` table constructor found';
    throw new Error(`Could not locate a data table in Lua module: ${detail}`);
  }

  positions.push(chosen.at);
  (scan as unknown as { i: number }).i = chosen.at;
  return scan.readTable();
}

/**
 * Convert a LuaTable into plain JS. Pure-array tables become arrays; anything
 * with keyed entries becomes an object (numeric keys stringified, as JSON has
 * no integer keys).
 */
export function luaToJs(value: LuaValue): unknown {
  if (value === null || typeof value !== 'object') return value;
  const { array, map } = value;
  if (map.size === 0) return array.map(luaToJs);
  const out: Record<string, unknown> = {};
  array.forEach((v, idx) => {
    out[String(idx + 1)] = luaToJs(v);
  });
  for (const [k, v] of map) out[String(k)] = luaToJs(v);
  return out;
}

/** Parse a module and return it as plain JS in one step. */
export function parseLuaModuleToJs(source: string, options?: { localName?: string }): unknown {
  return luaToJs(parseLuaModule(source, options));
}
