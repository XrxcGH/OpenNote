// Opens the kit window on a tool. The choice is saved on this device, so a window of its own opens on the same tool,
// and a window that is already open follows it. Nothing heavy loads here.
import { restoreInputs, saveTab, TAB_EVENT, type SavedInputs } from './window';

export { followTab, restoreInputs, restoreStamp, saveTab, savedTab, TAB_EVENT } from './window';
export type { SavedInputs } from './window';

export async function openMechDynKit(tool?: string, inputs?: SavedInputs): Promise<void> {
  if (tool) saveTab(tool);
  if (tool && inputs) restoreInputs(tool, inputs);
  window.dispatchEvent(new Event(TAB_EVENT));
  (await import('../../tools')).openTool('kit-mechdyn');
}
