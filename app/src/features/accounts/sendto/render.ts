// Making the file that is sent, in the transfer folder: a PDF or a picture of the page, a Word file of the page, section,
// or notebook (the same export that Export makes), or a Word file of the lasso's selection. Nothing leaves the PC here.
import { commandContext } from '../../../commands/registry';
import type { NodeId } from '../../../services/notes/types';
import { t } from '../../../strings/t';
import { collectRequest, pageCount, resolveTarget } from '../../interop';
import { shownMounted } from '../../page';
import type { ExportResult } from '../../../platform/interop';
import type { AccountsHost } from '../host';
import { bytesPart } from '../host';
import { renderPage } from '../shown';
import { DOCX, OFFICE, officeOf } from './types';
import type { LocalFile, SendFormat, SendScope } from './types';

/** A file name made from a title. */
export function fileNameOf(title: string, extension: string): string {
  const base = title
    .replace(/[^\p{L}\p{N} _.-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .trim();
  return `${base || t('accounts.sendTo.untitled')}.${extension}`;
}

/** The width and height in a PNG's header, or zeros. */
function pngSize(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 24) return { width: 0, height: 0 };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

async function stage(host: AccountsHost, name: string, bytes: Uint8Array, mime: string): Promise<LocalFile> {
  await host.tempWrite(name, bytesPart(bytes));
  return { file: name, name, mime };
}

const NAMED = 3;

/**
 * The whole pages an export left out, as words, or undefined. The exporters list each one they could
 * not read as `page "Title"` among the skipped (crates/interop/src/export/word.rs and its siblings). A skipped part of a
 * page, such as audio, reads otherwise. `asked` is how many pages went in, or null when the result can't count them.
 */
export function leftOutPages(result: Pick<ExportResult, 'losses' | 'pages'>, asked: number | null): string | undefined {
  const titles = result.losses
    .filter((loss) => loss.outcome === 'skipped')
    .flatMap((loss) => loss.examples)
    .filter((what) => what.startsWith('page "'))
    .map((what) => what.slice('page "'.length, -1).replace(/\\(["\\])/g, '$1'));
  if (titles.length === 0) return undefined;
  const names = titles.slice(0, NAMED).map((title) => `“${title || t('accounts.sendTo.untitled')}”`);
  const more = asked === null ? 0 : asked - result.pages - names.length;
  if (more > 0) names.push(t('accounts.sendTo.leftOut.more', { count: more }));
  return new Intl.ListFormat('en-US').format(names);
}

/**
 * The file for what is sent. `node` is the page, section, or notebook; null for the lasso's selection. Answers null when
 * there is nothing to send (an empty section), and 'notShown' for a page's PDF or its selection when that page isn't the one on screen.
 */
export async function prepare(
  host: AccountsHost,
  scope: SendScope,
  format: SendFormat,
  node: NodeId | null,
  title: string,
): Promise<LocalFile | 'notShown' | null> {
  const context = commandContext('palette');
  const office = officeOf(format);
  // A selection, like a PDF, is drawn from the screen, so this page must be there before and after drawing.
  const mounted = shownMounted.get();
  if (scope === 'selection') {
    if (mounted?.page.id !== node) return 'notShown';
    const picture = await renderPage(mounted, 'png', true);
    if (!picture || picture === 'notShown') return picture;
    if (format === 'png') return stage(host, picture.name, picture.bytes, picture.mime);
    const word = await context.platform.exports.selectionDocx(picture.bytes, {
      title,
      alt: title,
      ...pngSize(picture.bytes),
    });
    return stage(host, fileNameOf(title, 'docx'), word, DOCX);
  }
  if (scope === 'page' && format === 'pdf') {
    if (mounted?.page.id !== node) return 'notShown';
    const pdf = await renderPage(mounted, 'pdf');
    if (pdf === 'notShown') return pdf;
    return pdf ? stage(host, pdf.name, pdf.bytes, pdf.mime) : null;
  }
  if (!node || !office) return null;
  const target = await resolveTarget(context.notes, node);
  if (!target) return null;
  const request = await collectRequest(context.notes, target, scope);
  const asked = pageCount(request);
  if (asked === 0) return null;
  const folder = await host.tempDir();
  const outcome = await context.platform.interop.exportTo(`send-${Date.now()}`, {
    ...request,
    format: office.type,
    folder,
  });
  if (outcome.status !== 'done') return null;
  const path = outcome.result.reveal;
  // A table export counts only the pages with something to say, so its pages can't be subtracted.
  const leftOut = leftOutPages(outcome.result, office.type === 'xlsx' ? null : asked);
  return { file: path, name: fileNameOf(title, office.type), mime: OFFICE[office.type].mime, leftOut };
}
