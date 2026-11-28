// Tests of the LibreOffice oracle. The first ones need nothing installed. The last one runs LibreOffice on the
// sample fixture and must reproduce its committed values; it is skipped when soffice is absent, and the
// nightly job installs LibreOffice and sets SHEET_ORACLE_REQUIRED, so there it fails instead.
// Run: node --test tools/sheet-oracle/oracle.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  casesOf,
  cellIndex,
  changes,
  committedOf,
  fileForm,
  fodsFor,
  inFormOf,
  inRuns,
  MSOXL_NAMESPACE,
  OracleTimeout,
  readValue,
  resultsOf,
  runOracle,
  same,
  sofficeVersion,
  TIMEOUT,
  typedInput,
  verdict,
  type Expected,
  type Fixture,
  type OracleCase,
} from './oracle.ts';

const sample = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'sample.json'), 'utf8')) as Fixture;

test('writes one sheet per case and a results sheet first', () => {
  const xml = fodsFor(sample.cases);
  assert.ok(xml.indexOf('table:name="results"') < xml.indexOf('table:name="c1"'));
  assert.ok(xml.includes(`table:formula="msoxl:='c1'!ZZ1"`));
  assert.match(xml, /table:formula="msoxl:=2\^3\^2"/);
  assert.match(xml, /table:formula="msoxl:=SUM\(A1:A2\)\/4"/);
  assert.match(xml, /office:value-type="float" office:value="7"/);
  assert.match(fodsFor([{ formula: '="a<b"&"&"', source: 'hand' }]), /msoxl:=&quot;a&lt;b&quot;&amp;&quot;&amp;&quot;/);
});

// LibreOffice answered Err:510 for every case while the document did not declare the msoxl prefix. It then reads the
// whole value, prefix included, as OpenFormula. Its own round trip wrote of:=msoxl:=2^3^2.
test('declares every formula namespace prefix it writes as Excel formula grammar', () => {
  const xml = fodsFor(sample.cases);
  const root = /<office:document [^>]*>/.exec(xml)?.[0] ?? '';
  const prefixes = new Set(Array.from(xml.matchAll(/table:formula="([A-Za-z]+):/g), (m) => m[1]));
  assert.deepEqual([...prefixes], ['msoxl']);
  assert.ok(root.includes(`xmlns:msoxl="${MSOXL_NAMESPACE}"`), root);
  assert.equal(MSOXL_NAMESPACE, 'http://schemas.microsoft.com/office/excel/formula');
  assert.ok(xml.includes('table:formula="msoxl:=2^3^2"'));
  assert.ok(xml.includes('table:formula="msoxl:=SUM(A1:A2)/4"'));
});

test("sets Excel's comparison rules before the first sheet", () => {
  const xml = fodsFor(sample.cases);
  const settings = /<table:calculation-settings [^>]*\/>/.exec(xml)?.[0] ?? '';
  for (const rule of ['case-sensitive="false"', 'use-wildcards="true"', 'use-regular-expressions="false"']) {
    assert.ok(settings.includes(`table:${rule}`), rule);
  }
  assert.ok(xml.indexOf(settings) < xml.indexOf('<table:table '));
});

// Without the prefix, LibreOffice's Excel grammar does not know a newer function and answers #NAME?.
test('writes newer functions in Excel file form, with their prefixes', () => {
  assert.equal(fileForm('=CEILING.MATH(-4.5)'), '=_xlfn.CEILING.MATH(-4.5)');
  assert.equal(
    fileForm('=IFS(A1>2,"IFS(x",TRUE,XLOOKUP(1,{1},{2}))'),
    '=_xlfn.IFS(A1>2,"IFS(x",TRUE,_xlfn.XLOOKUP(1,{1},{2}))',
  );
  assert.equal(fileForm('=sort(A1:A3)+SUM(1)'), '=_xlfn._xlws.sort(A1:A3)+SUM(1)');
  assert.equal(fileForm("='IFS(1'!A1+_xlfn.IFS(1,2)+T[IFS]"), "='IFS(1'!A1+_xlfn.IFS(1,2)+T[IFS]");
  assert.equal(fileForm('="a""IFS(""b"&IFS(1,2)'), '="a""IFS(""b"&_xlfn.IFS(1,2)');
  assert.match(fodsFor([{ formula: '=XOR(TRUE)', source: 'hand' }]), /msoxl:=_xlfn\.XOR\(TRUE\)/);
});

test('reads a fixture whose cases are rows', () => {
  const rows: Fixture = {
    columns: ['formula', 'result'],
    cases: [
      ['LEN("ab")', 2],
      ['1/0', { error: 'DIV0' }],
    ],
  };
  assert.deepEqual(casesOf(rows), [
    { formula: 'LEN("ab")', expected: 2, source: '' },
    { formula: '1/0', expected: { error: 'DIV0' }, source: '' },
  ]);
  assert.deepEqual(changes(rows, [9, 9]), []);
});

// LibreOffice writes a number with 15 significant digits, in a CSV export and in office:value alike, so STDEV.S(1,3)
// read back as 1.4142135623731 and differed from the committed 1.4142135623730951. The results sheet now also saves
// the number rounded to 15 digits and the exact remainder, and their sum has every digit.
test('reads the results sheet of the saved document, with every digit', () => {
  const xml = [
    '<table:table table:name="results" table:style-name="ta1"><table:table-column table:number-columns-repeated="4"/>',
    '<table:table-row table:style-name="ro1"><table:table-cell table:style-name="ce1" table:formula="of:=1"',
    ' office:value-type="float" office:value="1.4142135623731" calcext:value-type="float"><text:p>1.41</text:p>',
    '</table:table-cell><table:table-cell office:value-type="string" office:string-value="n"><text:p>n</text:p>',
    '</table:table-cell><table:table-cell office:value-type="float" office:value="1.4142135623731"/>',
    '<table:table-cell office:value-type="float" office:value="-4.88498130835069E-15"/></table:table-row>',
    '<table:table-row><table:table-cell office:value-type="float" office:value="2.5"/>',
    '<table:table-cell office:string-value="n"/><table:table-cell office:value-type="float" office:value="2.5"',
    ' table:number-columns-repeated="1"/><table:table-cell office:value-type="float" office:value="0"/></table:table-row>',
    '<table:table-row><table:table-cell office:value-type="string" office:string-value="a &amp; b"',
    ' calcext:value-type="string"><text:p>a<text:s text:c="2"/>&amp; b</text:p></table:table-cell>',
    '<table:table-cell><text:p>t</text:p></table:table-cell></table:table-row>',
    '<table:table-row><table:table-cell office:value-type="string" office:string-value="" calcext:value-type="error">',
    '<text:p>Err:502</text:p></table:table-cell><table:table-cell office:value-type="string"',
    ' office:string-value="e"><text:p>e</text:p></table:table-cell></table:table-row>',
    '<table:table-row><table:table-cell office:value-type="string"><text:p>x<text:tab/>y</text:p></table:table-cell>',
    '<table:table-cell office:value-type="string" office:string-value="t"/></table:table-row>',
    '</table:table><table:table table:name="c1"><table:table-row><table:table-cell/></table:table-row></table:table>',
  ].join('');
  assert.deepEqual(resultsOf(xml), [
    ['1.4142135623730951', 'n'],
    ['2.5', 'n'],
    ['a & b', 't'],
    ['Err:502', 'e'],
    ['x\ty', 't'],
  ]);
  assert.equal(readValue('1.4142135623730951', 'n'), 1.4142135623730951);
});

// An array formula's TRUE comes back as 1: LibreOffice keeps truth values as numbers shown as TRUE or FALSE.
test('reads 1 and 0 as truth values only where a truth value is committed', () => {
  assert.ok(same(true, 1));
  assert.ok(same(false, 0));
  assert.ok(!same(true, 0));
  assert.ok(!same(true, 2));
  assert.ok(!same(true, 'TRUE'));
  assert.ok(!same(1, true));
});

test('reads cell names and values', () => {
  assert.deepEqual(cellIndex('ZZ1'), { col: 701, row: 0 });
  assert.deepEqual(cellIndex('b3'), { col: 1, row: 2 });
  assert.equal(readValue('2.5'), 2.5);
  assert.equal(readValue('TRUE'), true);
  assert.equal(readValue('#DIV/0!'), '#DIV/0!');
  assert.equal(readValue(''), '');
});

test('reports only changed calc-oracle values', () => {
  const fixture: Fixture = {
    cases: [
      { formula: '=1', expected: 1, source: 'calc-oracle' },
      { formula: '=2', expected: 2, source: 'excel-doc' },
      { formula: '=3', expected: 3, source: 'calc-oracle', 'oracle-differs': true },
      { formula: '=0.1+0.2', expected: 0.3, source: 'calc-oracle' },
    ],
  };
  assert.deepEqual(changes(fixture, [1, 9, 9, 0.30000000000000004]), []);
  assert.deepEqual(changes(fixture, [5, 2, 3, 0.3]), ['=1: committed 1, LibreOffice 5']);
  assert.ok(same(1, 1.05, 0.1));
  assert.ok(!same('1', 1));
});

// The engine's tests type every input as a user would, so lookup.json's "1" is a number and stats.json's "=1/0" a
// formula. The oracle wrote both as text, and LibreOffice looked up the text "1" and summed nothing.
test('types a text input as a user types it', () => {
  assert.equal(typedInput('7'), 7);
  assert.equal(typedInput('-2.5E3'), -2500);
  assert.equal(typedInput('true'), true);
  assert.deepEqual(typedInput('=1/0'), { formula: '=1/0' });
  assert.equal(typedInput('pear'), 'pear');
  assert.equal(typedInput('1 2'), '1 2');
  assert.equal(typedInput(''), undefined);
  assert.equal(typedInput(3), 3);
  const xml = fodsFor([{ formula: '=SUM(A1:A2)', cells: { A1: '1', A2: '=1+2', A3: 'x' }, source: 'hand' }]);
  assert.match(xml, /office:value-type="float" office:value="1"/);
  assert.match(xml, /table:formula="msoxl:=1\+2"/);
  assert.match(xml, /office:value-type="string"><text:p>x</);
});

// COLUMN() saw the result cell ZZ1 and gave 702 for lookup.json's 6, and logicInfo.json's data rows were left out.
test("puts a case's formula in the fixture's home cell or its own, over the shared data rows", () => {
  const layout = { home: 'F1', data: [['1', '', 'x']] };
  const xml = fodsFor(
    [
      { formula: '=COLUMN()', source: 'hand' },
      { formula: '=ROW()', at: 'D4', source: 'hand' },
    ],
    layout,
  );
  assert.ok(xml.includes(`table:formula="msoxl:='c1'!F1"`));
  assert.ok(xml.includes(`table:formula="msoxl:='c2'!D4"`));
  const c1 = /<table:table table:name="c1">.*?<\/table:table>/s.exec(xml)?.[0] ?? '';
  const first = /<table:table-row>(.*?)<\/table:table-row>/.exec(c1)?.[1] ?? '';
  const cells = first.match(/<table:table-cell[^>]*?(\/>|>.*?<\/table:table-cell>)/g) ?? [];
  assert.equal(cells.length, 6);
  assert.match(cells[0], /office:value="1"/);
  assert.equal(cells[1], '<table:table-cell/>');
  assert.match(cells[2], /<text:p>x</);
  assert.match(cells[5], /msoxl:=COLUMN\(\)/);
  // Excel evaluates every formula as an array, so the case's formula is a one-cell array formula.
  assert.match(cells[5], /table:number-matrix-columns-spanned="1" table:number-matrix-rows-spanned="1"/);
  assert.match(fodsFor([{ formula: '=1', source: 'hand' }]), /'c1'!ZZ1/);
});

// The CSV wrote DATE(2024,14,1) as 02/01/2025 and TEXT(5,"000") came back as the number 5.
test('reads results through a fixed number format, with the kind of each result beside it', () => {
  const xml = fodsFor([{ formula: '=DATE(2024,14,1)', source: 'hand' }]);
  assert.match(xml, /<number:number-style style:name="N0">/);
  assert.match(xml, /style:data-style-name="N0"/);
  assert.ok(xml.includes(`<table:table-cell table:style-name="ce1" table:formula="msoxl:='c1'!ZZ1"/>`));
  assert.ok(xml.includes('ISERROR(&apos;c1&apos;!ZZ1)') || xml.includes("ISERROR('c1'!ZZ1)"));
  assert.ok(xml.indexOf('<office:automatic-styles>') < xml.indexOf('<office:body>'));
  assert.equal(readValue('005', 't'), '005');
  assert.equal(readValue('TRUE', 't'), 'TRUE');
  assert.equal(readValue('1', 'b'), true);
  assert.equal(readValue('0', 'b'), false);
  assert.equal(readValue('45689', 'n'), 45689);
  assert.equal(readValue('Err:502', 'e'), 'Err:502');
});

// Six finance.json formulas keep LibreOffice busy for minutes; the whole fixture timed out at 300 s with no value.
test('computes each case of a run that times out alone', () => {
  const cases: OracleCase[] = Array.from({ length: 7 }, (_, i) => ({ formula: `=${i}`, source: 'hand' }));
  const runs: number[] = [];
  const values = inRuns(cases, 4, (part) => {
    runs.push(part.length);
    if (part.some((c) => c.formula === '=5')) throw new OracleTimeout('slow');
    return part.map((c) => Number(c.formula.slice(1)));
  });
  assert.deepEqual(values, [0, 1, 2, 3, 4, TIMEOUT, 6]);
  assert.deepEqual(runs, [4, 3, 1, 1, 1]);
  assert.throws(
    () =>
      inRuns(cases, 4, () => {
        throw new Error('broken');
      }),
    /broken/,
  );
});

test('reads committed values in every fixture form and writes them back in it', () => {
  assert.equal(committedOf({ formula: '=1', expected: { error: 'NA' }, source: 'hand' }), '#N/A');
  assert.equal(committedOf({ formula: '=1', expect: { error: '#DIV/0!' }, source: 'hand' }), '#DIV/0!');
  assert.equal(committedOf({ formula: '=1', expected: '#NUM!', source: 'hand' }), '#NUM!');
  assert.equal(committedOf({ formula: '=1', expected: [[1, 2]], source: 'hand' }), null);
  assert.equal(committedOf({ formula: '=1', expected: { array: [[1]] }, source: 'hand' }), null);
  assert.deepEqual(inFormOf({ error: 'NA' }, '#N/A'), { error: 'NA' });
  assert.deepEqual(inFormOf({ error: '#N/A' }, '#VALUE!'), { error: '#VALUE!' });
  assert.equal(inFormOf('#N/A', '#N/A'), '#N/A');
  assert.equal(inFormOf({ error: 'NA' }, 3), 3);
  const fixture: Fixture = {
    columns: ['formula', 'result', 'source'],
    cases: [
      ['1/0', { error: 'DIV0' }, 'calc-oracle'],
      { formula: '=NA()', expect: { error: '#N/A' }, source: 'calc-oracle' },
    ],
  };
  assert.deepEqual(changes(fixture, ['#DIV/0!', '#N/A']), []);
  assert.deepEqual(changes(fixture, ['Err:502', '#N/A']), ['1/0: committed "#DIV/0!", LibreOffice "Err:502"']);
  const flagged: OracleCase = { formula: '=1', expected: 1, source: 'calc-oracle', 'oracle-differs': 'Excel: 1.' };
  assert.deepEqual(changes({ cases: [flagged] }, [2]), []);
});

test('sorts survey results by kind of difference', () => {
  const c = (expected: unknown): OracleCase => ({ formula: '=1', expected, source: 'hand' });
  const cases: [OracleCase, Expected, string][] = [
    [c(2), 2, 'agree'],
    [c(2), 3, 'numeric'],
    [c('#NUM!'), 'Err:502', 'error-codes'],
    [c(2), '#NAME?', 'name'],
    [c('2'), 2, 'value'],
    [c([[1]]), 1, 'array'],
    [c(1), TIMEOUT, 'timeout'],
  ];
  for (const [k, value, want] of cases) assert.equal(verdict(k, value), want);
});

const required = process.env.SHEET_ORACLE_REQUIRED === '1';
const absent = sofficeVersion() === null;

test(
  'reproduces the committed values of the sample fixture',
  { skip: absent && !required && 'soffice is absent' },
  () => {
    assert.ok(!absent, 'LibreOffice is required here but did not run.');
    const values = runOracle(casesOf(sample));
    // The sample cases are worked by hand until a LibreOffice run records its version, so all of them are checked.
    const all = { ...sample, cases: sample.cases.map((c) => ({ ...c, source: 'calc-oracle' })) };
    assert.deepEqual(changes(all, values), []);
  },
);
