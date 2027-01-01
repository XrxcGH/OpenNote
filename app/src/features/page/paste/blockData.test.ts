// @vitest-environment jsdom
// A copied text box takes its tags, formatting, and other data with it, not only its Markdown.
import { expect, it, vi } from 'vitest';
import { parseTextBlock } from '../../../editor/markdown';
import { applyElementData } from '../../../editor/markdown/elements';
import { queueInternals } from '../sync/internals';
import { blockId, syncPage, syncRig } from '../sync/testSync';
import { copiedData, freshIds } from './blockData';

vi.mock('../../../ui/toast', () => ({ showToast: vi.fn() }));

const data = {
  ids: ['a', 'b'],
  tags: { a: ['todo'] },
  checked: ['a'],
  paras: { b: { align: 'center' } },
  styles: {},
};

it('copies the data the core has after a patch, with the lines the editor shows', async () => {
  const rig = await syncRig(syncPage(['One\n\nTwo']));
  await rig.queue.send({ edits: [{ edit: 'patchBlock', block: blockId(1), data: { lists: { x: {} } } }] });
  const held = queueInternals(rig.queue).mirror.get(blockId(1))?.data;
  const copied = copiedData(held, applyElementData(parseTextBlock('One\n\nTwo'), data));
  expect(copied).toMatchObject({ lists: { x: {} }, ids: ['a', 'b'], tags: data.tags, checked: ['a'] });
  expect(copied.paras).toMatchObject(data.paras);
});

it('keeps the held data for a box that never loaded its lines', () => {
  expect(copiedData(data, parseTextBlock('One\n\nTwo'))).toEqual(data);
});

it('gives a pasted copy new IDs only for lines the page still has', () => {
  expect(freshIds(data, new Set())).toEqual(data);
  const copy = freshIds(data, new Set(['a']));
  const [first, second] = copy.ids as string[];
  expect(first).not.toBe('a');
  expect(second).toBe('b');
  expect(copy).toMatchObject({ tags: { [first]: ['todo'] }, checked: [first], paras: data.paras });
});
