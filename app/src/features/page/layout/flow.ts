// The flow column and the world's size (ARCHITECTURE.md sections 5.1 and 6.2; owner WP3). Every block wrapper sits
// in the flow column, in reading order. Flowing blocks stack there, and floating ones sit at their frames in the
// world, because the column isn't positioned. The world grows to fit the content and never shrinks.
import type { PageViewJson } from '../../../services/pages/types';
import { fitWidthZoom } from '../viewport/camera';
import { observeResize } from '../viewport/viewport';
import type { PageViewport } from '../viewport/viewport';
import { FINE, RULE_PROPERTIES, leadFor, ruleProperties } from './rules';
import type { RuleGrid } from './rules';
import styles from './layout.module.css';

export interface Flow {
  readonly element: HTMLElement;
  /** Applies the page's layout fields: its content width and freeform or flow. */
  setView(view: PageViewJson): void;
  /** The compact Reading view: one column in reading order, frames ignored. */
  setReading(on: boolean): void;
  /** The zoom that fits the widest content, at least the flow column, to the viewport's width. */
  fitWidth(): number;
  /** The content's size now, in page units. */
  extent(): { w: number; h: number };
  /** Ruled paper: lays the page out in the paper's rule spacing (see rules.ts), or back to free layout with null. */
  setRules(grid: RuleGrid | null): void;
  /** The rules the page is laid out in, or null on plain paper. */
  rules(): RuleGrid | null;
  /**
   * Measures the ruled pads again, now, and says whether any changed. A page break moves a block without resizing it,
   * which no observer reports, and the pad under a table or an image depends on where its end lies in its sheet's
   * rules: the paginator measures again after a pad moves, until none does.
   */
  realign(): boolean;
  stop(): void;
}

/**
 * The right and bottom edges of everything in the world, in page units. An ink block's slot is an empty box the ink
 * view draws over, not content, so a page of text with handwriting on it still never scrolls sideways. The strokes
 * themselves count, though: their right edge is on the slot as `data-ink-right`. Zoomed in, the text reflows to the
 * window while the strokes stay where they were drawn, and the page must still reach them (walk 12, T1-E03-2).
 */
function contentExtent(world: HTMLElement, flow: HTMLElement): { w: number; h: number; floating: boolean } {
  let w = flow.offsetLeft + flow.offsetWidth;
  let h = flow.offsetTop + flow.offsetHeight;
  let floating = false;
  for (const child of flow.children) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.dataset.ink !== undefined) {
      const right = Number(child.dataset.inkRight);
      if (right > 0) w = Math.max(w, child.offsetLeft + right);
      continue;
    }
    w = Math.max(w, child.offsetLeft + child.offsetWidth);
    h = Math.max(h, child.offsetTop + child.offsetHeight);
    // Room to the right is only for a block that leaves the flow column; one inside it adds nothing to scroll into.
    floating ||= child.style.left !== '' && child.offsetLeft + child.offsetWidth > flow.offsetLeft + flow.offsetWidth;
  }
  for (const child of world.children) {
    // A backdrop (the paper under the canvas) is drawn to the world's size: counting it would grow the world each
    // time the paper is drawn again.
    if (!(child instanceof HTMLElement) || child === flow || child.dataset.backdrop !== undefined) continue;
    h = Math.max(h, child.offsetTop + child.offsetHeight);
  }
  return { w, h, floating };
}

export function createFlow(viewport: PageViewport): Flow {
  const flow = viewport.world.ownerDocument.createElement('div');
  flow.className = styles.flow;
  viewport.world.append(flow);
  let frame = 0;
  let lastWidth = 0;
  // The world grows in the next frame: growing it from the observer would make the observer loop. When the flow got
  // narrower (the window or a pane did), the world's width goes back down with it.
  const grow = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      // Sheets set their own width, which a narrower column does not change.
      const extent = contentExtent(viewport.world, flow);
      // Without a block past the column the extent is exact, so the world follows it down as well as up.
      const narrower =
        (flow.offsetWidth < lastWidth || !extent.floating) && viewport.world.dataset.sheets === undefined;
      lastWidth = flow.offsetWidth;
      viewport.setContent({ ...extent, narrower });
    });
  };
  const stopFlow = observeResize(flow, grow);
  const mutations = typeof MutationObserver === 'undefined' ? null : new MutationObserver(grow);
  mutations?.observe(flow, { childList: true, attributes: true, attributeFilter: ['style'], subtree: false });
  // A stroke drawn past the others moves the ink's right edge without resizing the flow.
  const reach = typeof MutationObserver === 'undefined' ? null : new MutationObserver(grow);
  reach?.observe(flow, { attributes: true, attributeFilter: ['data-ink-right'], subtree: true });
  const ruled = createRuleAligner(viewport, flow);
  return {
    element: flow,
    setView(view) {
      const width = typeof view.contentWidth === 'number' && view.contentWidth > 0 ? view.contentWidth : null;
      if (width) flow.style.setProperty('--flow-width', `${width}px`);
      else flow.style.removeProperty('--flow-width');
      flow.dataset.layout = view.layout === 'flow' ? 'flow' : 'freeform';
    },
    setReading(on) {
      if (on) viewport.world.dataset.layout = 'reading';
      else delete viewport.world.dataset.layout;
      flow.classList.toggle(styles.reading, on);
    },
    fitWidth() {
      const { w } = contentExtent(viewport.world, flow);
      // A fitted page leaves no spare width, so the desk gutter settles to 0 once it is applied: measure with it back.
      const gutter = Number(viewport.viewport.closest('main')?.dataset.deskGutter ?? 0) || 0;
      return fitWidthZoom(w + flow.offsetLeft, viewport.camera().viewport.w + 2 * gutter);
    },
    extent() {
      const { w, h } = contentExtent(viewport.world, flow);
      return { w, h };
    },
    setRules: ruled.set,
    rules: ruled.current,
    realign: ruled.align,
    stop() {
      ruled.stop();
      stopFlow();
      mutations?.disconnect();
      reach?.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}

/**
 * Watches what sits above the flow in the world, such as the title band. When it grows, as a long title wraps, the
 * flow's first line moves and its lead must be measured again. `sync` watches what is there now; `clear` stops.
 */
function watchAbove(world: HTMLElement, flow: HTMLElement, resizes: ResizeObserver | null, onChange: () => void) {
  const watching = new Set<Element>();
  // A band added above the flow, or taken away, moves the flow as well.
  const around = typeof MutationObserver === 'undefined' ? null : new MutationObserver(onChange);
  return {
    start: () => around?.observe(world, { childList: true }),
    sync(): void {
      const now = new Set<Element>();
      for (const child of world.children) {
        if (child === flow || !(child instanceof HTMLElement) || child.dataset.backdrop !== undefined) continue;
        now.add(child);
        if (!watching.has(child)) resizes?.observe(child);
      }
      for (const element of watching) if (!now.has(element)) resizes?.unobserve(element);
      watching.clear();
      now.forEach((element) => watching.add(element));
    },
    clear(): void {
      around?.disconnect();
      for (const element of watching) resizes?.unobserve(element);
      watching.clear();
    },
  };
}

/** The blocks inside a text block that come in no particular height, and so are padded to whole rules. */
const PADDED_INSIDE = 'table, figure';

/**
 * Keeps the flow on the rules. The stylesheet puts text on the rules, and this adds what CSS cannot know. One is the
 * lead that brings the flow's first line to a rule below the title. The other is the margin that rounds a table, an
 * image, or any block that does not come in whole rules up to one, so the text after it is back on a rule.
 */
function createRuleAligner(viewport: PageViewport, flow: HTMLElement) {
  const { world } = viewport;
  let grid: RuleGrid | null = null;
  let frame = 0;
  const watched = new Set<Element>();
  const resizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => schedule());
  const above = watchAbove(world, flow, resizes, () => schedule());
  const mutations = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => schedule());

  /** How far down the page an element ends, in page units from the top of the world. */
  const bottomOf = (rect: DOMRect) => (rect.bottom - world.getBoundingClientRect().top) / viewport.camera().zoom;
  /** Sets a custom property, and says whether that changed it. */
  const setVar = (element: HTMLElement, name: string, value: string): boolean => {
    if (element.style.getPropertyValue(name) === value) return false;
    element.style.setProperty(name, value);
    return true;
  };

  /**
   * Pads an element down to the next rule below its end. The rule is the one of the sheet the element ends on: a
   * block that a page break pushed onto the next sheet ends in that sheet's rules, not in a whole number of rules
   * from its own top.
   */
  function pad(element: HTMLElement): boolean {
    if (!grid) return false;
    const rect = element.getBoundingClientRect();
    const extra = rect.height === 0 ? 0 : leadFor(bottomOf(rect), grid, FINE);
    return setVar(element, '--rule-pad', `${Math.round(extra * 100) / 100}px`);
  }

  /** Pads the flow to its rules, and says whether any pad changed. */
  function align(): boolean {
    frame = 0;
    if (!grid) return false;
    // The flow's first line goes to a rule: a lead below whatever sits above it, measured with no lead.
    if (grid.sheet === null) {
      setVar(flow, '--rule-lead', '0px');
      setVar(flow, '--rule-lead', `${Math.round(leadFor(flow.offsetTop, grid) * 100) / 100}px`);
    } else flow.style.removeProperty('--rule-lead');
    const found = new Set<Element>();
    let moved = false;
    for (const child of flow.children) {
      if (!(child instanceof HTMLElement) || child.dataset.ink !== undefined || child.style.left !== '') continue;
      found.add(child);
      moved = pad(child) || moved;
    }
    for (const inner of flow.querySelectorAll<HTMLElement>(PADDED_INSIDE)) {
      found.add(inner);
      moved = pad(inner) || moved;
    }
    above.sync();
    for (const element of watched) if (!found.has(element)) resizes?.unobserve(element);
    for (const element of found) if (!watched.has(element)) resizes?.observe(element);
    watched.clear();
    found.forEach((element) => watched.add(element));
    return moved;
  }

  function schedule(): void {
    if (grid) frame ||= requestAnimationFrame(align);
  }

  function clear(): void {
    cancelAnimationFrame(frame);
    frame = 0;
    delete world.dataset.ruled;
    for (const name of RULE_PROPERTIES) world.style.removeProperty(name);
    flow.style.removeProperty('--rule-lead');
    for (const element of watched) {
      resizes?.unobserve(element);
      (element as HTMLElement).style.removeProperty('--rule-pad');
    }
    watched.clear();
    above.clear();
    resizes?.unobserve(flow);
    mutations?.disconnect();
  }

  return {
    current: () => grid,
    align,
    set(next: RuleGrid | null): void {
      const was = grid;
      grid = next;
      if (!next) return clear();
      world.dataset.ruled = '';
      for (const [name, value] of Object.entries(ruleProperties(next))) setVar(world, name, value);
      if (!was) {
        resizes?.observe(flow);
        mutations?.observe(flow, { childList: true, subtree: true });
        above.start();
        // The fonts load after the page does and can change what sits above the flow.
        void document.fonts?.ready.then(schedule);
      }
      align();
    },
    stop: clear,
  };
}
