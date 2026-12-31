// @vitest-environment jsdom
// Each pass of the eraser is its own undo step.
import { describe, expect, it, vi } from 'vitest';
import type { EditBatch } from '../../../services/pages/types';
import { lineStroke } from '../geometry/fixtures';
import { createStrokeIndex } from '../geometry/strokeIndex';
import type { InkStroke } from '../model/types';
import type { InkHost, InkRouterContext } from './host';
import { createPenTool } from './input';
import { chooseTool } from './state';
import type { InkSurface } from './surface';

describe('the eraser', () => {
  it('gives each pass its own coalesce target, so one undo brings back one pass', async () => {
    const index = createStrokeIndex();
    for (const [i, y] of [0, 200].entries()) {
      const line = lineStroke(`line${i}`, { x: 0, y }, { x: 100, y });
      index.put({ ...line, block: 'layer', slot: 1, color: [0, 0, 0, 255] } as InkStroke);
    }
    const sent: EditBatch[] = [];
    const surface = {
      readOnly: false,
      index,
      cameraNow: () => ({ zoom: 1 }),
      scheme: () => 'light',
      setPenDown: () => undefined,
      preview: () => undefined,
      endPreview: () => undefined,
      clearLive: () => undefined,
      liveContext: () => null,
      strokes: () => [],
      hide: (ids: string[]) => ids.forEach((id) => index.remove(id)),
      show: () => undefined,
      send: (batch: EditBatch) => {
        sent.push(batch);
        return Promise.resolve(true);
      },
    } as unknown as InkSurface;
    const host = { viewport: { get: () => null }, queue: { get: () => null }, layer: { get: () => null } };
    const pen = createPenTool(host as unknown as InkHost, () => surface);
    const ctx = {
      camera: { zoom: 1 },
      activeTool: 'pen',
      toWorld: (x: number, y: number) => ({ x, y }),
      capture: () => undefined,
    } as unknown as InkRouterContext;
    for (const [i, y] of [0, 200].entries()) {
      // The eraser may hand the pen back after a pass, so it is chosen again.
      chooseTool('eraser');
      const at = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 50, clientY: y };
      pen.tool.down({ ...at, timeStamp: i * 100 + 1 } as PointerEvent, ctx);
      pen.tool.up!({ ...at, timeStamp: i * 100 + 2 } as PointerEvent, ctx);
      await vi.waitFor(() => expect(sent).toHaveLength(i + 1));
    }
    expect(sent.map((batch) => batch.coalesce?.kind)).toEqual(['erase', 'erase']);
    expect(sent[0].coalesce?.target).not.toBe(sent[1].coalesce?.target);
    pen.destroy();
  });
});
