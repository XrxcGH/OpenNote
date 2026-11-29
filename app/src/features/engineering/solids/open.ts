// Opens the kit window on a tool. The choice is saved with the tool windows' other choices, so a window of its own
// opens on the same tool, and a window that is already open follows it. Nothing heavy loads here. The tool windows
// load on first use, and the kit window reads its tab from window.ts.
import type { KitCalcData } from './calcEvent';
import { RESTORE_EVENT, saveTab, TAB_EVENT } from './window';

export { CALC_EVENT } from './calcEvent';
export type { KitCalcData, KitCalcRequest } from './calcEvent';
export { calcFallback, followRestore, followTab, RESTORE_EVENT, saveTab, savedTab, TAB_EVENT } from './window';

const PREFIX = 'opennote.tools.kitSolids.';

export async function openSolidsKit(tool?: string): Promise<void> {
  if (tool) saveTab(tool);
  window.dispatchEvent(new Event(TAB_EVENT));
  (await import('../../tools')).openTool('kit-solids');
}

/** A block's data as a live calculation, or null when it is not one. */
export function readCalc(data: Readonly<Record<string, unknown>>): KitCalcData | null {
  const { tool, texts, system, summary, latex } = data;
  if (typeof tool !== 'string' || (system !== 'si' && system !== 'us')) return null;
  if (typeof texts !== 'object' || texts === null) return null;
  const typed = Object.entries(texts as Record<string, unknown>).filter(([, v]) => typeof v === 'string');
  return {
    tool,
    texts: Object.fromEntries(typed) as Record<string, string>,
    system,
    summary: typeof summary === 'string' ? summary : '',
    latex: typeof latex === 'string' ? latex : '',
  };
}

/** Opens the tool with the texts and unit system a live calculation kept. */
export async function reopenCalc(calc: KitCalcData): Promise<void> {
  try {
    localStorage.setItem(PREFIX + calc.tool, JSON.stringify(calc.texts));
    localStorage.setItem(`${PREFIX}system`, JSON.stringify(calc.system));
  } catch {
    // The tool still opens, on what it last had.
  }
  window.dispatchEvent(new CustomEvent(RESTORE_EVENT, { detail: calc.tool }));
  await openSolidsKit(calc.tool);
}
