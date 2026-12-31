// Puts the properties header on the page that is shown. It floats at the top end of the page area, outside the page's
// own layout, so a page's text never moves for it. The page view calls this once for each page it mounts.
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { MountedPage } from '../../page';
import { trackPageTyping } from '../../page/sync/pageTyping';
import { PropertiesBar } from './PropertiesBar';
import { CHIP_INSET, NARROW_AREA, chipLimit } from './placement';
import styles from './properties.module.css';

let measure: CanvasRenderingContext2D | null | undefined;

/** The width in screen px of the title's longest word, which no line break can make narrower. */
function longestWord(title: Element): number {
  measure ??= document.createElement('canvas').getContext('2d');
  if (!measure) return 0;
  const style = getComputedStyle(title);
  measure.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const box = title.getBoundingClientRect();
  const scale = title instanceof HTMLElement && title.offsetWidth > 0 ? box.width / title.offsetWidth : 1;
  const words = (title.textContent ?? '').split(/\s+/);
  return Math.max(0, ...words.map((word) => measure!.measureText(word).width)) * scale;
}

/** Sets a custom property only when its value changes, so placing the chip on each key writes nothing the page already has. */
function setChanged(element: HTMLElement, name: string, value: string): void {
  if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
}

export function mountProperties(mounted: MountedPage): () => void {
  const host = document.createElement('div');
  host.className = styles.host;
  host.dataset.region = 'page-properties';
  // Ctrl+Z in the panel undoes the page's steps, its own edits among them (page/registrations/sync.ts).
  host.dataset.pageUndo = '';
  document.body.append(host);
  const viewport = mounted.viewport.viewport;
  const place = () => {
    const rect = viewport.getBoundingClientRect();
    // The page area's right edge inside its scroll bar, left of a pane that opens over the page, and inside the window.
    const panes = [...document.querySelectorAll('[data-page-pane]')].map((pane) => pane.getBoundingClientRect());
    const chipWidth = host.querySelector('button')?.getBoundingClientRect().width ?? 0;
    const right = chipLimit({
      left: rect.left,
      right: rect.left + viewport.clientLeft + viewport.clientWidth,
      panes,
      windowWidth: window.innerWidth,
      chip: chipWidth,
    });
    // On a narrow page area the chip sits in the page's own first band and scrolls away with it, so it never
    // covers content that scrolls up under a fixed chip (walk 12, VB-2, T3-E07-2).
    const narrow = viewport.clientWidth < NARROW_AREA;
    const areaTop = Math.max(rect.top, 0);
    const top = areaTop + 8 - (narrow ? viewport.scrollTop : 0);
    host.style.insetBlockStart = `${top}px`;
    setChanged(host, '--host-top', `${top}px`);
    // The part that has scrolled above the page area is not painted over the bar above it.
    host.style.clipPath = narrow && top < areaTop ? `inset(${areaTop - top}px 0 0 0)` : '';
    // A page that is not on screen (a list over it on a compact screen) shows no pill: its area has no box, so the
    // pill would otherwise sit at the window's top edge over the title bar (walk 13, VB-4).
    const offScreen = rect.width === 0 || rect.height === 0 || viewport.checkVisibility?.() === false;
    host.style.visibility = offScreen || (narrow && top + host.offsetHeight <= areaTop) ? 'hidden' : '';
    const inset = window.innerWidth - right + CHIP_INSET;
    host.style.insetInlineEnd = `${inset}px`;
    // Never wider than the page area, so the chip and its panel stay inside it however narrow the page gets.
    host.style.maxInlineSize = `${Math.max(0, right - Math.max(rect.left, 0) - 2 * CHIP_INSET)}px`;
    // The title wraps before it reaches the chip: the chip's width, its 16 px inset, and an 8 px gap. A single word
    // that is wider than that room runs on under the chip, so the chip then takes a line of its own above the title,
    // and the title keeps the full width.
    const box = host.querySelector('button')?.getBoundingClientRect();
    const title = viewport.querySelector('[data-page-title]');
    const crowded =
      chipWidth > 0 &&
      !!box &&
      !!title &&
      (narrow || title.getBoundingClientRect().left + longestWord(title) > box.left - 4);
    setChanged(viewport, '--page-chip-room', `${chipWidth && !crowded ? Math.ceil(chipWidth) + 24 : 0}px`);
    setChanged(viewport, '--page-chip-drop', `${box && crowded ? Math.ceil(box.height) + 16 : 0}px`);
  };
  // Draw the chip now, so the first placing measures it and keeps the band the page mount reserved (N-SAMPLER).
  const root = createRoot(host);
  const { page, sync } = mounted;
  flushSync(() =>
    root.render(
      <PropertiesBar page={page} sync={sync} track={(waiting, take) => trackPageTyping(sync, waiting, take)} />,
    ),
  );
  place();
  // Placing the chip resizes the host and the title room, which the observer watches: placing from inside its callback
  // makes the browser report a "ResizeObserver loop" error. The next animation frame is still before paint.
  let frame = 0;
  const placeLater = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      place();
    });
  };
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(placeLater);
  observer?.observe(viewport);
  observer?.observe(host);
  window.addEventListener('resize', placeLater);
  viewport.addEventListener('scroll', placeLater, { passive: true });
  // A longer word typed into the title can reach the chip.
  const onInput = (event: Event) => {
    if (event.target instanceof Element && event.target.closest('[data-page-title]')) placeLater();
  };
  viewport.addEventListener('input', onInput);
  // A pane opening or closing beside the page changes its siblings, not the page's own size.
  const panes = typeof MutationObserver === 'undefined' ? null : new MutationObserver(placeLater);
  // The page's ancestors gain or lose a child (never watching their subtrees, so typing does not wake it).
  let up: Element | null = viewport.parentElement;
  for (let level = 0; up && level < 8; level += 1, up = up.parentElement) panes?.observe(up, { childList: true });
  return () => {
    window.removeEventListener('resize', placeLater);
    viewport.removeEventListener('scroll', placeLater);
    viewport.removeEventListener('input', onInput);
    cancelAnimationFrame(frame);
    observer?.disconnect();
    panes?.disconnect();
    // The page view destroys its hooks while React may be mid-render, which a root cannot unmount in.
    setTimeout(() => root.unmount(), 0);
    host.remove();
    viewport.style.removeProperty('--page-chip-room');
    viewport.style.removeProperty('--page-chip-drop');
  };
}
