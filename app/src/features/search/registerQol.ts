// The Beta 4 additions to search and linking, in one registration file for the lane: copy link, the line tags, the
// tag summary, the properties header, and replace. This file loads at start-up, so it holds
// definitions only; the panels and the editor code load when first used.
import { isEnabled } from '../../app/flags';
import { getLocation } from '../../app/location';
import { chord, defineCommand } from '../../commands/registry';
import { commands, contextMenus } from '../../registries';
import { mountedPageHooks } from '../page';
import { copyLinkText } from './deeplink/copy';
import { formatLink } from './deeplink/url';
import { runElementAction } from './elements/events';
import { editorHasFocus } from './links/events';
import { KNOWN_TAGS, tagForSlot } from './lineTags/defs';
import { reserveChipBand } from './properties/placement';

function shownPageId(): string | null {
  const here = getLocation();
  return here.view === 'workspace' ? here.pageId : null;
}

// ---- Links to paragraphs -------------------------------------------------------------------------------------------
commands.register(
  defineCommand({
    id: 'search.copyPageLink',
    title: 'qolSearch.commands.copyPageLink',
    keywords: 'qolSearch.commands.keywords.copyPageLink',
    category: 'navigation',
    flag: 'search.paragraphLinks',
    when: (ctx) => ctx.target?.kind === 'node' || shownPageId() !== null,
    run: async (ctx) => {
      const page = ctx.target?.kind === 'node' ? ctx.target.id : shownPageId();
      if (page) await copyLinkText(formatLink(page));
    },
  }),
);

commands.register(
  defineCommand({
    id: 'search.copyParagraphLink',
    title: 'qolSearch.commands.copyParagraphLink',
    keywords: 'qolSearch.commands.keywords.copyParagraphLink',
    category: 'editing',
    scope: 'editor',
    allowInTextInput: true,
    flag: 'search.paragraphLinks',
    when: editorHasFocus,
    run: () => void runElementAction({ type: 'copyLink' }),
  }),
);

// The menus put their groups in the order each first registered, and this folder loads before the tree's, so the
// item waits until the tree has registered its groups, as the import and export items do.
queueMicrotask(() => {
  contextMenus.register({
    id: 'search.tree.copyLink',
    menu: 'tree.page',
    command: 'search.copyPageLink',
    group: 'share',
    order: 70,
    flag: 'search.paragraphLinks',
  });
});
contextMenus.register({
  id: 'search.text.copyLink',
  menu: 'page.text',
  command: 'search.copyParagraphLink',
  group: 'block',
  order: 30,
  flag: 'search.paragraphLinks',
});

// ---- Line tags -----------------------------------------------------------------------------------------------------
// Ctrl+1 to Ctrl+9 are OneNote's keys, so they belong to the OneNote set; the other set reaches the tags through
// "Tag this line" and the palette.
KNOWN_TAGS.forEach((tag, index) => {
  commands.register(
    defineCommand({
      id: `search.tag.${tag}`,
      title: `qolSearch.commands.tag.${tag}`,
      keywords: 'qolSearch.commands.keywords.tag',
      category: 'editing',
      scope: 'editor',
      presetKeys: { onenote: [chord(`Ctrl+${index + 1}`)] },
      allowInTextInput: true,
      flag: 'search.lineTags',
      when: editorHasFocus,
      run: () => void runElementAction({ type: 'tag', tag: tagForSlot(index + 1) }),
    }),
  );
});

commands.register(
  defineCommand({
    id: 'search.tagLine',
    title: 'qolSearch.commands.tagLine',
    keywords: 'qolSearch.commands.keywords.tag',
    category: 'editing',
    scope: 'editor',
    allowInTextInput: true,
    flag: 'search.lineTags',
    when: editorHasFocus,
    run: () => void runElementAction({ type: 'chooseTag' }),
  }),
);

commands.register(
  defineCommand({
    id: 'search.tagsPane',
    title: 'qolSearch.commands.tagsPane',
    keywords: 'qolSearch.commands.keywords.tagsPane',
    category: 'navigation',
    flag: 'search.lineTags',
    run: () => import('./lineTags/open').then((module) => module.openTagsPane()),
  }),
);

contextMenus.register({
  id: 'search.text.tagLine',
  menu: 'page.text',
  command: 'search.tagLine',
  group: 'block',
  order: 40,
  flag: 'search.lineTags',
});

// ---- Replace across the notebooks ----------------------------------------------------------------------------------
commands.register(
  defineCommand({
    id: 'search.replace',
    title: 'qolSearch.commands.replace',
    keywords: 'qolSearch.commands.keywords.replace',
    category: 'navigation',
    keys: [chord('Ctrl+Alt+H')],
    presetKeys: { onenote: [chord('Ctrl+Shift+H')] },
    allowInTextInput: true,
    flag: 'search.replace',
    run: () => import('./replace/open').then((module) => module.openReplace()),
  }),
);

// ---- Page properties -----------------------------------------------------------------------------------------------
// The header joins every page view that mounts. Its code loads with the first one.
mountedPageHooks.register({
  id: 'search.properties',
  attach(mounted) {
    if (!isEnabled('search.properties')) return () => undefined;
    // Keep the chip's room now, so the title does not move when the chip's code arrives.
    const viewport = mounted.viewport.viewport;
    reserveChipBand(viewport);
    let stop = (): void => void viewport.style.removeProperty('--page-chip-drop');
    let gone = false;
    void import('./properties/mount').then((module) => {
      if (!gone) stop = module.mountProperties(mounted);
    });
    return () => {
      gone = true;
      stop();
    };
  },
});
