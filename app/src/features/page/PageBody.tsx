// The page's blocks (owner after WP0: WP3), in the page chunk that loads after start-up: the editor, Markdown, and
// sync code stay out of the start-up bundle. They mount imperatively, so React never re-renders on a keystroke.

import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useFlag } from '../../app/flags';
import { useNotes } from '../../services/notes';
import type { NodeId } from '../../services/notes';
import { getSizeClass } from '../../state/layout';
import { getSettings } from '../../state/settings';
import { useStore } from '../../state/store';
import { settingsHost } from '../settings';
import { t } from '../../strings/t';
import { mountPage } from './mount';
import { OpenFailedNotice } from './openFailedNotice';
import { explainOpenFailure, notesFolderGone } from './openFailure';
import type { OpenFailure } from './openFailure';
import type { MountedPage } from './mount';
import extrasStyles from './qol/qol.module.css';
import { sourceState } from './qol/stores';
import styles from './PageView.module.css';
import { pagesClient, pageView } from './runtime';
import paneStyles from './readingOrder/pane.module.css';
import { ReadingOrderPane } from './readingOrder/ReadingOrderPane';
import { SaveBlockedNotice } from './saveBlocked';
import { StillClosingNotice } from './stillClosing';
import { returnBand } from './title/TitleSlot';
import { readingOrderOpen } from './viewport/shown';

const LAYERS = { viewport: '', world: '', underlay: '' };

/** The Find bar, the status line, and the table of contents load after the page. */
const PageExtras = lazy(() => import('./qol/PageExtras'));

function Extras({ mounted, slot }: { mounted: MountedPage; slot: 'top' | 'source' | 'bottom' | 'side' }) {
  return (
    <Suspense fallback={null}>
      <PageExtras mounted={mounted} slot={slot} />
    </Suspense>
  );
}

export interface PageBodyProps {
  pageId: string;
  /** The tree's name for the page, shown when the page itself has no title yet. */
  title: string;
  /**
   * The page's title as the tree has it, which may be empty. The heading and the name in the tree are one title:
   * typing in the heading renames the page, and renaming it in the tree changes the heading.
   */
  treeTitle: string;
  changed: string | null;
  /** The title band the page view shows while the page loads; the world adopts it. */
  band: HTMLElement | null;
}

/** Why the page didn't open. A failure with no own message checks whether the notes folder is gone (T2-E02-10). */
function whyNotOpen(error: unknown): Promise<OpenFailure> {
  const chosen = getSettings().storage.notesFolder ?? null;
  return explainOpenFailure(error, () => notesFolderGone(settingsHost().install, chosen));
}

/** Picks the folder where the notes are now. Nothing can move from a folder that is gone, so there is no current one. */
async function chooseNotesFolder(): Promise<boolean> {
  const protect = await import('../protect');
  return protect.changeNotesFolder(null, () => {});
}

export default function PageBody({ pageId, title, treeTitle, changed, band }: PageBodyProps) {
  const notes = useNotes();
  const host = useRef<HTMLDivElement>(null);
  const named = useRef(treeTitle);
  const [failed, setFailed] = useState<OpenFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [recoverNote, setRecoverNote] = useState<string | null>(null);
  const [mounted, setMounted] = useState<MountedPage | null>(null);
  const paneWanted = useStore(readingOrderOpen, (open) => open);
  const paneAllowed = useFlag('page.readingOrder');
  const sourceOn = useStore(sourceState, (state) => state !== null);
  const paneOpen = paneWanted && paneAllowed;
  useEffect(() => {
    let cancelled = false;
    let destroy: (() => Promise<void>) | null = null;
    pagesClient()
      .open(pageId, { viewport: null })
      .then((page) => {
        if (cancelled || !host.current) return void page.close();
        const mounted = mountPage(host.current, page, {
          classNames: LAYERS,
          title: {
            text: treeTitle.trim() || page.initial.title || title,
            changed,
            band,
            onSend: (sent) => {
              if (!sent || sent === named.current) return;
              named.current = sent;
              notes.rename(pageId as NodeId, sent).catch(() => {});
            },
          },
          compact: getSizeClass() === 'compact',
          savedView: pageView(page.id)?.view ?? null,
        });
        destroy = mounted.destroy;
        setMounted(mounted);
      })
      .catch((error: unknown) => void whyNotOpen(error).then((failure) => !cancelled && setFailed(failure)));
    return () => {
      cancelled = true;
      void destroy?.();
    };
    // The title and the changed line are read once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId, attempt]);
  // The band goes back beside the page before React takes the page's elements out. A layout effect's cleanup is
  // the last moment the band is still in the document, so focus on its heading is kept.
  useLayoutEffect(
    () => () => {
      if (band) returnBand(band);
    },
    [pageId, attempt, band],
  );
  // A damaged page.json: put back the newest saved version, then open the page again.
  const recover = pagesClient().admin?.recoverDamaged;
  const reopen = (done: boolean) => {
    if (!done) return;
    setFailed(null);
    setAttempt((n) => n + 1);
  };
  const putBack = () =>
    void recover?.(pageId)
      .then((done) => (done ? reopen(true) : setRecoverNote(t('page.recoverNone'))))
      .catch(() => setRecoverNote(t('page.openFailed')));
  // The notes folder is gone: choose where the notes are now, then open the page again.
  const pickFolder = () =>
    void chooseNotesFolder()
      .then(reopen)
      .catch(() => setRecoverNote(t('page.openFailed')));
  // A rename in the tree shows in the heading, unless the person is typing in it.
  useEffect(() => {
    named.current = treeTitle;
    if (treeTitle.trim()) mounted?.title?.setTitle(treeTitle);
  }, [mounted, treeTitle]);
  return (
    <>
      {failed && (
        <OpenFailedNotice
          failure={failed}
          onRecover={recover && putBack}
          onPickFolder={pickFolder}
          note={recoverNote}
        />
      )}
      {mounted && <StillClosingNotice readOnly={mounted.page.readOnly} />}
      {mounted && <SaveBlockedNotice page={mounted.page} />}
      <div className={paneStyles.row} data-page-row="">
        <div className={extrasStyles.column}>
          {mounted && <Extras mounted={mounted} slot="top" />}
          {mounted && <Extras mounted={mounted} slot="source" />}
          <div ref={host} className={styles.body} hidden={sourceOn} />
          {mounted && <Extras mounted={mounted} slot="bottom" />}
        </div>
        {mounted && paneOpen && <ReadingOrderPane mounted={mounted} onClose={() => readingOrderOpen.set(false)} />}
        {mounted && <Extras mounted={mounted} slot="side" />}
      </div>
    </>
  );
}
