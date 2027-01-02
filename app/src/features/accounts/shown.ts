// The page a command was run on, when the command draws it from the screen. Loading channels or courses takes a moment,
// and a page that the person opens meanwhile must not go out in its place.
import { commandContext } from '../../commands/registry';
import type { NodeId } from '../../services/notes/types';
import { t } from '../../strings/t';
import { showToast } from '../../ui';
import { shownMounted } from '../page';
import { renderShownPage } from '../pages';

export type Shown = NonNullable<ReturnType<typeof shownMounted.get>>;

/** The page on screen as a file, or 'notShown' when it isn't `page`, before or after drawing. */
export async function renderPage(
  page: Shown,
  kind: 'pdf' | 'png',
  selection = false,
): Promise<Awaited<ReturnType<typeof renderShownPage>> | 'notShown'> {
  const still = () => shownMounted.get()?.page.id === page.page.id;
  if (!still()) return 'notShown';
  const rendered = await renderShownPage(commandContext('palette'), kind, selection);
  return still() ? rendered : 'notShown';
}

/** Says that nothing went out because another page is open now. */
export async function tellNotShown(page: Shown): Promise<void> {
  const title = (await commandContext('palette').notes.get(page.page.id as NodeId))?.title.trim();
  showToast({ message: t('accounts.sendTo.openFirst', { name: title || t('accounts.sendTo.untitled') }) });
}
