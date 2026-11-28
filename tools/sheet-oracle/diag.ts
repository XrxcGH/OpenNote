// Temporary diagnostic of the Err:510 answers (removed before merge). Writes the sample cases in several formula
// forms, converts each with LibreOffice, and prints the .fods and the CSV.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fodsFor, type OracleCase } from './oracle.ts';

const cases: OracleCase[] = [
  { formula: '=2^3^2', source: 'hand' },
  { formula: '=SUM(A1:A2)/4', cells: { A1: 3, A2: 7 }, source: 'hand' },
  { formula: '=1+1', source: 'hand' },
  { formula: '=SUMIF(A1:A4,">2")', cells: { A1: 1, A2: 2, A3: 3, A4: 4 }, source: 'hand' },
  { formula: '=CEILING.MATH(-4.5)', source: 'hand' },
  { formula: '=IFS(1>2,"a",TRUE,"b")', source: 'hand' },
  { formula: '=XLOOKUP(2,{1,2,3},{"a","b","c"})', source: 'hand' },
];

const NS = ' xmlns:msoxl="http://schemas.microsoft.com/office/excel/formula"';
const base = fodsFor(cases);
const variants: Record<string, string> = {
  v0_current: base,
  v1_declared: base.replace(' office:version=', `${NS} office:version=`),
  v2_declared_quoted: base
    .replace(' office:version=', `${NS} office:version=`)
    .replace(/msoxl:=(c\d+)!ZZ1/g, "msoxl:='$1'!ZZ1"),
  v3_of_results_only: base.replace(/msoxl:=(c\d+)!ZZ1/g, 'of:=[$$$1.ZZ1]').replace(/msoxl:/g, 'of:'),
  v4_bare: base.replace(/msoxl:=/g, '='),
};

console.log(execFileSync('soffice', ['--version'], { encoding: 'utf8' }));
const filter = 'csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,false,false,false';
for (const [name, xml] of Object.entries(variants)) {
  const dir = mkdtempSync(join(tmpdir(), `diag-${name}-`));
  const input = join(dir, `${name}.fods`);
  writeFileSync(input, xml, 'utf8');
  console.log(`===== ${name} fods formulas`);
  for (const m of xml.matchAll(/table:formula="[^"]*"/g)) console.log(m[0]);
  try {
    execFileSync(
      'soffice',
      ['--headless', '--norestore', `-env:UserInstallation=${pathToFileURL(join(dir, 'p')).href}`, '--convert-to', filter, '--outdir', dir, input],
      { stdio: 'pipe', timeout: 300_000 },
    );
  } catch (error) {
    console.log(`soffice failed: ${String(error)}`);
  }
  const csv = readdirSync(dir).find((f) => f.endsWith('.csv'));
  console.log(`===== ${name} csv`);
  console.log(csv ? JSON.stringify(readFileSync(join(dir, csv), 'utf8')) : 'no csv');
  // Also save as .fods to see how LibreOffice stored the formulas it read.
  try {
    execFileSync(
      'soffice',
      ['--headless', '--norestore', `-env:UserInstallation=${pathToFileURL(join(dir, 'p')).href}`, '--convert-to', 'fods', '--outdir', join(dir, 'out'), input],
      { stdio: 'pipe', timeout: 300_000 },
    );
    const out = readFileSync(join(dir, 'out', `${name}.fods`), 'utf8');
    console.log(`===== ${name} round trip formulas`);
    for (const m of out.matchAll(/table:formula="[^"]*"/g)) console.log(m[0]);
  } catch (error) {
    console.log(`round trip failed: ${String(error)}`);
  }
}
