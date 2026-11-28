// A stand-in for the language model program, for the benchmark's own tests: it speaks the same line protocol, and
// an answer takes 20 ms plus 5 ms for each token asked, so the first token and the speed are known in advance.
import { spawn } from 'node:child_process';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const say = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

// --short: answers stop after one character; --early: a long answer stops at 70 characters; --hang: never answers;
// --answer-after-exit: ends on the first request, and its answer comes after its exit
const flags = new Set(process.argv.slice(2));

/** The answer's length in characters: three a token, as code averages. */
function answerLength(maxTokens: number): number {
  if (flags.has('--short')) return 1;
  if (flags.has('--early') && maxTokens > 1) return 70;
  return maxTokens * 3;
}

say({ kind: 'ready', runtime: 'fake' });
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line) as { op: string; id: number; maxTokens: number };
  if (request.op === 'quit') break;
  if (flags.has('--hang')) continue;
  if (flags.has('--answer-after-exit')) {
    // Ends at once, and leaves the answer to a program it starts that shares its output and writes a moment later:
    // the answer reaches the benchmark after this program's exit.
    const answer = JSON.stringify({ kind: 'done', id: request.id, text: 'x'.repeat(answerLength(request.maxTokens)) });
    const late = `setTimeout(() => process.stdout.write(${JSON.stringify(`${answer}\n`)}), 300)`;
    // Detached: on Windows a program's children are stopped when it exits, unless they are detached.
    spawn(process.execPath, ['-e', late], {
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: true,
      windowsHide: true,
    });
    process.exit(0);
  }
  await sleep(20 + 5 * request.maxTokens);
  say({ kind: 'done', id: request.id, text: 'x'.repeat(answerLength(request.maxTokens)) });
}
