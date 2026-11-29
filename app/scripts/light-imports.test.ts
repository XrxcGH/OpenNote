import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { composesFromFile, exportedNames, heavyImports, valueImports } from './light-imports.ts';

describe('exportedNames', () => {
  it('reads declarations and export lists, and leaves out types', () => {
    const source = [
      "export const INSERT_EVENT = 'opennote:insert-into-page';",
      'export function later() {}',
      "export { followKitForm, registerKit as register } from './kits/registry';",
      "export type { KitId } from './kits/registry';",
      "export { type FormInputs, readFormInputs } from './kits/registry';",
      'export interface Shape { x: number }',
    ].join('\n');
    expect([...exportedNames(source)].sort()).toEqual([
      'INSERT_EVENT',
      'followKitForm',
      'later',
      'readFormInputs',
      'register',
    ]);
  });
});

describe('valueImports', () => {
  it('lists the value names of each static import', () => {
    const source = [
      "import { followKitForm } from '../../../tools';",
      "import type { InsertDetail } from '../../../tools';",
      "import { type KitId, openTool } from '../../tools';",
      "import styles from './x.module.css';",
      "import '../text';",
      "const later = () => import('../../tools');",
    ].join('\n');
    expect(valueImports(source)).toEqual([
      { specifier: '../../../tools', names: ['followKitForm'] },
      { specifier: '../../tools', names: ['openTool'] },
      { specifier: './x.module.css', names: ['default'] },
    ]);
  });
});

describe('composesFromFile', () => {
  it('finds a composes that reads another file, not one from the same file', () => {
    const css = [".iconSwitch { composes: iconButton from './Button.module.css'; }", '.wide { composes: base; }'].join(
      '\n',
    );
    expect(composesFromFile(css)).toEqual(["'./Button.module.css'"]);
  });
});

describe('heavyImports', () => {
  // Each of these once put the tool windows, the editor, or the sheets into a lazy group that never used them, and
  // left the group a few bytes under its bundle limit (the control kit's 335 KB were 200 KB of it).
  // It reads every module of the app, which takes a few seconds on a busy runner, so it has its own time limit.
  it('finds none in the app', () => {
    expect(heavyImports(join(import.meta.dirname, '..', 'src'))).toEqual([]);
  }, 60_000);
});
