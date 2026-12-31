// What the ink view needs from the page view. Phase 4's seams live in features/page, which other features may not
// import, so features/page/registrations/ink.ts hands them over when it installs the ink view. The types here are the
// parts the ink view uses, so the page view's real objects fit them as they are.
import type { AppliedFrame, BlockJson, EditBatch, OpenPage, PageViewJson, TxnAck } from '../../../services/pages/types';
import type { InkRecognition, InkStroke as IntelStroke, TidyOperation, TidyPlan } from '../../../services/intel';
import type { PaperLattice } from '../../../core/paperLattice';
import type { Sheets } from '../space';

export interface InkCamera {
  readonly zoom: number;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly dpr: number;
  /** The viewport's client rectangle, CSS px. */
  readonly viewport: { x: number; y: number; w: number; h: number };
  readonly gesture: string | null;
  readonly seq: number;
}

export interface InkViewport {
  /** The scroller. */
  readonly viewport: HTMLElement;
  /** The page, in page units, scaled by the zoom. */
  readonly world: HTMLElement;
  camera(): InkCamera;
  onCamera(listener: (camera: InkCamera) => void): () => void;
  toWorld(clientX: number, clientY: number): { x: number; y: number };
  holdCamera(reason: string): () => void;
  setZoom(zoom: number, focus?: { x: number; y: number }): void;
}

export interface InkRouterContext {
  readonly camera: InkCamera;
  readonly activeTool: string;
  toWorld(clientX: number, clientY: number): { x: number; y: number };
  capture(pointerId: number): void;
}

export interface InkPointerTool {
  readonly id: string;
  readonly priority: number;
  accepts(event: PointerEvent, ctx: InkRouterContext): boolean;
  down(event: PointerEvent, ctx: InkRouterContext): 'claim' | 'watch';
  move?(events: readonly PointerEvent[], ctx: InkRouterContext): 'claim' | 'watch' | 'release';
  up?(event: PointerEvent, ctx: InkRouterContext): void;
  /** `event` is the pointer that ended, when one did; without it, every pointer the tool holds ends. */
  cancel?(ctx: InkRouterContext, event?: PointerEvent): void;
}

export interface InkQueue {
  send(batch: EditBatch): Promise<TxnAck>;
  undo(): Promise<void>;
  redo(): Promise<void>;
  /** What the page's queue flushes before another edit, an undo, a page switch, and exit. */
  track?(handle: {
    block: string;
    pending(): boolean;
    flush(): Promise<void>;
    composing(): boolean;
    compositionDone(): Promise<void>;
  }): () => void;
  /** Hears each undo and redo frame once it is applied. */
  onStep?(listener: (frame: AppliedFrame) => void): () => void;
}

export interface InkBlockLayer {
  blocks(): readonly BlockJson[];
  block(id: string): BlockJson | null;
  upsert(block: BlockJson): void;
  /** Takes a block out of the page view at once, as a delete does before the core answers. */
  remove?(id: string): void;
  view(id: string): { readonly element: HTMLElement; measure(): { x: number; y: number; w: number; h: number } } | null;
}

export interface InkSelection {
  readonly blocks: readonly string[];
  readonly strokes: readonly string[];
  /** The lasso's own path, in page units, when the lasso made the selection. */
  readonly lasso?: readonly { readonly x: number; readonly y: number }[];
}

/** A store the ink view reads and follows, but never sets. */
export interface Watched<T> {
  get(): T;
  subscribe(listener: () => void): () => void;
}

/** Typed text under the pen: where a point falls, the words around it, and the edits the pen can ask for. */
export interface TextEditing {
  /** The text block under a client point, with the editor position there. */
  hit(clientX: number, clientY: number): Promise<{ block: string; pos: number; top: number; bottom: number } | null>;
  /** The whole words between two positions of one paragraph, with the space that goes with them. */
  words(block: string, a: number, b: number): Promise<{ from: number; to: number; text: string } | null>;
  remove(block: string, from: number, to: number): Promise<boolean>;
  insert(block: string, pos: number, text: string): Promise<boolean>;
  split(block: string, pos: number): Promise<boolean>;
  select(block: string, from: number, to: number): Promise<boolean>;
  /** Undoes the last text edit of a block. */
  undo(block: string): Promise<void>;
  /** The paragraph at a position: where its text starts, its text, and the caret's offset in it when the caret is there. */
  paragraph?(block: string, pos: number): Promise<{ start: number; text: string; caret: number | null } | null>;
  /** The typed text the person has selected, with its math, and where it sits. Null when nothing is selected. */
  selection?(): Promise<SelectedText | null>;
}

/** A run of selected text: plain text, or the LaTeX of an equation. */
export type SelectedRun =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'math'; readonly latex: string; readonly display: boolean };

export interface SelectedText {
  readonly block: string;
  readonly from: number;
  readonly to: number;
  readonly runs: readonly SelectedRun[];
  /** The top left of the selection's first line, client px. */
  readonly start: { readonly x: number; readonly y: number };
  /** The text block's box, client px. */
  readonly rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  /** The typed text's size, in page units. */
  readonly fontSize: number;
}

/** The page view's seams, as features/page/registrations/ink.ts passes them. */
export interface InkHost {
  registerPointerTool(def: InkPointerTool): () => void;
  setActiveTool(id: string): void;
  readonly viewport: Watched<InkViewport | null>;
  readonly queue: Watched<InkQueue | null>;
  readonly page: Watched<OpenPage | null>;
  readonly layer: Watched<InkBlockLayer | null>;
  readonly selection: Watched<InkSelection>;
  select(next: InkSelection, options?: { announce?: boolean }): void;
  /** Hears whether the selection frame shows, so Phase 4 leaves off its own grip and width handle for what it frames. */
  frameShown?(shown: boolean): void;
  /** Runs one of Phase 4's object commands on the selected blocks. */
  objectCommand(command: 'delete'): void;
  /** Reading and tidying handwriting through the on-device recognizer. Absent when the page has none to offer. */
  handwriting?: {
    /** Null when the person said not now, or reading failed. */
    recognize(strokes: IntelStroke[], ask?: boolean): Promise<InkRecognition | null>;
    /** Asks once to turn handwriting reading on when it is off. True when it is on. */
    ensure?(): Promise<boolean>;
    tidy(strokes: IntelStroke[], recognition: InkRecognition, operation: TidyOperation): Promise<TidyPlan | null>;
  };
  /** Editing the typed text where the pen is. Absent when the page has no text editor to offer. */
  text?: TextEditing;
  /** The page's recordings, so replay can play the sound along. Absent when the page has none to offer. */
  audio?: {
    /** Plays the recording from the moment the first of these strokes was written. False when there is none. */
    playFrom(ids: readonly string[]): Promise<boolean>;
    pause(): void;
    setSpeed?(speed: number): void;
  };
  /** The lines of the shown page's paper, which lines, arrows, and shapes snap to. Absent or null for plain paper. */
  readonly paper?: Watched<PaperLattice | null>;
  /** The sheets of a paginated page, so pushed content lands on the next sheet. Absent in the flow and freeform views. */
  sheets?(): Sheets | null;
}

/**
 * Follows the page view through every change this window did not just send: another window's frames, and its own undo
 * and redo. A store kept from the view, such as the groups, would otherwise miss an undone ungroup (Beta 5 walk W2-6).
 */
export function followView(page: OpenPage, queue: InkQueue | null, listener: (view: PageViewJson) => void): () => void {
  const heard = (frame: AppliedFrame) => {
    if (frame.page?.view) listener(frame.page.view);
  };
  const stops = [page.onFrame(heard), queue?.onStep?.(heard)];
  return () => stops.forEach((stop) => stop?.());
}
