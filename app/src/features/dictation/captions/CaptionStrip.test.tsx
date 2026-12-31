// The caption strip: closed until captions run, then the last phrases with the rough one, and a note when late.
import { act, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { renderUi } from '../../../test';
import { CaptionStrip } from './CaptionStrip';
import { EMPTY } from './model';
import { captionWords, captionsOpen } from './store';

afterEach(() => {
  captionsOpen.set(false);
  captionWords.set(EMPTY);
});

// The app's own strip can be in the body too: loading the test helpers registers the features, and the recording
// feature mounts it once its lazy chunks arrive. So each test looks only inside the strip it rendered.
const show = () => within(renderUi(<CaptionStrip />).container);

describe('the caption strip', () => {
  it('is not there until captions are running', () => {
    expect(show().queryByRole('region', { name: 'Live captions' })).toBeNull();
  });

  it('shows the finished phrases and the one being said, and updates as words come', async () => {
    captionsOpen.set(true);
    captionWords.set({ lines: ['Welcome back.'], partial: 'today we cover', behindMs: 0, heard: true });
    const region = await show().findByRole('region', { name: 'Live captions' });
    expect(region.textContent).toContain('Welcome back.');
    expect(region.textContent).toContain('today we cover');
    act(() =>
      captionWords.set({ lines: ['Welcome back.', 'Today we cover cells.'], partial: '', behindMs: 0, heard: true }),
    );
    expect(region.textContent).toContain('Today we cover cells.');
    expect(region.textContent).not.toContain('today we cover ');
  });

  it('says when this computer is running behind', async () => {
    captionsOpen.set(true);
    captionWords.set({ lines: ['Hello.'], partial: '', behindMs: 9000, heard: true });
    expect((await show().findByRole('status')).textContent).toBe('Captions are running behind on this computer.');
  });

  it('says it is waiting before anyone has spoken', async () => {
    captionsOpen.set(true);
    expect(await show().findByText('Listening for speech')).toBeTruthy();
  });
});
