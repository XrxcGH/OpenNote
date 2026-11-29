// The table toolbar in a real browser (PLAN.md section 10.5): no axe violations in either theme, arrow keys move
// between its buttons, a command that doesn't apply says so without leaving the tab order, and the column width
// field takes only widths in range.
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { TableOp } from '../../../editor/commands/tables';
import { expectNoAxeViolations, renderUi } from '../../../test';
import { TableToolbar } from './TableToolbar';
import type { TableToolbarProps } from './TableToolbar';
import styles from './tables.module.css';

/** The toolbar shows while its table is the current one, as on the page. */
function shown(toolbarProps: TableToolbarProps) {
  return (
    <div className={styles.wrapper} data-current="" style={{ marginBlockStart: 120 }}>
      <TableToolbar {...toolbarProps} />
    </div>
  );
}

function props(overrides: Partial<TableToolbarProps> = {}): TableToolbarProps {
  return {
    can: (op: TableOp) => op.op !== 'deleteColumn',
    header: true,
    run: vi.fn(),
    more: vi.fn(),
    width: 160,
    widthOpen: false,
    openWidth: vi.fn(),
    closeWidth: vi.fn(),
    ...overrides,
  };
}

const toolbar = () => screen.getByRole('toolbar', { name: 'Table tools' });

describe('the table toolbar', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`has no axe violations in the ${theme} theme`, async () => {
      const { container } = renderUi(shown(props({ widthOpen: true })), { theme });
      await expectNoAxeViolations(container);
    });
  }

  it('moves focus between its buttons with arrow keys, Home, and End', async () => {
    renderUi(shown(props()));
    const first = screen.getByRole('button', { name: 'Add row above' });
    first.focus();
    fireEvent.keyDown(toolbar(), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add row below' }));
    fireEvent.keyDown(toolbar(), { key: 'End' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More table commands' }));
    fireEvent.keyDown(toolbar(), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(first);
    expect(toolbar().querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
  });

  it('runs a command, marks the header row, and keeps commands that do not apply focusable', () => {
    const run = vi.fn();
    renderUi(shown(props({ run })));
    fireEvent.click(screen.getByRole('button', { name: 'Add column right' }));
    expect(run).toHaveBeenCalledWith({ op: 'columnRight' });
    expect(screen.getByRole('button', { name: 'Header row' }).getAttribute('aria-pressed')).toBe('true');
    const disabled = screen.getByRole('button', { name: 'Delete column' });
    expect(disabled.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(disabled);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('applies a width in range and refuses one out of range', async () => {
    const closeWidth = vi.fn();
    renderUi(shown(props({ widthOpen: true, closeWidth })));
    const field = screen.getByRole('textbox', { name: 'Column width' });
    await vi.waitFor(() => expect(document.activeElement).toBe(field));
    await userEvent.clear(field);
    await userEvent.type(field, '9{Enter}');
    expect(closeWidth).not.toHaveBeenCalled();
    expect(field.getAttribute('aria-invalid')).toBe('true');
    await userEvent.clear(field);
    await userEvent.type(field, '240{Enter}');
    expect(closeWidth).toHaveBeenLastCalledWith(240);
    await userEvent.keyboard('{Escape}');
    expect(closeWidth).toHaveBeenLastCalledWith(null);
  });
});

describe('the table cell editor', () => {
  it('keeps white space as typed, which ProseMirror checks for', () => {
    const { container } = renderUi(
      <div className={styles.scroller}>
        <div className="ProseMirror" />
      </div>,
    );
    const editor = container.querySelector('.ProseMirror');
    if (!editor) throw new Error('The editor is not on the page.');
    expect(getComputedStyle(editor).whiteSpace).toBe('pre-wrap');
  });
});

describe('the toolbar of a table', () => {
  it('goes below a table that opens the page, so it never covers the title', () => {
    renderUi(
      <div data-layout="" style={{ marginBlockStart: 200 }}>
        <div className={styles.wrapper} data-current="" style={{ blockSize: 100 }}>
          <TableToolbar {...props()} />
        </div>
      </div>,
    );
    const wrapper = toolbar().closest(`.${styles.wrapper}`);
    if (!wrapper) throw new Error('The table is not on the page.');
    expect(toolbar().getBoundingClientRect().top).toBeGreaterThanOrEqual(wrapper.getBoundingClientRect().bottom);
  });

  it('never covers the text above the table, and keeps room below it for the tools (walk 9 T1-D01-1)', () => {
    renderUi(
      <div data-layout="" style={{ marginBlockStart: 200 }}>
        <p data-testid="above">A heading and a paragraph above the table.</p>
        <div className={styles.wrapper} data-current="" style={{ blockSize: 100 }}>
          <TableToolbar {...props()} />
        </div>
        <p data-testid="after">The text after the table.</p>
      </div>,
    );
    const tools = toolbar().getBoundingClientRect();
    const above = screen.getByTestId('above').getBoundingClientRect();
    const after = screen.getByTestId('after').getBoundingClientRect();
    expect(tools.top).toBeGreaterThanOrEqual(above.bottom);
    expect(after.top).toBeGreaterThanOrEqual(tools.bottom);
    // The buttons of a group keep a gap of 4 px or more between them.
    const group = toolbar().querySelector('[data-tool-slot]')?.parentElement;
    if (!group) throw new Error('The toolbar has no group of buttons.');
    expect(Number.parseFloat(getComputedStyle(group).columnGap)).toBeGreaterThanOrEqual(4);
  });

  it('writes no attributes when typing in a cell draws it again (nightly perf-typing-gate, table)', async () => {
    // The table block draws the toolbar again on every caret move, with new functions each time. Rewriting each
    // button's attributes then made every key restyle the whole toolbar.
    const { rerender } = renderUi(shown(props()));
    const writes: string[] = [];
    const watch = new MutationObserver((records) =>
      records.forEach((record) => writes.push(`${record.attributeName ?? record.type}`)),
    );
    watch.observe(toolbar(), { attributes: true, subtree: true });
    for (let key = 0; key < 3; key++) rerender(shown(props()));
    await Promise.resolve();
    watch.disconnect();
    expect(writes).toEqual([]);
    expect(toolbar().querySelectorAll('button:not([data-tool])')).toHaveLength(0);
  });

  it('keeps its room below the table without writing it again when it changes size', async () => {
    // The tools grow when the table's features load, which can be while the person types in a cell. Clearing the
    // room and writing it back wrote the block's style between two keys (nightly typing-writes, table).
    renderUi(
      <div data-layout="" style={{ marginBlockStart: 200 }}>
        <style>{'.own-margin { margin-block-end: 10px; }'}</style>
        <div className={`${styles.wrapper} own-margin`} data-current="" style={{ blockSize: 100 }}>
          <TableToolbar {...props()} />
        </div>
      </div>,
    );
    const block = toolbar().closest<HTMLElement>(`.${styles.wrapper}`)!;
    const tall = () => toolbar().parentElement!.getBoundingClientRect().height;
    await expect.poll(() => block.style.marginBlockEnd).toBe(`${Math.round((10 + tall()) * 100) / 100}px`);
    const writes: string[] = [];
    const watch = new MutationObserver((records) => records.forEach((record) => writes.push(record.oldValue ?? '')));
    watch.observe(block, { attributes: true, attributeFilter: ['style'], attributeOldValue: true });
    // Wider tools, as tall as before: the room stays as it is.
    const height = tall();
    toolbar().parentElement!.style.minInlineSize = '640px';
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    expect(tall()).toBe(height);
    expect(writes).toEqual([]);
    // Taller tools keep more room, on top of the block's own margin.
    toolbar().style.paddingBlockEnd = '20px';
    await expect.poll(() => block.style.marginBlockEnd).toBe(`${Math.round((10 + tall()) * 100) / 100}px`);
    watch.disconnect();
    expect(writes).toHaveLength(1);
  });
  it('scrolls again when its second row loads after it showed (walk 12 VA-10)', async () => {
    // The cell format row loads after the first row shows. Shown only once, near the bottom of the view, it stayed
    // under the window's bottom edge and the word count line.
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    renderUi(
      <div className={styles.wrapper} data-current="" style={{ marginBlockStart: 120 }}>
        <TableToolbar {...props()} />
      </div>,
    );
    const tools = toolbar().parentElement!;
    await expect.poll(() => scrolled.mock.contexts.filter((node) => node === tools).length).toBe(1);
    toolbar().style.paddingBlockEnd = '48px';
    await expect.poll(() => scrolled.mock.contexts.filter((node) => node === tools).length).toBe(2);
    // The same height again asks for nothing.
    tools.style.minInlineSize = '640px';
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    expect(scrolled.mock.contexts.filter((node) => node === tools)).toHaveLength(2);
    scrolled.mockRestore();
  });
});
