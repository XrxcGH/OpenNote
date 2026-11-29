// Opens the aerospace window, on a tool if one is named. The choice is saved first, and a window that is already
// open hears the event and switches tabs. The tools load on first use, as for the other kits, so the engineering
// index does not load the tool windows and the editor with them.
import type { AeroToolId } from './meta';
import { AERO_TAB_EVENT, loadKit, saveKit } from './store';

export async function openAeroKit(tool?: AeroToolId): Promise<void> {
  if (tool) {
    saveKit({ ...loadKit(), tab: tool });
    window.dispatchEvent(new CustomEvent(AERO_TAB_EVENT));
  }
  (await import('../../tools')).openTool('kitaero');
}
