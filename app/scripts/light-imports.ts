// Imports that load far more than they use. The bundle budget (check-bundle.ts) measures each lazy group.
// These patterns once filled groups with code they never ran, and left many groups a few bytes under their limits.
//
// - Another feature's index for names its flags.ts also exports. Importing an index runs every module it re-exports,
//   so the tools index loads the tool windows and the editor, and the tables index the sheets. A flags.ts is the
//   light public face (eslint/rules.js allows it), so take those names from there.
//
// - The tools index statically in features/engineering. Each kit opens its window with a lazy import of the tools.
//
// - `composes: x from './Other.module.css'`. Vite copies the whole other file into the composing style sheet, so the
//   same rules load twice. Give the element both classes instead.
//
// - A flags.ts value re-exported from a module with a lazy import. Flags load at start-up, so start-up then holds that
//   module and the list of files its lazy import preloads (about 4 KB for the tools). Move the value to a leaf module.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

export interface Problem {
  file: string;
  message: string;
}

/** The value names a module exports by name: declarations and `export { ... }` lists, not `export *`. */
export function exportedNames(source: string): Set<string> {
  const file = ts.createSourceFile('flags.ts', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const names = new Set<string>();
  for (const node of file.statements) {
    const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    const exported = modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const spec of node.exportClause.elements) if (!spec.isTypeOnly) names.add(spec.name.text);
    } else if (exported && ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) if (ts.isIdentifier(decl.name)) names.add(decl.name.text);
    } else if (exported && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) {
      names.add(node.name.text);
    }
  }
  return names;
}

export interface ValueImport {
  specifier: string;
  names: string[];
}

/** The static imports of a module with the value names each brings. Type-only imports and names are left out. */
export function valueImports(source: string, fileName = 'module.tsx'): ValueImport[] {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, kind);
  const found: ValueImport[] = [];
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    const clause = node.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const names: string[] = [];
    if (clause.name) names.push('default');
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) names.push('*');
    if (bindings && ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) if (!spec.isTypeOnly) names.push((spec.propertyName ?? spec.name).text);
    }
    if (names.length) found.push({ specifier: node.moduleSpecifier.text, names });
  }
  return found;
}

/** The modules a module re-exports values from: `export { ... } from`, not type-only ones. */
export function reexportSources(source: string): string[] {
  const file = ts.createSourceFile('flags.ts', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  return file.statements.flatMap((node) =>
    ts.isExportDeclaration(node) &&
    !node.isTypeOnly &&
    node.moduleSpecifier &&
    ts.isStringLiteral(node.moduleSpecifier) &&
    (!node.exportClause ||
      !ts.isNamedExports(node.exportClause) ||
      node.exportClause.elements.some((e) => !e.isTypeOnly))
      ? [node.moduleSpecifier.text]
      : [],
  );
}

function moduleFile(path: string): string | null {
  for (const candidate of [`${path}.ts`, `${path}.tsx`, join(path, 'index.ts')])
    if (existsSync(candidate)) return candidate;
  return existsSync(path) && SOURCE.test(path) ? path : null;
}

/** A `composes` that reads another file, in a CSS module's text. */
export function composesFromFile(css: string): string[] {
  return [...css.matchAll(/composes\s*:[^;]*\bfrom\s+(['"][^'"]+['"])/g)].map((match) => match[1]);
}

function filesUnder(dir: string, test: (name: string) => boolean): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

const SOURCE = /\.tsx?$/;
const TEST = /\.test\.tsx?$/;

/** Every heavy import under `src` (app/src): the three patterns above. */
export function heavyImports(src: string): Problem[] {
  const problems: Problem[] = [];
  // Only the index of a feature with a flags.ts can be imported too heavily. The tools have one. So only the modules
  // that import one of those indexes are parsed, which keeps the walk over the whole app quick.
  const flagsOf = new Map<string, Set<string>>();
  for (const feature of readdirSync(join(src, 'features'))) {
    const path = join(src, 'features', feature, 'flags.ts');
    if (existsSync(path)) flagsOf.set(feature, exportedNames(readFileSync(path, 'utf8')));
  }
  const flags = (feature: string): Set<string> => flagsOf.get(feature) ?? new Set();
  const indexImport = new RegExp(
    String.raw`\bfrom\s+['"](?:\.\.\/)+(?:features\/)?(?:${[...flagsOf.keys()].join('|')})(?:\/index)?['"]`,
  );
  for (const path of filesUnder(src, (name) => SOURCE.test(name) && !TEST.test(name))) {
    const file = relative(src, path).replace(/\\/g, '/');
    const own = /^features\/([^/]+)\//.exec(file)?.[1];
    const text = readFileSync(path, 'utf8');
    if (!indexImport.test(text)) continue;
    for (const { specifier, names } of valueImports(text, file)) {
      if (!specifier.startsWith('.')) continue;
      const target = relative(src, resolve(dirname(path), specifier)).replace(/\\/g, '/');
      const feature = /^features\/([^/]+)(?:\/index)?$/.exec(target)?.[1];
      if (!feature || feature === own) continue;
      const what = names.join(', ');
      if (names.every((name) => flags(feature).has(name))) {
        problems.push({
          file,
          message: `imports ${what} from the ${feature} index; take them from features/${feature}/flags.ts instead`,
        });
      } else if (own === 'engineering' && feature === 'tools') {
        problems.push({
          file,
          message: `imports ${what} from the tools index, which loads the tool windows and the editor; import it lazily`,
        });
      }
    }
  }
  for (const feature of flagsOf.keys()) {
    const flagsFile = join(src, 'features', feature, 'flags.ts');
    for (const specifier of reexportSources(readFileSync(flagsFile, 'utf8'))) {
      const target = moduleFile(resolve(dirname(flagsFile), specifier));
      if (target && /\bimport\(/.test(readFileSync(target, 'utf8').replace(/^\s*(\/\/|\*).*$/gm, ''))) {
        problems.push({
          file: `features/${feature}/flags.ts`,
          message: `re-exports from ${specifier}, which has a lazy import; start-up then loads it and its preload list`,
        });
      }
    }
  }
  for (const path of filesUnder(src, (name) => name.endsWith('.module.css'))) {
    for (const other of composesFromFile(readFileSync(path, 'utf8'))) {
      problems.push({
        file: relative(src, path).replace(/\\/g, '/'),
        message: `composes from ${other}, which copies that whole file into this style sheet; give the element both classes`,
      });
    }
  }
  return problems;
}
