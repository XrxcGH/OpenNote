// What the sync knows of the page's blocks (owner: WP2): each block's type, frame, order key, and data, as the core has
// them, from the page as opened plus every batch the core took and every frame it sent. Undo announcements read it
// to say what a step changed, and the text sync reads it to tell a floating text box from a flowing one. Copy reads
// a text box's data here, since the block layer keeps the data the box opened with. Typed text is not kept here.
import { applyMergePatch } from '../../../platform/mergePatch';
import type { AppliedFrame, BlockId, EditBatch, Frame, PageJson, TxnAck } from '../../../services/pages/types';

export interface MirroredBlock {
  type: string;
  frame?: Frame;
  order: string;
  data?: Record<string, unknown>;
}

export interface Mirror {
  get(block: BlockId): MirroredBlock | undefined;
  /** Whether the block sits at its own place on the page rather than in the flow. */
  floating(block: BlockId): boolean;
  sent(batch: EditBatch, ack: TxnAck): void;
  applied(frame: AppliedFrame): void;
}

export function createMirror(page: PageJson): Mirror {
  const blocks = new Map<BlockId, MirroredBlock>();
  for (const { id, type, frame, order, data } of page.blocks) blocks.set(id, { type, frame, order, data });
  return {
    get: (block) => blocks.get(block),
    floating(block) {
      const frame = blocks.get(block)?.frame;
      return frame?.x !== undefined && frame.y !== undefined;
    },
    sent(batch, ack) {
      for (const edit of batch.edits) {
        if (edit.edit === 'insertBlock') {
          const { id, type, frame, data } = edit.block;
          blocks.set(id, { type, frame, order: ack.orderKeys[id] ?? '', data });
        } else if (edit.edit === 'patchBlock') {
          const found = blocks.get(edit.block);
          if (found && edit.data) found.data = applyMergePatch(found.data, edit.data);
        } else if (edit.edit === 'moveBlock') {
          const found = blocks.get(edit.block);
          if (!found) continue;
          if (edit.frame === null) delete found.frame;
          else if (edit.frame) found.frame = { ...found.frame, ...edit.frame };
          found.order = ack.orderKeys[edit.block] ?? found.order;
        } else if (edit.edit === 'deleteBlocks') {
          edit.blocks.forEach((id) => blocks.delete(id));
        }
      }
    },
    applied(frame) {
      for (const { id, type, frame: at, order, data } of frame.blocks) blocks.set(id, { type, frame: at, order, data });
      frame.removed.forEach((id) => blocks.delete(id));
    },
  };
}
