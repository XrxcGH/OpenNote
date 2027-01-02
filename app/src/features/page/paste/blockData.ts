// What a copied text box carries beside its Markdown, and the new line IDs a pasted copy takes (SPEC 6.6).
import type { Node as PMNode } from '@tiptap/pm/model';
import { newId } from '../../../editor/ids';
import { updateElements } from '../../../editor/markdown/elements';
// eslint-disable-next-line opennote/feature-boundaries -- The search index pulls the whole feature into start-up; this model file is small.
import { listElements, readLineData } from '../../search/elements/model';

/**
 * The data the core has for a text box, with the IDs, tags, checked boxes, and paragraph formatting its document
 * shows now. A document that never loaded them has no IDs, and then the core's data is the whole truth.
 */
export function copiedData(held: Record<string, unknown> | undefined, doc: PMNode): Record<string, unknown> {
  if (!listElements(doc).some((ref) => ref.node.attrs.id != null)) return { ...held };
  const seen = new Set<unknown>();
  const named = updateElements(doc, (node) => {
    const own = node.attrs.id as string | null;
    const id = own && !seen.has(own) ? own : newId();
    seen.add(id);
    return { id };
  });
  return { ...held, ...readLineData(named) };
}

/** The data with a new ID for every line whose ID is in `taken`, everywhere the data names it. */
export function freshIds(data: Record<string, unknown>, taken: ReadonlySet<string>): Record<string, unknown> {
  const ids = Array.isArray(data.ids) ? (data.ids as string[]) : [];
  const renamed = new Map(ids.filter((id) => taken.has(id)).map((id) => [id, newId()]));
  if (renamed.size === 0) return { ...data };
  const name = (id: string) => renamed.get(id) ?? id;
  const keyed = (value: unknown) =>
    Object.fromEntries(Object.entries((value ?? {}) as Record<string, unknown>).map(([id, held]) => [name(id), held]));
  const out: Record<string, unknown> = { ...data, ids: ids.map(name) };
  if (Array.isArray(data.checked)) out.checked = (data.checked as string[]).map(name);
  for (const field of ['tags', 'styles', 'paras']) if (data[field]) out[field] = keyed(data[field]);
  return out;
}
