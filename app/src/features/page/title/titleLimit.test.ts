// @vitest-environment jsdom
// The title field takes as much as the core does, and says so when it leaves the rest out.
import { expect, it, vi } from 'vitest';
import { showToast } from '../../../ui/toast';
import { createTitle, TITLE_MAX_CHARS } from './title';

vi.mock('../../../ui/toast', () => ({ showToast: vi.fn() }));

it('cuts a title over the core’s limit, counted by code point, and says so', () => {
  const send = vi.fn();
  const world = document.body.appendChild(document.createElement('div'));
  const band = createTitle(world, { title: '', changed: null, readOnly: false, send, enterPage: () => undefined });
  const type = (text: string) => {
    band.textbox.textContent = text;
    band.textbox.dispatchEvent(new Event('input'));
    band.textbox.dispatchEvent(new Event('blur'));
  };
  // Each of these is one character to the core and two UTF-16 units here.
  const full = '\u{1F600}'.repeat(TITLE_MAX_CHARS);
  type(full);
  expect(send).toHaveBeenLastCalledWith(full);
  expect(showToast).not.toHaveBeenCalled();
  type(`${full}x`);
  expect(band.textbox.textContent).toBe(full);
  expect(showToast).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});
