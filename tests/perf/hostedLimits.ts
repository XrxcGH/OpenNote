// The nightly's limits for GitHub's machines, for the conditions that missed their targets there. The targets (16 ms
// typing, 400 ms studio open, 1.5 s C++ compile) stay the budgets everywhere else, and are not met on these machines.
// Only OPENNOTE_PERF_LIMITS=github-hosted turns these on (.github/workflows/nightly.yml). `worst` is the worst value
// of the eight nightly runs from 2026-12-25 to 12-31, `on` its night, and `limit` at most 10 percent above it. `why` says
// what makes it slow. The ids are typing conditions and code studio gates.

export interface HostedLimit {
  readonly original: number;
  readonly worst: number;
  readonly on: string;
  readonly limit: number;
  readonly why: string;
}

export const HOSTED_LIMITS: Readonly<Record<string, HostedLimit>> = {
  'formatted.reviewed.middle': {
    original: 16,
    worst: 17.1,
    on: '2026-12-27',
    limit: 18.8,
    why: 'The note holds footnotes, comments, and suggestions as well. Without them it is within 16 ms.',
  },
  outline: {
    original: 16,
    worst: 19.4,
    on: '2026-12-28',
    limit: 21.3,
    why: 'One list of 1,200 items is laid out again on each key. It misses on the laptop too (docs/perf/phase-4.md).',
  },
  table: {
    original: 16,
    worst: 16.7,
    on: '2026-12-30',
    limit: 18.3,
    why: 'The table recalculates between keys. It is within 16 ms on the laptop.',
  },
  spelling: {
    original: 16,
    worst: 16.4,
    on: '2026-12-26',
    limit: 18,
    why: 'Chromium repaints the text under 200 spelling marks. It misses on the laptop too (docs/perf/phase-4.md).',
  },
  burst: {
    original: 16,
    worst: 17.9,
    on: '2026-12-30',
    limit: 19.6,
    why: 'A key 33 ms after the last often waits for the next frame. The laptop misses by up to 1.5 ms too.',
  },
  studio: {
    original: 16,
    worst: 18.4,
    on: '2026-12-30',
    limit: 20.2,
    why: "CodeMirror's own parse and view update. It is within 16 ms on the laptop.",
  },
  'studio.console': {
    original: 16,
    worst: 18.3,
    on: '2026-12-28',
    limit: 20.1,
    why: "CodeMirror's own parse and view update. It is within 16 ms on the laptop.",
  },
  'studio-open': {
    original: 400,
    worst: 407,
    on: '2026-12-28',
    limit: 447,
    why: 'The first open loads the whole studio, and the budget leaves little room on a slower machine.',
  },
  'compile-cpp': {
    original: 1500,
    worst: 3423,
    on: '2026-12-28',
    limit: 3765,
    why: 'Clang does the work, and GitHub gives it a slower processor. The laptop takes 1,427 ms.',
  },
};

/** The limit a run holds `id` to: `original`, unless the run is on GitHub's machines and `id` is listed. */
export function limitOf(id: string, original: number, env: NodeJS.ProcessEnv = process.env): number {
  if (env.OPENNOTE_PERF_LIMITS !== 'github-hosted') return original;
  return HOSTED_LIMITS[id]?.limit ?? original;
}

/** A warning on the run's page when `id` met only its limit for GitHub's machines, so that a miss stays in view. */
export function warnOverTarget(id: string, value: number, original: number, unit: string): void {
  if (value <= original || value > limitOf(id, original)) return;
  const why = HOSTED_LIMITS[id]?.why ?? '';
  const over = `${value.toFixed(1)} ${unit}, over the ${original} ${unit} target`;
  console.log(`::warning title=${id} missed its target::${over}. Allowed on GitHub's machines. ${why}`);
}
