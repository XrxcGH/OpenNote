// The LibreOffice oracle (ADR 0060, DESIGN.md section 8.3). A development tool, never shipped: it reads a fixture file
// of formula cases, writes them into a flat OpenDocument spreadsheet (.fods, plain XML), lets LibreOffice Calc compute
// them headless, and reads the values back from the document LibreOffice saves. LibreOffice (MPL 2.0) is run as a
// separate program and never bundled.
//
//   node tools/sheet-oracle/oracle.ts <fixture.json>           prints each case's value
//   node tools/sheet-oracle/oracle.ts <fixture.json> --write   stores them as `expected` of the calc-oracle cases
//   node tools/sheet-oracle/oracle.ts <fixture.json> --check   fails when a calc-oracle case's value changed
//   node tools/sheet-oracle/oracle.ts <fixture.json> --survey  prints every case against LibreOffice as JSON lines
//
// A fixture is { "home": "F1", "data": [...], "cases": [ { formula, cells, at, expected, tolerance, source, note } ] }.
// `formula` is in Excel's form with its "=". `home` is the cell the fixture's tests type a formula in, and `at` moves
// one case elsewhere. `data` holds rows typed from A1 for every case, and `cells` puts a case's own inputs in cells by
// A1 name. A text input is typed as a user types it, as the tests do: "1" is a number and "=1/0" a formula.
// `source` "calc-oracle" marks the cases whose `expected` this tool owns. A case marked "oracle-differs", with the
// documented reason, keeps Excel's value and is not checked. A fixture with `columns` may give its cases as rows, such
// as [formula, result, source, oracle-differs]. logicInfo.json names its value `expect`; both names are read. `basis`
// keeps the source a case had before the oracle took it over.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { filePrefix } from '../../app/src/features/tables/engine/formula/futureFunctions.ts';

export type CellInput = number | string | boolean;
export type Expected = number | string | boolean;

export interface OracleCase {
  formula: string;
  cells?: Record<string, CellInput>;
  /** The cell the formula is typed in, when it is not the fixture's home cell. */
  at?: string;
  expected?: unknown;
  /** logicInfo.json's name for `expected`. */
  expect?: unknown;
  tolerance?: number;
  source: string;
  /** The source the case had before the oracle took it over, such as hand or excel-doc. */
  basis?: string;
  note?: string;
  /** Set, with its reason, when LibreOffice disagrees with Excel's documented value; the check skips the case. */
  'oracle-differs'?: boolean | string;
}

export interface Fixture {
  oracle?: { version: string };
  /** The cell a case's formula is typed in. Position functions such as ROW() depend on it. */
  home?: string;
  /** Rows typed from A1 into every case's sheet. */
  data?: string[][];
  /** Set by a fixture whose cases are rows, such as ["formula", "result", "source"]. */
  columns?: string[];
  cases: (OracleCase | unknown[])[];
}

/** Where the fixture puts its cases: the home cell and the shared data rows. */
export interface Layout {
  home?: string;
  data?: string[][];
}

/** The fixture's cases as objects. A row of a fixture with `columns` names its formula, result, and source. */
export function casesOf(fixture: Fixture): OracleCase[] {
  return fixture.cases.map((c) => {
    if (!Array.isArray(c)) return c;
    const row = new Map((fixture.columns ?? []).map((name, i) => [name, c[i]]));
    const source = row.get('source');
    const differs = row.get('oracle-differs');
    return {
      formula: String(row.get('formula') ?? ''),
      expected: row.get('result'),
      source: typeof source === 'string' ? source : '',
      ...(typeof differs === 'string' && differs !== '' ? { 'oracle-differs': differs } : {}),
    };
  });
}

/** Whether `--check` compares the case: the oracle owns its value and LibreOffice is not known to differ. */
export function checked(c: OracleCase): boolean {
  return c.source === 'calc-oracle' && !c['oracle-differs'];
}

/** The engine's error codes as the tokens a sheet shows (app/src/features/tables/engine/values.ts). */
export const ERROR_TOKENS: Readonly<Record<string, string>> = {
  DIV0: '#DIV/0!',
  VALUE: '#VALUE!',
  REF: '#REF!',
  NAME: '#NAME?',
  NUM: '#NUM!',
  NA: '#N/A',
  NULL: '#NULL!',
  SPILL: '#SPILL!',
  CALC: '#CALC!',
  FIELD: '#FIELD!',
  BUSY: '#BUSY!',
};

/** The token of an error a fixture writes as a code (NA) or as a token (#N/A). */
function errorToken(code: string): string {
  return code.startsWith('#') ? code : (ERROR_TOKENS[code] ?? `#${code}`);
}

/**
 * A case's committed value in the oracle's terms: a number, a truth value, text, or an error token. An array, which
 * the results sheet cannot carry, is null.
 */
export function committedOf(c: OracleCase): Expected | null {
  const v = c.expected !== undefined ? c.expected : c.expect;
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return v;
  if (
    v !== null &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    typeof (v as { error?: unknown }).error === 'string'
  ) {
    return errorToken((v as { error: string }).error);
  }
  return null;
}

/** A computed value written as the fixture writes the committed one: an error stays an object with a code or token. */
export function inFormOf(committed: unknown, value: Expected): unknown {
  const shape = committed as { error?: unknown } | null;
  if (typeof value !== 'string' || shape === null || typeof shape !== 'object' || typeof shape.error !== 'string') {
    return value;
  }
  if (shape.error.startsWith('#')) return { error: value };
  const code = Object.keys(ERROR_TOKENS).find((k) => ERROR_TOKENS[k] === value);
  return code === undefined ? value : { error: code };
}

/** The value a user's typed text gives a cell, as the engine's tests type it: a number, a truth value, or a formula. */
export function typedInput(raw: CellInput): CellInput | { formula: string } | undefined {
  if (typeof raw !== 'string') return raw;
  if (raw === '') return undefined;
  if (raw.startsWith('=') && raw.length > 1) return { formula: raw };
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(raw.trim())) return Number(raw);
  if (/^(true|false)$/i.test(raw.trim())) return raw.trim().toUpperCase() === 'TRUE';
  return raw;
}

/** The column the case's formula goes in when the fixture names no home cell, past any input a case would use. */
const RESULT_CELL = 'ZZ1';

/**
 * Excel's formula namespace. LibreOffice reads a `msoxl:` formula with Excel's grammar only when the document declares
 * it. Undeclared, the whole value, prefix included, is read as OpenFormula. Then `msoxl:=2^3^2` has an operator with a
 * missing operand: Err:510.
 */
export const MSOXL_NAMESPACE = 'http://schemas.microsoft.com/office/excel/formula';

/**
 * Excel's comparison rules. OpenDocument's defaults compare text case-sensitively, leave wildcards off, and look up
 * column labels as names, so without these a lookup or criteria case would follow rules Excel never uses.
 */
export const EXCEL_SETTINGS =
  '<table:calculation-settings table:case-sensitive="false" table:use-wildcards="true"' +
  ' table:use-regular-expressions="false" table:automatic-find-labels="false"/>';

/**
 * The style of a result cell: a fixed number format. A formula cell left in the general format takes the format of
 * its result, and LibreOffice then saves a date-formatted number as a date (2025-02-01) and a percent as a percent.
 * A cell with its own format keeps it, so every number comes out as a number.
 */
export const RESULT_STYLES =
  '<office:automatic-styles>' +
  '<number:number-style style:name="N0"><number:number number:decimal-places="2" number:min-integer-digits="1"/>' +
  '</number:number-style>' +
  '<style:style style:name="ce1" style:family="table-cell" style:data-style-name="N0"/>' +
  '</office:automatic-styles>';

/**
 * A formula in Excel's file form: a function newer than Excel 2007 gets its _xlfn. prefix, which LibreOffice's Excel
 * grammar needs to know the name. Text in double quotes, quoted sheet names, and brackets are copied as they are.
 */
export function fileForm(formula: string): string {
  let out = '';
  let i = 0;
  while (i < formula.length) {
    const c = formula[i];
    let end = i + 1;
    if (c === '"' || c === "'") {
      while (end < formula.length && !(formula[end] === c && formula[end + 1] !== c)) end += formula[end] === c ? 2 : 1;
      end = Math.min(end + 1, formula.length);
    } else if (c === '[') {
      let depth = 1;
      while (end < formula.length && depth > 0) {
        if (formula[end] === '[') depth += 1;
        else if (formula[end] === ']') depth -= 1;
        end += 1;
      }
    } else if (/[A-Za-z_\\]/.test(c)) {
      while (end < formula.length && /[A-Za-z0-9_.\\]/.test(formula[end])) end += 1;
      if (formula[end] === '(') out += filePrefix(formula.slice(i, end));
    }
    out += formula.slice(i, end);
    i = end;
  }
  return out;
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Zero-based column and row of an A1 name. */
export function cellIndex(name: string): { col: number; row: number } {
  const match = /^([A-Z]{1,3})(\d+)$/.exec(name.toUpperCase());
  if (!match) throw new Error(`Not a cell name: ${name}`);
  let col = 0;
  for (const ch of match[1]) col = col * 26 + ch.charCodeAt(0) - 64;
  return { col: col - 1, row: Number(match[2]) - 1 };
}

/** A cell of the document: a value, or a formula with an optional cell style. */
type Cell = CellInput | { formula: string; style?: string; array?: boolean };

function cellXml(value: Cell | undefined): string {
  if (value === undefined) return '<table:table-cell/>';
  if (typeof value === 'object') {
    const style = value.style === undefined ? '' : ` table:style-name="${value.style}"`;
    const array = value.array ? ' table:number-matrix-columns-spanned="1" table:number-matrix-rows-spanned="1"' : '';
    return `<table:table-cell${style}${array} table:formula="msoxl:${escapeXml(fileForm(value.formula))}"/>`;
  }
  if (typeof value === 'number') {
    return `<table:table-cell office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell>`;
  }
  if (typeof value === 'boolean') {
    const word = value ? 'true' : 'false';
    const shown = `<text:p>${word.toUpperCase()}</text:p>`;
    return `<table:table-cell office:value-type="boolean" office:boolean-value="${word}">${shown}</table:table-cell>`;
  }
  return `<table:table-cell office:value-type="string"><text:p>${escapeXml(value)}</text:p></table:table-cell>`;
}

/** One sheet's rows from cell values by position. */
function sheetXml(name: string, cells: Map<string, Cell>): string {
  const grid = new Map<number, Map<number, Cell>>();
  let lastRow = 0;
  for (const [ref, value] of cells) {
    const { col, row } = cellIndex(ref);
    if (!grid.has(row)) grid.set(row, new Map());
    grid.get(row)!.set(col, value);
    lastRow = Math.max(lastRow, row);
  }
  const rows: string[] = [];
  for (let r = 0; r <= lastRow; r++) {
    const row = grid.get(r) ?? new Map();
    const lastCol = Math.max(-1, ...row.keys());
    const xml = Array.from({ length: lastCol + 1 }, (_, c) => cellXml(row.get(c))).join('');
    rows.push(`<table:table-row>${xml || '<table:table-cell/>'}</table:table-row>`);
  }
  return `<table:table table:name="${escapeXml(name)}">${rows.join('')}</table:table>`;
}

/** The A1 name of a zero-based column and row. */
function cellName(col: number, row: number): string {
  let letters = '';
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26))
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return `${letters}${row + 1}`;
}

/** The cell a case's formula goes in. */
export function formulaCell(c: OracleCase, layout: Layout = {}): string {
  return (c.at ?? layout.home ?? RESULT_CELL).toUpperCase();
}

/**
 * The flat spreadsheet for a list of cases. The first sheet, which the oracle reads back, holds one result per row,
 * and beside it the kind of the result: e an error, b a truth value, n a number, t text. Each case gets its own sheet,
 * named c1, c2, and so on, with the shared data rows, its inputs, and its formula, so cases never share cells. The
 * formula is a one-cell array formula: Excel evaluates every formula as an array formula, so XOR(A1:B1>1) compares
 * both cells, where a plain LibreOffice formula would intersect the range with its own row.
 */
export function fodsFor(cases: readonly OracleCase[], layout: Layout = {}): string {
  const results = new Map<string, Cell>();
  const sheets: string[] = [];
  cases.forEach((c, i) => {
    const name = `c${i + 1}`;
    const at = formulaCell(c, layout);
    // Quoted, because a sheet named like a cell (C1) must be in Excel's grammar.
    const ref = `'${name}'!${at}`;
    results.set(`A${i + 1}`, { formula: `=${ref}`, style: 'ce1' });
    results.set(`B${i + 1}`, {
      formula: `=IF(ISERROR(${ref}),"e",IF(ISLOGICAL(${ref}),"b",IF(ISNUMBER(${ref}),"n","t")))`,
    });
    // LibreOffice saves a number with 15 significant digits. So a number is also saved in two parts: its value
    // rounded to 15 digits, and what that rounding left out, which the subtraction gives exactly.
    const number = `ISNUMBER(${ref})`;
    results.set(`C${i + 1}`, {
      formula: `=IF(${number},IFERROR(ROUND(${ref},14-INT(LOG10(ABS(${ref})))),${ref}),0)`,
      style: 'ce1',
    });
    results.set(`D${i + 1}`, { formula: `=IF(${number},IFERROR(${ref}-C${i + 1},0),0)`, style: 'ce1' });
    const cells = new Map<string, Cell>();
    (layout.data ?? []).forEach((line, r) =>
      line.forEach((raw, col) => {
        const value = typedInput(raw);
        if (value !== undefined) cells.set(cellName(col, r), value);
      }),
    );
    for (const [cell, raw] of Object.entries(c.cells ?? {})) {
      const value = typedInput(raw);
      if (value === undefined) cells.delete(cell.toUpperCase());
      else cells.set(cell.toUpperCase(), value);
    }
    cells.set(at, { formula: c.formula.startsWith('=') ? c.formula : `=${c.formula}`, array: true });
    sheets.push(sheetXml(name, cells));
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
    ' xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
    ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
    ' xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
    ' xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0"',
    ` xmlns:msoxl="${MSOXL_NAMESPACE}"`,
    ' office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.spreadsheet">',
    RESULT_STYLES,
    '<office:body><office:spreadsheet>',
    EXCEL_SETTINGS,
    sheetXml('results', results),
    ...sheets,
    '</office:spreadsheet></office:body></office:document>',
  ].join('\n');
}

/** Text of XML with its five entities and numeric character references decoded. */
function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e] ?? '';
  });
}

/** The value of an attribute of an XML start tag, decoded, or undefined. */
function attribute(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m === null ? undefined : unescapeXml(m[1]);
}

/** The shown text of a cell: its paragraphs, with OpenDocument's spaces, tabs, and line breaks. */
function cellText(inner: string): string {
  const paragraphs = Array.from(inner.matchAll(/<text:p\b[^>]*?(?:\/>|>(.*?)<\/text:p>)/gs), (m) => m[1] ?? '');
  return paragraphs
    .map((p) =>
      unescapeXml(
        p
          .replace(/<text:s(?:\s+text:c="(\d+)")?\s*\/>/g, (_, n?: string) => ' '.repeat(Number(n ?? 1)))
          .replace(/<text:tab\s*\/>/g, '\t')
          .replace(/<text:line-break\s*\/>/g, '\n')
          .replace(/<[^>]+>/g, ''),
      ),
    )
    .join('\n');
}

/**
 * The results sheet of a document LibreOffice saved as .fods: for each row, the first cell's value and the second
 * cell's text, the result's kind. A number is the sum of its two saved parts, the third and fourth cells, since
 * office:value has only 15 significant digits.
 */
export function resultsOf(xml: string): [string, string][] {
  const table = /<table:table table:name="results"[^>]*>(.*?)<\/table:table>/s.exec(xml)?.[1] ?? '';
  const rows: [string, string][] = [];
  for (const row of table.matchAll(/<table:table-row\b([^>]*)>(.*?)<\/table:table-row>/gs)) {
    const cells: { tag: string; inner: string }[] = [];
    for (const cell of row[2].matchAll(/<table:table-cell\b([^>]*?)(?:\/>|>(.*?)<\/table:table-cell>)/gs)) {
      const repeat = Number(attribute(cell[1], 'table:number-columns-repeated') ?? 1);
      for (let k = 0; k < Math.min(repeat, 4); k++) cells.push({ tag: cell[1], inner: cell[2] ?? '' });
    }
    const [a, b, hi, lo] = cells;
    const kind = b === undefined ? '' : (attribute(b.tag, 'office:string-value') ?? cellText(b.inner));
    let value = '';
    if (a !== undefined) {
      const type = attribute(a.tag, 'office:value-type');
      if (kind === 'n' || kind === 'b' || type === 'float' || type === 'percentage' || type === 'currency') {
        value = attribute(a.tag, 'office:value') ?? cellText(a.inner);
        const parts = [hi, lo].map((part) => Number(part === undefined ? NaN : attribute(part.tag, 'office:value')));
        if (
          kind === 'n' &&
          parts.every(Number.isFinite) &&
          Math.abs(parts[0] + parts[1] - Number(value)) <= 1e-14 * Math.abs(Number(value))
        ) {
          value = String(parts[0] + parts[1]);
        }
      } else if (kind === 'e') value = cellText(a.inner);
      else value = attribute(a.tag, 'office:string-value') ?? cellText(a.inner);
    }
    const repeat = Number(attribute(row[1], 'table:number-rows-repeated') ?? 1);
    for (let k = 0; k < Math.min(repeat, 100_000); k++) rows.push([value, kind]);
  }
  return rows;
}

/**
 * A value as LibreOffice saved it, with the kind the results sheet gave it. Text stays text even when it looks
 * like a number (TEXT(5,"000") is "005"), and a truth value is read from its kind, since its cell shows a number.
 * Without a kind, a number, TRUE or FALSE, or text such as an error token.
 */
export function readValue(text: string, kind?: string): Expected {
  if (kind === 't' || kind === 'e') return text;
  if (kind === 'b') return text === 'TRUE' || (text !== 'FALSE' && Number(text) !== 0);
  if (kind === undefined && /^(TRUE|FALSE)$/.test(text)) return text === 'TRUE';
  const n = Number(text);
  return text.trim() !== '' && Number.isFinite(n) ? n : text;
}

/** The LibreOffice program: SOFFICE when set, else soffice on the path. */
export function sofficePath(): string {
  return process.env.SOFFICE ?? 'soffice';
}

/** LibreOffice's version line, or null when it cannot run. */
export function sofficeVersion(): string | null {
  try {
    return execFileSync(sofficePath(), ['--version'], { encoding: 'utf8', timeout: 60_000 }).trim();
  } catch {
    return null;
  }
}

/** The value of a case that kept LibreOffice busy past the time limit when computed alone. */
export const TIMEOUT = '#TIMEOUT';

/** How many cases one LibreOffice run computes, and how long it may take. */
export const CHUNK_SIZE = 25;
export const CHUNK_TIMEOUT_MS = 30_000;

/** Thrown by a run that LibreOffice did not finish in time. */
export class OracleTimeout extends Error {}

/**
 * Computes the cases in runs of `size`. When a run times out, each of its cases is computed alone: the slow one reads
 * TIMEOUT and the others still get their values. A run takes about a second, so this costs one time limit per slow
 * case, where halving the run would cost several.
 */
export function inRuns(
  cases: readonly OracleCase[],
  size: number,
  run: (part: readonly OracleCase[]) => Expected[],
): Expected[] {
  const alone = (c: OracleCase): Expected => {
    try {
      return run([c])[0];
    } catch (error) {
      if (error instanceof OracleTimeout) return TIMEOUT;
      throw error;
    }
  };
  const out: Expected[] = [];
  for (let i = 0; i < cases.length; i += size) {
    const part = cases.slice(i, i + size);
    try {
      out.push(...run(part));
    } catch (error) {
      if (!(error instanceof OracleTimeout)) throw error;
      out.push(...(part.length === 1 ? [TIMEOUT] : part.map(alone)));
    }
  }
  return out;
}

/** One LibreOffice run over a few cases, with the profile in `profile`. */
function runOnce(cases: readonly OracleCase[], layout: Layout, profile: string): Expected[] {
  const dir = mkdtempSync(join(tmpdir(), 'sheet-oracle-'));
  try {
    const input = join(dir, 'cases.fods');
    writeFileSync(input, fodsFor(cases, layout), 'utf8');
    try {
      execFileSync(
        sofficePath(),
        [
          '--headless',
          '--norestore',
          `-env:UserInstallation=${pathToFileURL(profile).href}`,
          '--convert-to',
          'fods',
          '--outdir',
          join(dir, 'out'),
          input,
        ],
        { stdio: 'pipe', timeout: CHUNK_TIMEOUT_MS },
      );
    } catch (error) {
      const e = error as { code?: string; signal?: string };
      if (e.code !== 'ETIMEDOUT' && e.signal !== 'SIGTERM') throw error;
      // soffice starts soffice.bin as a child, which outlives the killed parent; its command line names the profile.
      if (process.platform !== 'win32') {
        try {
          execFileSync('pkill', ['-KILL', '-f', profile], { stdio: 'ignore' });
        } catch {
          // Nothing was left running.
        }
      }
      throw new OracleTimeout(`LibreOffice took over ${CHUNK_TIMEOUT_MS / 1000} s on ${cases.length} cases.`);
    }
    const out = join(dir, 'out');
    const saved = readdirSync(out).find((name) => name.endsWith('.fods'));
    if (saved === undefined) throw new Error('LibreOffice wrote no .fods file.');
    const rows = resultsOf(readFileSync(join(out, saved), 'utf8'));
    return cases.map((_, i) => readValue(rows[i]?.[0] ?? '', rows[i]?.[1]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Computes every case with LibreOffice and returns the values in order. The runs share one profile, since making
 * one is most of a run's time; a run that timed out leaves its profile behind for a fresh one.
 */
export function runOracle(cases: readonly OracleCase[], layout: Layout = {}): Expected[] {
  const home = mkdtempSync(join(tmpdir(), 'sheet-oracle-profile-'));
  let profile = join(home, 'p0');
  try {
    return inRuns(cases, CHUNK_SIZE, (part) => {
      try {
        return runOnce(part, layout, profile);
      } catch (error) {
        if (error instanceof OracleTimeout) profile = join(home, `p${Date.now()}`);
        throw error;
      }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Whether a computed value matches the expected one, within the case's tolerance for numbers. */
export function same(expected: Expected | null | undefined, actual: Expected, tolerance = 0): boolean {
  // LibreOffice has no truth type: TRUE is 1 shown as TRUE, and an array formula's result loses that format.
  if (typeof expected === 'boolean' && (actual === 0 || actual === 1)) return expected === (actual === 1);
  if (typeof expected === 'number' && typeof actual === 'number') {
    const scale = Math.max(1, Math.abs(expected));
    return Math.abs(expected - actual) <= Math.max(tolerance, 1e-15 * scale);
  }
  return expected === actual;
}

/** The calc-oracle cases whose value changed, as messages. */
export function changes(fixture: Fixture, values: readonly Expected[]): string[] {
  const out: string[] = [];
  casesOf(fixture).forEach((c, i) => {
    if (!checked(c)) return;
    const committed = committedOf(c);
    if (!same(committed, values[i], c.tolerance)) {
      out.push(`${c.formula}: committed ${JSON.stringify(committed)}, LibreOffice ${JSON.stringify(values[i])}`);
    }
  });
  return out;
}

/** Whether a value is an error token, the engine's or LibreOffice's own (Err:502). */
function isError(v: Expected | null): boolean {
  return typeof v === 'string' && (/^#[A-Z0-9/]+[!?]?$|^#N\/A$/.test(v) || /^Err:\d+$/.test(v));
}

/** How a committed value and LibreOffice's compare, for the survey. */
export function verdict(c: OracleCase, value: Expected): string {
  const committed = committedOf(c);
  if (committed === null) return 'array';
  if (value === TIMEOUT) return 'timeout';
  if (same(committed, value, c.tolerance)) return 'agree';
  if (value === '#NAME?') return 'name';
  if (isError(committed) && isError(value)) return 'error-codes';
  if (typeof committed === 'number' && typeof value === 'number') return 'numeric';
  return 'value';
}

/** The layout a fixture's tests use. */
export function layoutOf(fixture: Fixture): Layout {
  return { home: fixture.home, data: fixture.data };
}

function main(args: string[]): number {
  const [path, mode] = args;
  if (path === undefined) {
    console.error('Usage: node tools/sheet-oracle/oracle.ts <fixture.json> [--write | --check | --survey]');
    return 2;
  }
  const version = sofficeVersion();
  if (version === null) {
    console.error(`LibreOffice did not run (${sofficePath()}). Install it, or set SOFFICE to its program.`);
    return 2;
  }
  const fixture = JSON.parse(readFileSync(path, 'utf8')) as Fixture;
  const cases = casesOf(fixture);
  const layout = layoutOf(fixture);
  if (mode === '--check') {
    // Only the checked cases go to LibreOffice: the others cannot change the verdict.
    const owned = cases.filter(checked);
    const changed = owned.length === 0 ? [] : changes({ cases: owned }, runOracle(owned, layout));
    for (const line of changed) console.error(line);
    console.log(`${cases.length} cases, ${owned.length} checked, ${changed.length} changed, ${version}`);
    return changed.length === 0 ? 0 : 1;
  }
  const values = runOracle(cases, layout);
  if (mode === '--survey') {
    const name = basename(path);
    cases.forEach((c, i) => {
      const line = { fixture: name, id: i, formula: c.formula, committed: committedOf(c), libreoffice: values[i] };
      console.log(`SURVEY ${JSON.stringify({ ...line, verdict: verdict(c, values[i]), source: c.source })}`);
    });
    return 0;
  }
  if (mode === '--write') {
    fixture.cases.forEach((c, i) => {
      if (Array.isArray(c) || !checked(c)) return;
      const key = c.expected === undefined && c.expect !== undefined ? 'expect' : 'expected';
      c[key] = inFormOf(c[key], values[i]);
    });
    fixture.oracle = { version };
    writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
  }
  cases.forEach((c, i) => console.log(`${c.formula}\t${JSON.stringify(values[i])}`));
  return 0;
}

// Runs only as a program, not when a test imports it.
if (process.argv[1]?.endsWith('oracle.ts')) {
  process.exitCode = main(process.argv.slice(2));
}
