// @vitest-environment jsdom
// A panel's patch draws at once: the page core keeps the data but never tells the view (study tape did not redraw).
import { describe, expect, it, vi } from 'vitest';
import type { BlockJson } from '../../../services/pages/types';
import type { BlockRenderContext } from '../blocks/types';
import { syncPage, syncRig } from '../sync/testSync';
import { createPanelInner } from './panelBlock';
import type { PanelKind, PanelProps } from './kinds';

describe('panel block', () => {
  it('redraws with the patched data and drops null keys', async () => {
    const seen: Record<string, unknown>[] = [];
    let props!: PanelProps;
    const kind = {
      load: async () => ({
        mount: (_container: HTMLElement, first: PanelProps) => {
          props = first;
          seen.push(first.data);
          return { update: (next: PanelProps) => seen.push(next.data), destroy: () => undefined };
        },
      }),
    } as unknown as PanelKind;
    const send = vi.fn(async () => ({}));
    const ctx = {
      page: { readOnly: null },
      sync: { send },
      host: { announce: () => undefined },
    } as unknown as BlockRenderContext;
    const block = {
      id: 'b1',
      type: 'ext:org.opennote/tape',
      data: { hidden: true, x: 1 },
      order: 'a',
    } as unknown as BlockJson;
    createPanelInner(document.createElement('div'), block, ctx, kind);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    props.patch({ hidden: false, x: null });
    expect(seen.at(-1)).toEqual({ hidden: false });
    expect(send).toHaveBeenCalledOnce();
    // The core merges at every level (RFC 7396): a code project's patch of one file keeps the other files.
    props.patch({ files: { f1: { text: 'a' }, f2: { text: 'b', path: 'b.py' } } });
    props.patch({ files: { f1: { text: 'c' } } });
    expect(seen.at(-1)).toEqual({ hidden: false, files: { f1: { text: 'c' }, f2: { text: 'b', path: 'b.py' } } });
  });

  it('patches typing it holds before a flush of the page finishes', async () => {
    const block = {
      id: '01k6syncb10ck0000000000009',
      type: 'ext:org.opennote/codecell',
      data: { source: '' },
      order: 'a1',
      created: '2026-10-01T09:00:00.000Z',
      modified: '2026-10-01T09:00:00.000Z',
    } as unknown as BlockJson;
    const rig = await syncRig(syncPage([], [block]));
    let props!: PanelProps;
    const kind = {
      load: async () => ({
        mount: (_container: HTMLElement, first: PanelProps) => {
          props = first;
          return { update: () => undefined, destroy: () => undefined };
        },
      }),
    } as unknown as PanelKind;
    const ctx = {
      page: { readOnly: null },
      sync: rig.queue,
      host: { announce: () => undefined },
    } as unknown as BlockRenderContext;
    createPanelInner(document.createElement('div'), block, ctx, kind);
    await vi.waitFor(() => expect(props).toBeDefined());
    props.hold!(() => {
      props.hold!(null);
      props.patch({ source: 'typed' });
    });
    expect(rig.queue.hasUnsent()).toBe(true);
    await rig.queue.flushAll('pageSwitch');
    expect((await rig.held()).blocks[0].data.source).toBe('typed');
    expect(rig.queue.hasUnsent()).toBe(false);
  });
});
