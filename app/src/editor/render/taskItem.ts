// A task item's marker and checkbox. The editor's node view and the static render build the same elements, so nothing
// moves when an editor mounts, and the box is there for a screen reader before it does.
import type { Node as PMNode } from '@tiptap/pm/model';
import { t } from '../../strings/t';
import styles from '../extensions/content.module.css';

/** The words of an item, for its checkbox's name. */
export function itemText(node: PMNode): string {
  return node.firstChild?.textContent.trim() || t('editor.list.emptyTask');
}

/** Makes `item` a task item: the marker holding its checkbox, then the body that holds the content. */
export function taskElements(item: HTMLElement) {
  const document = item.ownerDocument;
  item.className = styles.task;
  const marker = document.createElement('span');
  marker.className = styles.taskBox;
  marker.contentEditable = 'false';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.tabIndex = -1;
  marker.append(box);
  const body = document.createElement('div');
  body.className = styles.taskBody;
  body.append(...item.childNodes);
  item.append(marker, body);
  return { marker, box, body };
}
