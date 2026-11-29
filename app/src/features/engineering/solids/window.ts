// What the kit window reads and follows: the chosen tool, and a live calculation that puts its texts back. They live
// apart from the opener (open.ts), so the window does not load the opener's lazy import of the tool windows.
const KEY = 'opennote.tools.kitSolids.tab';
export const TAB_EVENT = 'opennote:kitsolids-tab';

export function savedTab(): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as unknown;
    return typeof saved === 'string' ? saved : null;
  } catch {
    return null;
  }
}

export function saveTab(id: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(id));
  } catch {
    // The window still opens; it just will not remember the tool.
  }
}

/** Calls `changed` when a command here or in another window picks a tool. */
export function followTab(changed: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY) changed();
  };
  window.addEventListener(TAB_EVENT, changed);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(TAB_EVENT, changed);
    window.removeEventListener('storage', onStorage);
  };
}

/** Tells an open tool that its typed texts were replaced from a page's live calculation. */
export const RESTORE_EVENT = 'opennote:kitsolids-restore';

/** Calls `restored` when a live calculation puts its texts back into `tool`. */
export function followRestore(tool: string, restored: () => void): () => void {
  const on = (event: Event) => {
    if ((event as CustomEvent<string>).detail === tool) restored();
  };
  window.addEventListener(RESTORE_EVENT, on);
  return () => window.removeEventListener(RESTORE_EVENT, on);
}

/** The block's fallback: the answer line, then each typed value, so search and exports keep the numbers. */
export function calcFallback(summary: string, texts: Readonly<Record<string, string>>): string {
  const typed = Object.entries(texts)
    .filter(([, text]) => text.trim() !== '')
    .map(([id, text]) => `${id} = ${text.replace(/\s*\n\s*/g, '; ')}`);
  return [summary, ...typed].join('\n');
}
