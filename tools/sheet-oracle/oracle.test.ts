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
  fileForm,
  fodsFor,
  MSOXL_NAMESPACE,
  parseCsv,
  readValue,
  runOracle,
  same,
  sofficeVersion,
  type Fixture,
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
    { formula: '1/0', expected: undefined, source: '' },
  ]);
  assert.deepEqual(changes(rows, [9, 9]), []);
});

test('reads cell names, CSV fields, and values', () => {
  assert.deepEqual(cellIndex('ZZ1'), { col: 701, row: 0 });
  assert.deepEqual(cellIndex('b3'), { col: 1, row: 2 });
  assert.deepEqual(parseCsv('1,"a,""b"""\r\n2,\n'), [
    ['1', 'a,"b"'],
    ['2', ''],
  ]);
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

const required = process.env.SHEET_ORACLE_REQUIRED === '1';
const absent = sofficeVersion() === null;

test(
  'reproduces the committed values of the sample fixture',
  { skip: absent && !required && 'soffice is absent' },
  () => {
    assert.ok(!absent, 'LibreOffice is required here but did not run.');
    const values = runOracle(sample.cases);
    // The sample cases are worked by hand until a LibreOffice run records its version, so all of them are checked.
    const all = { ...sample, cases: sample.cases.map((c) => ({ ...c, source: 'calc-oracle' })) };
    assert.deepEqual(changes(all, values), []);
  },
);
