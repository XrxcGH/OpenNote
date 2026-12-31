// Simplify and Solve for an equation written in LaTeX (Phase 10). Both run on the shared expression engine. Simplify
// tidies the expression, and gives a plain fraction when it has no letters in it. Solve finds the real values of the
// one letter that make an equation true, by looking for where its two sides meet, and says which it found. Neither
// pretends: what they cannot read or cannot find, they say so.
import {
  build,
  evaluateExact,
  findRoots,
  formatExpression,
  freeNames,
  simplify,
  tryParse,
  fractions,
} from '../../../core/expr';
import type { Node } from '../../../core/expr';
import * as matrices from '../../../core/matrix';
import type { Matrix } from '../../../core/matrix';
import { simplest } from '../calculus/algebra';
import { compileExpression } from '../grapher';
import { cancelQuotient } from './cancel';
import { parseProblem } from './parseProblem';
import { Unsupported, latexToText, treeToLatex } from './convert';

export type ActionResult =
  | { ok: true; latex: string }
  | { ok: false; reason: 'unsupported' | 'unchanged' | 'none' | 'letters' | 'identity' }
  | { ok: false; reason: 'unfinished' | 'unclosed' | 'emptySide'; near: string };

const CONSTANTS = new Set(['pi', 'e', 'tau', 'phi']);
const unsupported: ActionResult = { ok: false, reason: 'unsupported' };

/** The place of the first equals sign outside every bracket, or -1. LaTeX's own braces and \left( count as brackets. */
function topLevelEquals(latex: string): number {
  let depth = 0;
  for (let i = 0; i < latex.length; i += 1) {
    const c = latex[i];
    if (c === '\\') i += 1;
    else if (c === '{' || c === '(' || c === '[') depth += 1;
    else if (c === '}' || c === ')' || c === ']') depth -= 1;
    else if (c === '=' && depth === 0) return i;
  }
  return -1;
}

function parseOne(latex: string): Node | null {
  const parsed = tryParse(latexToText(latex));
  return parsed.ok ? parsed.value : null;
}

/** The two sides of an equation, or the whole expression with no right side. Null when it cannot be read. */
function parseLatex(latex: string): { left: Node; right: Node | null } | null {
  try {
    const at = topLevelEquals(latex);
    if (at < 0) {
      const left = parseOne(latex);
      return left && { left, right: null };
    }
    const [left, right] = [parseOne(latex.slice(0, at)), parseOne(latex.slice(at + 1))];
    return left && right && { left, right };
  } catch (error) {
    if (error instanceof Unsupported) return null;
    throw error;
  }
}

const letters = (...nodes: Node[]): string[] => [
  ...new Set(nodes.flatMap((node) => freeNames(node)).filter((name) => !CONSTANTS.has(name))),
];

function fractionLatex(value: fractions.Rational): string {
  const negative = fractions.sign(value) < 0;
  const magnitude = fractions.abs(value);
  const text = fractions.isInteger(magnitude)
    ? String(magnitude.n)
    : `\\frac{${String(magnitude.n)}}{${String(magnitude.d)}}`;
  return negative ? `-${text}` : text;
}

/** A constant expression as an exact fraction (or a rounded number when it is not rational), or null. */
function constantLatex(node: Node): string | null {
  try {
    const value = evaluateExact(node, { name: () => undefined });
    if (value.exact) return fractionLatex(value.value);
    return Number.isFinite(value.value) ? String(Number(value.value.toPrecision(10))) : null;
  } catch {
    return null;
  }
}

/** The shortest of the engine's simplification, the multiplied-out form, and the form with a common factor canceled. */
function best(node: Node): string {
  const options = [treeToLatex(simplify(node))];
  const names = letters(node);
  try {
    const canceled = names.length === 1 ? cancelQuotient(node, names[0]) : null;
    options.push(treeToLatex(simplest(canceled ?? node)));
  } catch {
    // An expression too large to multiply out keeps the engine's form.
  }
  return options.reduce((shortest, next) => (next.length < shortest.length ? next : shortest));
}

/** Why an equation could not be read: what is missing when it is only unfinished, else "unsupported". */
function unreadable(latex: string): ActionResult {
  const problem = parseProblem(latex, topLevelEquals(latex));
  return problem ? { ok: false, ...problem } : unsupported;
}

export function simplifyLatex(latex: string): ActionResult {
  const sides = parseLatex(latex);
  if (!sides) return unreadable(latex);
  const one = (node: Node) => (letters(node).length === 0 ? (constantLatex(node) ?? best(node)) : best(node));
  const next = sides.right ? `${one(sides.left)} = ${one(sides.right)}` : one(sides.left);
  const compact = (text: string) => text.replace(/\s+/g, '');
  return compact(next) === compact(latex) ? { ok: false, reason: 'unchanged' } : { ok: true, latex: next };
}

/** A root as LaTeX: a whole number, a small fraction, or a number to six digits. */
function rootLatex(value: number): string {
  const rounded = Math.round(value);
  if (Math.abs(value - rounded) < 1e-7) return String(rounded === 0 ? 0 : rounded);
  for (let q = 2; q <= 12; q += 1) {
    const p = Math.round(value * q);
    if (Math.abs(value - p / q) < 1e-7) return `${p < 0 ? '-' : ''}\\frac{${Math.abs(p)}}{${q}}`;
  }
  return String(Number(value.toPrecision(6)));
}

/** The most solutions written after an equation; a periodic one has hundreds in range. */
const MOST_ROOTS = 10;
const SAMPLES = [-987.6, -12.3, -1.17, -0.43, 0.37, 1.23, 2.94, 17.9, 456.7];

/** The size of what a side adds up: a side that cancels to nearly zero is as rough as its terms are big. */
function sizeOf(node: Node): Node {
  if (node.type === 'binary') {
    if (node.op === '+' || node.op === '-') return build.add(sizeOf(node.left), sizeOf(node.right));
    if (node.op === '*') return build.mul(sizeOf(node.left), sizeOf(node.right));
    if (node.op === '/') return build.div(sizeOf(node.left), build.call('abs', node.right));
  }
  return build.call('abs', node);
}

/** True when the two sides agree wherever both have a value, at three or more of the sample points. */
function isIdentity(left: Node, right: Node, source: (node: Node) => string): boolean {
  const [l, r] = [compileExpression(source(left)), compileExpression(source(right))];
  const size = compileExpression(source(build.add(sizeOf(left), sizeOf(right))));
  if (!l.ok || !r.ok || !size.ok) return false;
  let agreed = 0;
  for (const x of SAMPLES) {
    const [a, b] = [l.expression.evaluate(x), r.expression.evaluate(x)];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (Math.abs(a - b) > 1e-9 * size.expression.evaluate(x)) return false;
    agreed += 1;
  }
  return agreed >= 3;
}

/** The equations of a system: rows of cases, aligned, or a list split by \\ or semicolons. Null for one equation. */
function equationsOf(latex: string): string[] | null {
  const inner = latex
    .replace(/\\begin\{(?:cases|aligned|align\*?|array)\}(?:\{[^}]*\})?/g, '')
    .replace(/\\end\{(?:cases|aligned|align\*?|array)\}/g, '')
    .replace(/&/g, '');
  const parts = inner
    .split(/\\\\|;/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  return parts.length > 1 ? parts : null;
}

/**
 * Solves a system of linear equations, such as x + y = 3 \\ x - y = 1, by elimination. Each equation must be linear
 * in the letters, and there must be as many equations as letters.
 */
function solveSystem(latex: string, equations: readonly string[]): ActionResult {
  const parsed = equations.map((one) => parseLatex(one));
  if (parsed.some((one) => one === null || one.right === null)) return unsupported;
  const sides = parsed as { left: Node; right: Node }[];
  const names = letters(...sides.flatMap((one) => [one.left, one.right]));
  if (names.length === 0 || names.length !== sides.length) return { ok: false, reason: 'letters' };
  const others = names.filter((name) => name !== 'x');
  const fns: ((values: Record<string, number>) => number)[] = [];
  for (const one of sides) {
    const compiled = compileExpression(`(${formatExpression(one.left)})-(${formatExpression(one.right)})`, {
      parameters: others,
    });
    if (!compiled.ok) return unsupported;
    fns.push((values: Record<string, number>) => compiled.expression.evaluate(values.x ?? 0, values));
  }
  const at = (values: Record<string, number>) => fns.map((f) => f(values));
  const zero = Object.fromEntries(names.map((name) => [name, 0]));
  const base = at(zero);
  const a: Matrix = names.map(() => []);
  names.forEach((name, j) => {
    const unit = at({ ...zero, [name]: 1 });
    unit.forEach((value, i) => (a[i][j] = value - base[i]));
  });
  const b: Matrix = base.map((value) => [-value]);
  // A system that is not linear gives a different gap at another point than its coefficients predict.
  const probe = Object.fromEntries(names.map((name, i) => [name, 1.7 + i * 0.9]));
  const predicted = a.map((row, i) => row.reduce((sum, c, j) => sum + c * probe[names[j]], base[i]));
  if (at(probe).some((value, i) => !(Math.abs(value - predicted[i]) < 1e-7 * (1 + Math.abs(value))))) {
    return unsupported;
  }
  const solved = matrices.solve(a, b);
  if (!solved.ok) return { ok: false, reason: 'none' };
  const answer = names.map((name, i) => `${name} = ${rootLatex(solved.value[i][0])}`).join(',\\ ');
  return { ok: true, latex: `${latex.trim()} \\quad\\Rightarrow\\quad ${answer}` };
}

const MATRIX = /^\s*(\\det\s*)?\\begin\{([pbv]?matrix)\}([\s\S]*?)\\end\{\2\}\s*(\^\s*\{?\s*(-1|T|\\top)\s*\}?)?\s*$/;

/** A matrix written in LaTeX, solved: its determinant and inverse, or what its power or \\det asks for. */
function solveMatrix(latex: string): ActionResult | null {
  const found = MATRIX.exec(latex);
  if (!found) return null;
  // Each entry is a number, or a constant expression such as \frac{1}{2} or \sqrt{2}.
  const entry = (cell: string): number => {
    const node = parseOne(cell.trim());
    if (!node || letters(node).length > 0) return NaN;
    try {
      const value = evaluateExact(node, { name: () => undefined });
      return value.exact ? Number(value.value.n) / Number(value.value.d) : value.value;
    } catch {
      return NaN;
    }
  };
  let m: Matrix;
  try {
    m = found[3]
      .split(/\\\\/)
      .map((row) => row.trim())
      .filter((row) => row !== '')
      .map((row) => row.split('&').map(entry));
  } catch (error) {
    if (error instanceof Unsupported) return unsupported;
    throw error;
  }
  if (m.length === 0 || m.some((row) => row.length !== m[0].length || row.some((v) => !Number.isFinite(v)))) {
    return unsupported;
  }
  const latexOf = (matrix: Matrix) =>
    `\\begin{pmatrix}${matrix.map((row) => row.map(rootLatex).join(' & ')).join(' \\\\ ')}\\end{pmatrix}`;
  const power = found[5];
  if (power === 'T' || power === '\\top')
    return { ok: true, latex: `${latex.trim()} = ${latexOf(matrices.transpose(m))}` };
  const det = matrices.determinant(m);
  if (found[1]) return det.ok ? { ok: true, latex: `${latex.trim()} = ${rootLatex(det.value)}` } : unsupported;
  const inverse = matrices.inverse(m);
  if (power === '-1')
    return inverse.ok
      ? { ok: true, latex: `${latex.trim()} = ${latexOf(inverse.value)}` }
      : { ok: false, reason: 'none' };
  if (!det.ok)
    return { ok: true, latex: `${latex.trim()} \\quad\\Rightarrow\\quad \\operatorname{rank} = ${matrices.rank(m)}` };
  const parts = [`\\det = ${rootLatex(det.value)}`];
  if (inverse.ok) parts.push(`\\text{inverse} = ${latexOf(inverse.value)}`);
  return { ok: true, latex: `${latex.trim()} \\quad\\Rightarrow\\quad ${parts.join(',\\ ')}` };
}

export function solveLatex(latex: string): ActionResult {
  const matrix = solveMatrix(latex);
  if (matrix) return matrix;
  const system = equationsOf(latex);
  if (system) return solveSystem(latex, system);
  const sides = parseLatex(latex);
  if (!sides) return unreadable(latex);
  const names = letters(sides.left, ...(sides.right ? [sides.right] : []));
  if (names.length !== 1) return { ok: false, reason: 'letters' };
  const [name] = names;
  const source = (node: Node) =>
    formatExpression(node).replace(new RegExp(`(?<![A-Za-z])${name}(?![A-Za-z])`, 'g'), 'x');
  const text = sides.right ? `(${source(sides.left)})-(${source(sides.right)})` : source(sides.left);
  const compiled = compileExpression(text);
  if (!compiled.ok) return unsupported;
  if (isIdentity(sides.left, sides.right ?? build.num(0), source)) return { ok: false, reason: 'identity' };
  const found = findRoots((x) => compiled.expression.evaluate(x));
  if (found.length === 0) return { ok: false, reason: 'none' };
  // The ones nearest zero are the ones worth writing.
  const shown = [...found]
    .sort((a, b) => Math.abs(a) - Math.abs(b))
    .slice(0, MOST_ROOTS)
    .sort((a, b) => a - b);
  const more = found.length > shown.length ? ',\\ \\ldots' : '';
  const answer = shown.map((value) => `${name} = ${rootLatex(value)}`).join(',\\ ') + more;
  return { ok: true, latex: `${latex.trim()} \\quad\\Rightarrow\\quad ${answer}` };
}

/** A root as plain text: a whole number, a small fraction, or a number to six digits. */
function rootText(value: number): string {
  return rootLatex(value).replace(/\\frac\{(\d+)\}\{(\d+)\}/, '$1/$2');
}

/**
 * The short answer shown beside an equation as it is written: "x = 4" for an equation in one letter, or "= 5/6" for
 * an expression with no letters. Null when there is nothing to show, so writing never brings up noise.
 */
export function liveAnswer(latex: string): string | null {
  if (latex.trim() === '' || latex.length > 2000) return null;
  const sides = parseLatex(latex);
  if (!sides) return null;
  const nodes = sides.right ? [sides.left, sides.right] : [sides.left];
  const names = letters(...nodes);
  if (names.length === 0) {
    if (sides.right) return null;
    const value = constantLatex(sides.left);
    if (value === null) return null;
    const text = value.replace(/^(-?)\\frac\{(\d+)\}\{(\d+)\}$/, '$1$2/$3');
    const compact = (s: string) => s.replace(/\s+/g, '');
    return compact(text) === compact(latex) ? null : `= ${text}`;
  }
  if (!sides.right || names.length !== 1) return null;
  const [name] = names;
  const source = (node: Node) =>
    formatExpression(node).replace(new RegExp(`(?<![A-Za-z])${name}(?![A-Za-z])`, 'g'), 'x');
  const compiled = compileExpression(`(${source(sides.left)})-(${source(sides.right)})`);
  if (!compiled.ok || isIdentity(sides.left, sides.right, source)) return null;
  const found = findRoots((x) => compiled.expression.evaluate(x), { steps: 4000, limit: 4 });
  if (found.length === 0) return null;
  return found.map((value) => `${name} = ${rootText(value)}`).join(', ');
}

/** What an equation graphs as: the text of a graph block, and whether it draws in 3D. */
export interface EquationGraph {
  source: string;
  three: boolean;
}

/** The text of an expression with one letter renamed to x, as the grapher reads it. */
function asX(node: Node, name: string): string {
  const text = formatExpression(node);
  return name === 'x' ? text : text.replace(new RegExp(`(?<![A-Za-z])${name}(?![A-Za-z])`, 'g'), 'x');
}

const isName = (node: Node, name: string) => node.type === 'name' && node.name === name;

/**
 * The graph of an equation, or null when it has nothing to draw. y = f(x) and an expression in x draw in 2D;
 * z = f(x, y) and an expression in x and y draw in 3D. An equation in one letter, such as 2x + 3 = 11, draws both
 * sides, so the answer is where they cross. Other letters become sliders.
 */
export function graphOfLatex(latex: string): EquationGraph | null {
  if (latex.trim() === '' || latex.length > 2000) return null;
  const at = topLevelEquals(latex);
  const head = at < 0 ? '' : latex.slice(0, at).trim();
  // f(x) = ... draws as y = ...
  if (/^[A-Za-z]\s*(?:\\left)?\(\s*x\s*(?:\\right)?\)$/.test(head)) return graphOfLatex(`y = ${latex.slice(at + 1)}`);
  const sides = parseLatex(latex);
  if (!sides) return null;
  const { left, right } = sides;
  const lettersOf = (node: Node) => letters(node);
  const plain = (node: Node) => formatExpression(node);
  if (right) {
    if (isName(left, 'y') && !lettersOf(right).includes('y')) {
      return { source: `y = ${plain(right)}`, three: false };
    }
    if (isName(left, 'z') && !lettersOf(right).includes('z')) {
      return { source: `z = ${plain(right)}`, three: true };
    }
    const all = letters(left, right);
    if (all.length === 1) {
      const [name] = all;
      return { source: `y = ${asX(left, name)}\ny = ${asX(right, name)}`, three: false };
    }
    return null;
  }
  const all = lettersOf(left);
  if (all.includes('x') && all.includes('y')) return { source: `z = ${plain(left)}`, three: true };
  if (all.includes('x')) return { source: `y = ${plain(left)}`, three: false };
  if (all.length === 1) return { source: `y = ${asX(left, all[0])}`, three: false };
  return null;
}
