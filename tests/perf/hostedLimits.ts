// The nightly's limits for GitHub's machines, for the conditions that missed their targets there. The targets (16 ms
// typing, 400 ms studio open, 1.5 s C++ compile) stay the budgets everywhere else, and are not met on these machines.
// Only OPENNOTE_PERF_LIMITS=github-hosted turns these on (.github/workflows/nightly.yml). `worst` is the worst value
// of the seven nightly runs of 2026-12-25 to 12-31, `on` its night, and `limit` at most 10 percent above it. The ids
// are typing conditions and code studio gates.

export interface HostedLimit {
  readonly original: number;
  readonly worst: number;
  readonly on: string;
  readonly limit: number;
}

export const HOSTED_LIMITS: Readonly<Record<string, HostedLimit>> = {
  'formatted.reviewed.middle': { original: 16, worst: 17.1, on: '2026-12-27', limit: 18.8 },
  outline: { original: 16, worst: 19.4, on: '2026-12-28', limit: 21.3 },
  table: { original: 16, worst: 16.7, on: '2026-12-30', limit: 18.3 },
  spelling: { original: 16, worst: 16.4, on: '2026-12-26', limit: 18 },
  burst: { original: 16, worst: 17.9, on: '2026-12-30', limit: 19.6 },
  studio: { original: 16, worst: 18.1, on: '2026-12-25', limit: 19.9 },
  'studio.console': { original: 16, worst: 18.3, on: '2026-12-28', limit: 20.1 },
  'studio-open': { original: 400, worst: 407, on: '2026-12-28', limit: 447 },
  'compile-cpp': { original: 1500, worst: 3423, on: '2026-12-28', limit: 3765 },
};

/** The limit a run holds `id` to: `original`, unless the run is on GitHub's machines and `id` is listed. */
export function limitOf(id: string, original: number, env: NodeJS.ProcessEnv = process.env): number {
  if (env.OPENNOTE_PERF_LIMITS !== 'github-hosted') return original;
  return HOSTED_LIMITS[id]?.limit ?? original;
}
