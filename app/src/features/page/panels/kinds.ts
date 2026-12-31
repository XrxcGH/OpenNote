// What a panel block is (Study tools and diagrams), in a module light enough for start-up: the registrations
// declare their kinds here, and the block's code loads when a page shows one.
import type { FlagId } from '../../../app/flags';
import type { MessageKey } from '../../../strings/t';
import type { BlockRendererDef } from '../blocks/types';
import { lazyBlockView } from '../tables/lazyView';
import { t } from '../../../strings/t';

/**
 * The panel blocks' types in page.json. They are newer than version 1 of the page format, so they are OpenNote
 * extension types (format spec 6.4): the core refuses any other unknown name, and edits only its own extensions.
 */
export const PANEL_TYPES = {
  deck: 'ext:org.opennote/deck',
  tape: 'ext:org.opennote/tape',
  mindmap: 'ext:org.opennote/mindmap',
  diagram: 'ext:org.opennote/diagram',
  codeCell: 'ext:org.opennote/codecell',
  /** A code project of several files and tests (features/codestudio/project, ADR 0069). */
  codeProject: 'ext:org.opennote/codeproject',
  collection: 'ext:org.opennote/collection',
  quiz: 'ext:org.opennote/quiz',
  citation: 'ext:org.opennote/citation',
  bibliography: 'ext:org.opennote/bibliography',
  fbd: 'ext:org.opennote/fbd',
  beam: 'ext:org.opennote/beam',
  truss: 'ext:org.opennote/truss',
  circuit: 'ext:org.opennote/circuit',
  /** A tool kit result that reopens its tool with the saved inputs (features/tools/kits/block). */
  kitCalc: 'ext:org.opennote/kitcalc',
  /** The mechanisms and dynamics kit's calculation block: its tool, inputs, and answer, reopened in its own window. */
  mechDynCalc: 'ext:org.opennote/kitcalc-mechdyn',
  /** Reserved for the drafting sheet of the drafting and design kit, which registers its renderer. */
  drafting: 'ext:org.opennote/drafting',
  /** A subject kit's diagram as a stored SVG that reopens its tool (features/tools/subjects/figure). */
  kitFigure: 'ext:org.opennote/kitfigure',
  /** Reserved for the music kit's notation score, which registers its renderer. */
  score: 'ext:org.opennote/score',
  /** Reserved for the music kit's script block, which registers its renderer. */
  script: 'ext:org.opennote/script',
} as const;

export type PanelType = (typeof PANEL_TYPES)[keyof typeof PANEL_TYPES];

/** What the page gives a feature to draw a block. */
export interface PanelProps {
  block: string;
  data: Record<string, unknown>;
  readOnly: boolean;
  /** Merges `data` into the block's data as one undo step. `fallback` replaces the block's fallback text. */
  patch(data: Record<string, unknown>, fallback?: string): void;
  /**
   * Typing the panel has not patched yet: the page calls `save` before it finishes a flush, such as at a page switch
   * or exit. `save` patches it; null says nothing waits.
   */
  hold?(save: (() => void) | null): void;
  announce(text: string): void;
}

export interface PanelHandle {
  update(props: PanelProps): void;
  destroy(): void;
}

export interface PanelKind {
  /** The block's type in page.json. */
  type: PanelType;
  label: MessageKey;
  flag: FlagId;
  load(): Promise<{ mount(container: HTMLElement, props: PanelProps): PanelHandle }>;
}

export function panelRenderer(kind: PanelKind): BlockRendererDef {
  return {
    id: `panel.${kind.type}`,
    types: [kind.type],
    priority: 1,
    flag: kind.flag,
    create: (block, ctx) =>
      lazyBlockView(
        block,
        ctx,
        async () => {
          const loaded = await import('./panelBlock');
          return {
            createInner: (wrapper, current, context) => loaded.createPanelInner(wrapper, current, context, kind),
          };
        },
        t(kind.label),
      ),
  };
}
