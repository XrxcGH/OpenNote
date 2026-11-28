// What the NVDA specs share for reading the spoken log. No Playwright and no NVDA code, so a plain Node test can check
// it. NVDA speaks a little after a key and the CI runner is slow, so a spec waits for the phrases instead of reading
// the log once after a fixed pause.

/** True when every phrase is in the log, each after the one before it. */
export function heardInOrder(log: string, phrases: readonly RegExp[]): boolean {
  let from = 0;
  for (const phrase of phrases) {
    const at = log.slice(from).search(phrase);
    if (at < 0) return false;
    from += at + 1;
  }
  return true;
}

export interface Listener {
  spokenPhraseLog(): Promise<string[]>;
}

/**
 * Reads the spoken log until it holds the phrases in order, or until `timeoutMs` passes. It returns the whole log
 * either way, so a failing spec can show what NVDA did say.
 */
export async function listenFor(
  nvda: Listener,
  phrases: readonly RegExp[],
  options: { timeoutMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<string> {
  const {
    timeoutMs = 10_000,
    pollMs = 250,
    sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options;
  let waited = 0;
  for (;;) {
    const log = (await nvda.spokenPhraseLog()).join('\n');
    if (heardInOrder(log, phrases) || waited >= timeoutMs) return log;
    await sleep(pollMs);
    waited += pollMs;
  }
}

export interface Presser extends Listener {
  press(key: string): Promise<void>;
}

/**
 * Presses a key and listens. If NVDA did not say the phrases, it presses the key again, up to `attempts` times.
 * NVDA says "totl selected" for the caret that F8 moves. On some runs that speech replaces the announcement that came
 * with it. A person would press the key again, as this does. The log holds everything NVDA said over all the presses.
 */
export async function pressUntilHeard(
  nvda: Presser,
  key: string,
  phrases: readonly RegExp[],
  options: { attempts?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<string> {
  const { attempts = 3, timeoutMs = 5000, sleep } = options;
  let log = '';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    await nvda.press(key);
    log = await listenFor(nvda, phrases, { timeoutMs, sleep });
    if (heardInOrder(log, phrases)) break;
  }
  return log;
}

/** The time, and a way to let it pass: real ones in a spec, a fake one in a test. */
export interface Clock {
  now(): number;
  wait(ms: number): Promise<void>;
}

export const REAL_CLOCK: Clock = {
  now: () => performance.now(),
  wait: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

/**
 * Waits until NVDA has said something, and returns the log. NVDA may not have built its view of the page when the
 * first item starts. Then it says nothing for the first keys, and a fixed pause can't know when it is ready.
 *
 * So the spec asks it to speak (`ask`, for example the report focus command) and reads the log until a phrase that
 * is not blank is in it. It asks again every `askEveryMs`, as the first ask may come before NVDA listens. Past
 * `timeoutMs` it fails and says that NVDA never spoke.
 */
export async function waitForSpeech(
  read: () => Promise<readonly string[]>,
  clock: Clock,
  timeoutMs: number,
  options: { ask?: () => Promise<unknown>; askEveryMs?: number; pollMs?: number } = {},
): Promise<string[]> {
  const { ask, askEveryMs = 5000, pollMs = 250 } = options;
  const start = clock.now();
  let asked = -Infinity;
  for (;;) {
    if (ask && clock.now() - asked >= askEveryMs) {
      asked = clock.now();
      await ask();
    }
    const log = [...(await read())];
    if (log.some((phrase) => phrase.trim() !== '')) return log;
    if (clock.now() - start >= timeoutMs)
      throw new Error(
        `NVDA never spoke: nothing but silence in ${timeoutMs} ms after it started (heard ${JSON.stringify(log)}).`,
      );
    await clock.wait(pollMs);
  }
}
