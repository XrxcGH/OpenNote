// Temporary diagnostic (removed before merge): computes every case of every function fixture with LibreOffice and
// compares it with the committed value, whatever its source. Informational only.
import { readFileSync, readdirSync } from 'node:fs';
import { casesOf, runOracle, same, type Expected, type Fixture } from './oracle.ts';

const dir = 'app/src/features/tables/fixtures/fn';
const isError = (v: unknown): boolean => typeof v === 'string' && /^(#|Err:)/.test(v);
for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
  const fixture = JSON.parse(readFileSync(`${dir}/${file}`, 'utf8')) as Fixture & { data?: unknown };
  const cases = casesOf(fixture);
  let values: Expected[];
  try {
    values = runOracle(cases);
  } catch (error) {
    console.log(`FIXTURE ${file} failed: ${String(error)}`);
    continue;
  }
  const kinds: Record<string, number> = {};
  cases.forEach((c, i) => {
    const raw = c as unknown as { expected?: unknown; expect?: unknown };
    const want = raw.expected ?? raw.expect;
    const got = values[i];
    let kind = 'match';
    if (typeof want === 'object' || want === undefined) kind = 'unplain';
    else if (!same(want, got, c.tolerance ?? 1e-9 * Math.max(1, Math.abs(Number(want)) || 1))) {
      if (isError(want) && isError(got)) kind = 'err-err';
      else if (got === '#NAME?') kind = 'lo-name';
      else if (typeof want === 'number' && typeof got === 'number') kind = 'num-num';
      else kind = 'other';
    }
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    if (kind !== 'match' && kind !== 'unplain' && kind !== 'lo-name') {
      console.log(`DIFF\t${file}\t${kind}\t${c.formula}\t${JSON.stringify(c.cells ?? {})}\t${JSON.stringify(want)}\t${JSON.stringify(got)}`);
    }
  });
  console.log(`FIXTURE ${file} ${cases.length} cases data=${fixture.data !== undefined} ${JSON.stringify(kinds)}`);
}
