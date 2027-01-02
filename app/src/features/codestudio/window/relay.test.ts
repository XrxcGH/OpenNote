// The popped studio edits the main window's project block through the relay.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Channel, RelayMessage } from './relay';
import { inPoppedWindow, readRelay, remoteSource, serveRelay } from './relay';
import type { ProjectSource } from './source';

/** Two ends of one channel, delivering on a later turn as BroadcastChannel does. */
function pair(): [Channel, Channel] {
  const make = (): Channel & { other?: Channel & { target: EventTarget }; target: EventTarget } => {
    const target = new EventTarget();
    const end = {
      target,
      postMessage(message: RelayMessage) {
        const other = end.other!;
        setTimeout(() => other.target.dispatchEvent(new MessageEvent('message', { data: message })), 0);
      },
      addEventListener: (type: 'message', listener: (event: MessageEvent) => void) =>
        target.addEventListener(type, listener as EventListener),
      removeEventListener: (type: 'message', listener: (event: MessageEvent) => void) =>
        target.removeEventListener(type, listener as EventListener),
      close: () => {},
    } as Channel & { other?: Channel & { target: EventTarget }; target: EventTarget };
    return end;
  };
  const a = make();
  const b = make();
  a.other = b;
  b.other = a;
  return [a, b];
}

/** A block source as the main window's is: a patch changes its data without telling its own listeners. */
function memorySource(block: string, data: Record<string, unknown>) {
  const listeners = new Set<() => void>();
  const patches: Record<string, unknown>[] = [];
  let gone = false;
  const source: ProjectSource = {
    key: block,
    kind: 'block',
    data: () => data,
    readOnly: () => gone,
    patch(patch) {
      if (gone) return;
      patches.push(patch);
      data = { ...data, ...patch };
    },
    live: () => !gone,
    onLeave: () => () => {},
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: vi.fn(),
  };
  return {
    source,
    patches,
    change: (next: Record<string, unknown>) => ((data = next), listeners.forEach((l) => l())),
    leave: () => ((gone = true), listeners.forEach((l) => l())),
  };
}

/** One channel shared by several windows: each message reaches every other end, on a later turn. */
function hub(count: number): Channel[] {
  const targets = Array.from({ length: count }, () => new EventTarget());
  return targets.map((target) => ({
    postMessage(message: RelayMessage) {
      for (const other of targets) {
        if (other !== target) setTimeout(() => other.dispatchEvent(new MessageEvent('message', { data: message })), 0);
      }
    },
    addEventListener: (type: 'message', listener: (event: MessageEvent) => void) =>
      target.addEventListener(type, listener as EventListener),
    removeEventListener: (type: 'message', listener: (event: MessageEvent) => void) =>
      target.removeEventListener(type, listener as EventListener),
    close: () => {},
  }));
}

const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

afterEach(() => vi.unstubAllGlobals());

describe('the pop-out relay', () => {
  it('opens a block, sends patches to the page, and hears newer data', async () => {
    const [main, popped] = pair();
    const held = memorySource('b1', { name: 'One' });
    const stop = serveRelay(main, (block) => (block === 'b1' ? held.source : null));
    const remote = await remoteSource('b1', popped);
    expect(remote?.data()).toEqual({ name: 'One' });
    remote!.patch({ name: 'Two' }, 'fallback');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(held.patches).toEqual([{ name: 'Two' }]);
    const heard = vi.fn();
    remote!.subscribe(heard);
    held.change({ name: 'Three' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(heard).toHaveBeenCalled();
    expect(remote!.data()).toEqual({ name: 'Three' });
    remote!.dispose();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(held.source.dispose).toHaveBeenCalled();
    stop();
  });

  it('answers null for a block the main window does not have, or when no one answers', async () => {
    const [main, popped] = pair();
    serveRelay(main, () => null);
    expect(await remoteSource('nope', popped)).toBeNull();
    const [, alone] = pair();
    expect(await remoteSource('b1', alone, 20)).toBeNull();
  });

  it('answers each patch with the data the page has, so the popped studio sees its text as sent', async () => {
    const [main, popped] = pair();
    const held = memorySource('b1', { name: 'One' });
    serveRelay(main, () => held.source);
    const remote = (await remoteSource('b1', popped))!;
    const heard = vi.fn();
    remote.subscribe(heard);
    remote.patch({ name: 'Two' }, 'fallback');
    await turn();
    await turn();
    expect(remote.data()).toEqual({ name: 'Two' });
    expect(heard).toHaveBeenCalled();
  });

  it('refuses a patch once the page closed, and finds the block again when it comes back', async () => {
    const [main, popped] = pair();
    let held = memorySource('b1', { name: 'One' });
    const shown = new Set<() => void>();
    serveRelay(
      main,
      () => (held.source.live() ? held.source : null),
      (listener) => (shown.add(listener), () => shown.delete(listener)),
    );
    const remote = (await remoteSource('b1', popped))!;
    held.leave();
    await turn();
    expect(remote.readOnly()).toBe(true);
    remote.patch({ name: 'Lost' }, 'fallback');
    await turn();
    await turn();
    expect(held.patches).toEqual([]);
    expect(remote.data()).toEqual({ name: 'One' });

    held = memorySource('b1', { name: 'One' });
    shown.forEach((listener) => listener());
    await turn();
    expect(remote.readOnly()).toBe(false);
    remote.patch({ name: 'Two' }, 'fallback');
    await turn();
    expect(held.patches).toEqual([{ name: 'Two' }]);
  });

  it('knows the window the desktop shell opens for the studio, which has no ?tool= in its address', () => {
    vi.stubGlobal('window', { __OPENNOTE_TOOL__: 'code', location: { search: '' } });
    expect(inPoppedWindow()).toBe(true);
    vi.stubGlobal('window', { __OPENNOTE_TOOL__: 'timers', location: { search: '' } });
    expect(inPoppedWindow()).toBe(false);
    vi.stubGlobal('window', { location: { search: '?tool=code' } });
    expect(inPoppedWindow()).toBe(true);
    vi.stubGlobal('window', { location: { search: '' } });
    expect(inPoppedWindow()).toBe(false);
  });

  it('drops malformed messages', () => {
    expect(readRelay({ kind: 'patch', block: 'b', data: [] })).toBeNull();
    expect(readRelay({ kind: 'data', block: 1, data: {} })).toBeNull();
    expect(readRelay({ kind: 'other', block: 'b' })).toBeNull();
    expect(readRelay({ kind: 'open', block: 'b' })).toEqual({ kind: 'open', block: 'b' });
  });
});

describe('closing OpenNote with a popped studio', () => {
  it('asks it for the text it still holds, and waits until that reached the page', async () => {
    const own = new EventTarget();
    vi.stubGlobal('window', own);
    const [main, popped] = pair();
    const held = memorySource('b1', { name: 'One' });
    const stop = serveRelay(main, () => held.source);
    const remote = (await remoteSource('b1', popped))!;
    remote.onLeave(() => remote.patch({ name: 'Typed just now' }, 'fallback'));
    const waits: Promise<void>[] = [];
    own.dispatchEvent(new CustomEvent('opennote:codestudio-exiting', { detail: { waits } }));
    await Promise.all(waits);
    expect(held.patches).toEqual([{ name: 'Typed just now' }]);
    remote.dispose();
    stop();
  });
});

describe('the pop-out relay with several windows', () => {
  it.each([
    ['before', 'after'],
    ['after', 'before'],
  ])(
    'opens the block when a window without it also answers (that window serving %s the one with the block)',
    async (order) => {
      const [popped, first, second] = hub(3);
      const held = memorySource('b1', { name: 'One' });
      // Every window serves the relay: the one with the block, and one without it (a page window, quick capture).
      const withBlock = order === 'before' ? second! : first!;
      const without = order === 'before' ? first! : second!;
      serveRelay(without, () => null);
      serveRelay(withBlock, () => held.source);
      const remote = await remoteSource('b1', popped!);
      expect(remote?.data()).toEqual({ name: 'One' });

      // A patch is answered with "missing" by the window without the block: the popped studio still hears the page.
      remote!.patch({ name: 'Two' }, 'fallback');
      await turn();
      await turn();
      const heard = vi.fn();
      remote!.subscribe(heard);
      held.change({ name: 'Three' });
      await turn();
      expect(heard).toHaveBeenCalled();
      expect(remote!.data()).toEqual({ name: 'Three' });
    },
  );
});

describe('the popped studio and a main window that cannot take its text (gap V2-5)', () => {
  it('says why the block is read-only: its page closed, or the block left the page (gap V2-5)', async () => {
    const [main, popped] = pair();
    const held = memorySource('b1', { name: 'One' });
    let removed = false;
    held.source.removed = () => removed;
    serveRelay(main, () => held.source);
    const remote = (await remoteSource('b1', popped))!;
    expect(remote.live()).toBe(true);
    removed = true;
    held.change({ name: 'One' });
    await turn();
    expect(remote.removed?.()).toBe(true);
    expect(remote.readOnly()).toBe(true);
    removed = false;
    held.leave();
    await turn();
    expect(remote.live()).toBe(false);
    expect(remote.removed?.()).toBe(false);
    expect(remote.lostNotice?.()).toBeNull();
  });

  it('turns read-only with a notice when no answer follows a patch, and back when one comes', async () => {
    const [main, popped] = pair();
    const held = memorySource('b1', { name: 'One' });
    const stop = serveRelay(main, () => held.source);
    const remote = (await remoteSource('b1', popped, 30))!;
    const heard = vi.fn();
    remote.subscribe(heard);
    stop();
    remote.patch({ name: 'Two' }, 'fallback');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(heard).toHaveBeenCalled();
    expect(remote.live()).toBe(false);
    expect(remote.readOnly()).toBe(true);
    expect(remote.lostNotice?.()).toBe(
      'The main window does not answer, so the project is read-only here. Your text is kept as not sent.',
    );
    serveRelay(main, () => held.source);
    remote.patch({ name: 'Two' }, 'fallback');
    await turn();
    await turn();
    expect(remote.live()).toBe(true);
    expect(remote.readOnly()).toBe(false);
  });

  it('keeps waiting for the main window after another window says it has no such block', async () => {
    const [main, other, popped] = hub(3);
    serveRelay(other!, () => null);
    const held = memorySource('b1', { name: 'One' });
    // The main window answers late, as it does while it still loads the studio's chunk.
    const slow: Channel = {
      ...main!,
      addEventListener: (type, listener) =>
        main!.addEventListener(type, (event) => setTimeout(() => listener(event), 300)),
    };
    serveRelay(slow, () => held.source);
    const remote = await remoteSource('b1', popped!, 2000);
    expect(remote?.data()).toEqual({ name: 'One' });
  });
});
