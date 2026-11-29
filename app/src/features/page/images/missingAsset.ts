// Whether a page's file is still on this PC (walk 12 T2-E02-9). The page's table can list a file whose bytes were
// deleted outside the app; the image, attachment, and recording blocks ask here when they show, so each can say
// "file missing" with the file's name instead of failing later.
import type { OpenPage } from '../../../services/pages/types';
import { assetTable } from './assets';

/** True when the page lists the asset but its file can't be read now. An asset the page doesn't list is not asked. */
export async function assetFileMissing(page: OpenPage, id: string): Promise<boolean> {
  if (!assetTable(page).get(id)) return false;
  const url = page.assetUrl(id);
  if (!url) return true;
  try {
    // One byte is enough: the asset protocol answers 404 for a file that is gone.
    const response = await fetch(url, { headers: { Range: 'bytes=0-0' } });
    void response.body?.cancel().catch(() => undefined);
    return !response.ok;
  } catch {
    // The protocol's 404 carries no CORS header, so a file that is gone can reach here as a network error.
    return true;
  }
}
