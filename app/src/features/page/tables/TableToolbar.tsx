// The table's object toolbar (ARCHITECTURE.md section 13; owner: WP6): rows, columns, the header row, and the
// column width field, shown above a table while its editor is active. A mouse press on it never takes focus from
// the cell, so each command acts on the cell with the caret. Arrow keys move between its buttons.
import { ColumnsIcon } from '@phosphor-icons/react/dist/csr/Columns';
import { ColumnsPlusLeftIcon } from '@phosphor-icons/react/dist/csr/ColumnsPlusLeft';
import { ColumnsPlusRightIcon } from '@phosphor-icons/react/dist/csr/ColumnsPlusRight';
import { DotsThreeIcon } from '@phosphor-icons/react/dist/csr/DotsThree';
import { ArrowsHorizontalIcon } from '@phosphor-icons/react/dist/csr/ArrowsHorizontal';
import { RowsIcon } from '@phosphor-icons/react/dist/csr/Rows';
import { RowsPlusBottomIcon } from '@phosphor-icons/react/dist/csr/RowsPlusBottom';
import { RowsPlusTopIcon } from '@phosphor-icons/react/dist/csr/RowsPlusTop';
import { TextHOneIcon } from '@phosphor-icons/react/dist/csr/TextHOne';
import { Component, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ComponentType, KeyboardEvent } from 'react';
import type { CommandId } from '../../../commands/types';
import type { TableOp } from '../../../editor/commands/tables';
import { MAX_COLUMN_WIDTH, MIN_COLUMN_WIDTH } from '../../../editor/table/mapping';
import { t } from '../../../strings/t';
import type { MessageKey } from '../../../strings/t';
import { IconButton, Switch, TextField } from '../../../ui';
import { toggleAttr } from '../../../ui/domWrites';
import type { IconProps } from '../../../ui';
import styles from './tables.module.css';

/** The cell format bar loads with the first table toolbar (the tables feature's own chunk). */
const CellFormatBar = lazy(async () => ({
  default: (await (await import('../../tables')).loadCellFormatBar()).CellFormatBar,
}));
/** The formula bar (tables:formula-bar) loads the same way, under the cell format bar. */
const FormulaBar = lazy(async () => ({
  default: (await (await import('../../tables')).loadFormulaBar()).FormulaBar,
}));

/** Hides the formula bar when it fails, so a failure there never takes the cell format bar or the table with it. */
class QuietBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

export interface TableToolbarProps {
  /** The table block's ID, which the cell format bar uses to find the block's data. */
  block?: string;
  can(op: TableOp): boolean;
  header: boolean;
  run(op: TableOp): void;
  /** Opens the More menu at the button. */
  more(anchor: HTMLElement): void;
  /** The width of the column with the caret. */
  width: number;
  widthOpen: boolean;
  openWidth(): void;
  /** Applies a width, or cancels with null; focus goes back to the cell either way. */
  closeWidth(width: number | null): void;
  /** The row height field (the Row height command opens it). Optional: tables without structure commands omit it. */
  heightOpen?: boolean;
  /** The height set on the caret's row, or null for none. */
  rowHeight?: { height: number | null; exact: boolean };
  closeHeight?(result: { height: number; exact: boolean } | null): void;
}

interface Tool {
  op: TableOp;
  label: MessageKey;
  command: CommandId;
  icon: ComponentType<IconProps>;
}

const GROUPS: readonly (readonly Tool[])[] = [
  [
    { op: { op: 'rowAbove' }, label: 'tables.commands.rowAbove', command: 'table.rowAbove', icon: RowsPlusTopIcon },
    { op: { op: 'rowBelow' }, label: 'tables.commands.rowBelow', command: 'table.rowBelow', icon: RowsPlusBottomIcon },
    {
      op: { op: 'columnLeft' },
      label: 'tables.commands.columnLeft',
      command: 'table.columnLeft',
      icon: ColumnsPlusLeftIcon,
    },
    {
      op: { op: 'columnRight' },
      label: 'tables.commands.columnRight',
      command: 'table.columnRight',
      icon: ColumnsPlusRightIcon,
    },
  ],
  [
    { op: { op: 'deleteRow' }, label: 'tables.commands.deleteRow', command: 'table.deleteRow', icon: RowsIcon },
    {
      op: { op: 'deleteColumn' },
      label: 'tables.commands.deleteColumn',
      command: 'table.deleteColumn',
      icon: ColumnsIcon,
    },
  ],
];

/** Arrow keys, Home, and End move focus between the toolbar's buttons (APG toolbar pattern). */
function moveFocus(event: KeyboardEvent<HTMLDivElement>): void {
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-tool]')];
  const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (at === -1) return;
  const next =
    event.key === 'ArrowRight'
      ? (at + 1) % buttons.length
      : event.key === 'ArrowLeft'
        ? (at - 1 + buttons.length) % buttons.length
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? buttons.length - 1
            : -1;
  if (next === -1) return;
  event.preventDefault();
  buttons.forEach((button, i) => (button.tabIndex = i === next ? 0 : -1));
  buttons[next].focus();
}

function WidthField({ width, close }: { width: number; close(width: number | null): void }) {
  const [value, setValue] = useState(String(width));
  const parsed = Number(value.trim());
  const valid = /^\d+$/.test(value.trim()) && parsed >= MIN_COLUMN_WIDTH && parsed <= MAX_COLUMN_WIDTH;
  const hint = t('tables.width.hint', { min: MIN_COLUMN_WIDTH, max: MAX_COLUMN_WIDTH });
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => field.current?.querySelector('input')?.focus(), []);
  return (
    <div ref={field} className={styles.widthField} role="group" aria-label={t('tables.width.label')}>
      <TextField
        label={t('tables.width.label')}
        value={value}
        onChange={setValue}
        autoSelect
        help={valid ? hint : undefined}
        error={valid ? undefined : hint}
        // An invalid width keeps the field open, with the range as its error.
        onCommit={() => valid && close(parsed)}
        onCancel={() => close(null)}
      />
    </div>
  );
}

const MIN_ROW_HEIGHT = 1;
const MAX_ROW_HEIGHT = 10_000;

function HeightField(props: {
  current: { height: number | null; exact: boolean };
  close(result: { height: number; exact: boolean } | null): void;
}) {
  const { current, close } = props;
  const [value, setValue] = useState(current.height === null ? '' : String(current.height));
  const [exact, setExact] = useState(current.exact);
  const parsed = Number(value.trim());
  const valid = /^\d+(\.\d+)?$/.test(value.trim()) && parsed >= MIN_ROW_HEIGHT && parsed <= MAX_ROW_HEIGHT;
  const hint = t('sheetStructure.height.hint');
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => field.current?.querySelector('input')?.focus(), []);
  return (
    <div ref={field} className={styles.widthField} role="group" aria-label={t('sheetStructure.height.label')}>
      <TextField
        label={t('sheetStructure.height.label')}
        value={value}
        onChange={setValue}
        autoSelect
        help={valid ? hint : undefined}
        error={valid ? undefined : hint}
        // An invalid height keeps the field open, with the range as its error.
        onCommit={() => valid && close({ height: parsed, exact })}
        onCancel={() => close(null)}
      />
      <Switch label={t('sheetStructure.height.exact')} checked={exact} onChange={setExact} />
    </div>
  );
}

/** The room each block keeps below it for its tools, on top of its own bottom margin. */
const roomKept = new WeakMap<HTMLElement, number>();

/**
 * Tools below the table would cover the block after it (a second table, whose cells could not be clicked), so the
 * table keeps their room below it while they show. `tall` is the tools' height in page pixels, 0 when hidden.
 */
function keepRoomBelow(tools: HTMLElement, tall: number): void {
  const block = tools.offsetParent instanceof HTMLElement ? tools.offsetParent : tools.parentElement?.parentElement;
  if (!block) return;
  // The room is kept without clearing it first. Clearing it and writing it back wrote the block's style twice each
  // time the tools changed size, as when the table's features load while the person types in a cell.
  const ours = block.style.marginBlockEnd === '' ? 0 : (roomKept.get(block) ?? 0);
  const keep = tall > 0 && tools.getBoundingClientRect().top >= block.getBoundingClientRect().bottom - 1;
  if (!keep) {
    roomKept.delete(block);
    if (ours > 0) block.style.marginBlockEnd = '';
    return;
  }
  const margin = (parseFloat(getComputedStyle(block).marginBlockEnd) || 0) - ours;
  const room = `${Math.round((margin + tall) * 100) / 100}px`;
  roomKept.set(block, tall);
  if (block.style.marginBlockEnd !== room) block.style.marginBlockEnd = room;
}

/**
 * The tools sit below the table, in room the table keeps for them, so they cover no text (walk 9 T1-D01-1). When
 * they show or grow past the bottom of the page's view, the view scrolls just enough to show them.
 */
function useRoomBelow(wrap: { current: HTMLDivElement | null }) {
  useLayoutEffect(() => {
    const node = wrap.current;
    if (!node) return undefined;
    let shownTall = 0;
    const place = () => {
      // A table taller than the window has its end far from where the person works: its tools stay above it, and the
      // view never jumps to its end.
      const owner = node.offsetParent;
      const long = owner instanceof HTMLElement && owner.getBoundingClientRect().height > window.innerHeight;
      toggleAttr(node, 'data-above', long);
      // The rectangle is in screen pixels and the margin in page pixels, which the page's zoom scales.
      const zoom = parseFloat(getComputedStyle(node).getPropertyValue('--page-zoom')) || 1;
      keepRoomBelow(node, node.getBoundingClientRect().height / zoom);
      // The layout height, which zoom alone does not change, so zooming never scrolls the view.
      const tall = node.offsetHeight;
      // A second row that loads after the first showed makes the tools taller: show them whole again (walk 12 VA-10).
      if (tall > shownTall + 0.5 && !long) node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      shownTall = tall;
    };
    place();
    // A surface with no ResizeObserver (a test document) keeps the first placement.
    if (typeof ResizeObserver === 'undefined') return undefined;
    // Changing the table's margin while the browser delivers sizes resizes outer elements that are watched too, and
    // makes it report a "ResizeObserver loop" error. The next animation frame is still before paint.
    let frame = 0;
    const watch = new ResizeObserver(() => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        place();
      });
    });
    watch.observe(node);
    // Zoom changes no layout box, so the viewport's own --page-zoom is watched too (viewport.ts applyZoom).
    const viewport = node.closest('[style*="--page-zoom"]');
    const zoomWatch = new MutationObserver(place);
    if (viewport) zoomWatch.observe(viewport, { attributes: true, attributeFilter: ['style'] });
    return () => {
      cancelAnimationFrame(frame);
      watch.disconnect();
      zoomWatch.disconnect();
      keepRoomBelow(node, 0);
    };
  }, [wrap]);
}

/**
 * Marks the toolbar's buttons for the arrow keys (roving.ts). It is one function for every render, so React calls it
 * once per mount rather than on each render, which typing in a cell causes.
 */
function markTools(element: HTMLDivElement | null): void {
  element?.querySelectorAll('button:not([data-tool])').forEach((one) => one.setAttribute('data-tool', ''));
}

export function TableToolbar(props: TableToolbarProps) {
  const { block, can, header, run, more, width, widthOpen, openWidth, closeWidth } = props;
  const moreButton = useRef<HTMLSpanElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  useRoomBelow(wrap);
  const button = (tool: Tool, first: boolean) => (
    <span key={tool.command} data-tool-slot="">
      <IconButton
        label={t(tool.label)}
        icon={tool.icon}
        command={tool.command}
        disabled={can(tool.op) ? undefined : 'aria'}
        tabIndex={first ? 0 : -1}
        onPress={() => run(tool.op)}
      />
    </span>
  );
  return (
    <div ref={wrap} className={styles.toolbarWrap}>
      <div
        role="toolbar"
        aria-label={t('tables.toolbar.label')}
        className={styles.toolbar}
        onKeyDown={moveFocus}
        // A mouse press keeps the caret in its cell; keyboard and touch activation still work.
        onMouseDown={(event) => {
          if ((event.target as HTMLElement).closest('button')) event.preventDefault();
        }}
        ref={markTools}
      >
        {GROUPS.map((group, g) => (
          <span key={g} className={styles.group}>
            {group.map((tool, i) => button(tool, g === 0 && i === 0))}
          </span>
        ))}
        <span className={styles.group}>
          <IconButton
            label={t('tables.commands.headerRow')}
            icon={TextHOneIcon}
            command="table.headerRow"
            pressed={header}
            tabIndex={-1}
            onPress={() => run({ op: 'headerRow' })}
          />
          <IconButton
            label={t('tables.commands.columnWidth')}
            icon={ArrowsHorizontalIcon}
            command="table.columnWidth"
            hasPopup="dialog"
            expanded={widthOpen}
            tabIndex={-1}
            onPress={openWidth}
          />
          <span ref={moreButton}>
            <IconButton
              label={t('tables.toolbar.more')}
              icon={DotsThreeIcon}
              hasPopup="menu"
              tabIndex={-1}
              onPress={() => more(moreButton.current?.querySelector('button') ?? moreButton.current!)}
            />
          </span>
        </span>
      </div>
      {block ? (
        <>
          <Suspense fallback={null}>
            <CellFormatBar block={block} />
          </Suspense>
          <QuietBoundary>
            <Suspense fallback={null}>
              <FormulaBar block={block} />
            </Suspense>
          </QuietBoundary>
        </>
      ) : null}
      {widthOpen ? <WidthField width={width} close={closeWidth} /> : null}
      {props.heightOpen && props.closeHeight ? (
        <HeightField current={props.rowHeight ?? { height: null, exact: false }} close={props.closeHeight} />
      ) : null}
    </div>
  );
}
