// The image block (Phase 4 ARCHITECTURE.md sections 12.3 to 12.5, owner: WP5). The image sits in a clipping frame
// at the size the asset table gives, so layout never shifts and the page never decodes an image to learn its size.
// The crop is plain layout in percent, so every WebView and print show the same part. A selected image shows its
// handles, a small toolbar, and a "No alt text" badge when it has neither a description nor the decorative mark.
import '../images/text';
import type { AssetJson, BlockJson, Frame } from '../../../services/pages/types';
import { t } from '../../../strings/t';
import { assetTable } from '../images/assets';
import type { AssetTable } from '../images/assets';
import { assetFileMissing } from '../images/missingAsset';
import { arrowStep, ownsItsDrag, trackDrag } from '../images/drag';
import type { Crop, Handle, Rect } from '../images/geometry';
import { cropOf, FREEFORM_MAX_WIDTH, HANDLES, heightFor, initialSize, resizeRect } from '../images/geometry';
import { shownImageIds } from '../images/shown';
import { MAX_WRAP_GAP, mergeData, wrapGapOf, wrapOf, wrapPatch } from '../images/wrap';
import type { Wrap } from '../images/wrap';
import { readingLock } from '../qol/stores';
import styles from '../images/images.module.css';
import { pageSelection, selectOnPage } from '../seams/selectionStore';
import blockStyles from './blocks.module.css';
import type { BlockRenderContext, BlockRendererDef, BlockView } from './types';

/** What the image commands reach through a shown image. */
export interface ImageHandle {
  readonly id: string;
  readonly ctx: BlockRenderContext;
  readonly element: HTMLElement;
  block(): BlockJson;
  asset(): AssetJson | null;
  /** The frame as shown, in page units. */
  rect(): Rect;
  floating(): boolean;
  /** The image element and its frame, for crop mode. */
  parts(): { frame: HTMLElement; picture: HTMLImageElement | null };
  setCropping(on: boolean): void;
  /** How text wraps around the image. */
  wrap(): Wrap;
  setWrap(wrap: Wrap): void;
  /** Shows a change sent from here at once, in this view and in the block layer, before the core answers. */
  showChange(change: { data?: Record<string, unknown>; frame?: Frame }): void;
}

const shownImages = new Map<string, ImageHandle>();

/** The shown image with this block ID. */
export function imageHandle(id: string): ImageHandle | null {
  return shownImages.get(id) ?? null;
}

/** The one selected image, if exactly one image is selected. */
export function selectedImage(): ImageHandle | null {
  const { blocks, strokes } = pageSelection.get();
  return blocks.length === 1 && strokes.length === 0 ? imageHandle(blocks[0]) : null;
}

const assetOf = (block: BlockJson) => (typeof block.data.asset === 'string' ? block.data.asset : null);
const altOf = (block: BlockJson) => (typeof block.data.alt === 'string' ? block.data.alt : '');
const decorativeOf = (block: BlockJson) => block.data.decorative === true;

/** The accessible name: the description, "Decorative image", or "Image, no description". */
export function imageLabel(block: BlockJson): string {
  if (decorativeOf(block)) return t('images.decorativeLabel');
  const alt = altOf(block).trim();
  return alt ? t('images.label', { alt }) : t('images.unnamed');
}

const isFloating = (frame: Frame | undefined) => frame?.x !== undefined && frame?.y !== undefined;
/** The smallest frame that holds a missing image's name and its message. */
const PLACEHOLDER_MIN = { w: 200, h: 72 };
const px = (value: number) => `${Math.round(value * 100) / 100}px`;

/** The shown size: the frame's, or the asset's at the screen's density for an image that has none yet. */
function shownSize(block: BlockJson, asset: AssetJson | null, crop: Crop | null): { w: number; h: number } {
  const pixels = asset?.width && asset?.height ? { width: asset.width, height: asset.height } : null;
  const fallback = pixels
    ? initialSize(
        { width: pixels.width * (crop?.w ?? 1), height: pixels.height * (crop?.h ?? 1) },
        { dpr: window.devicePixelRatio || 1, maxWidth: FREEFORM_MAX_WIDTH },
      )
    : { w: 240, h: 180 };
  const w = block.frame?.w ?? fallback.w;
  const h = block.frame?.h ?? (pixels ? heightFor(w, pixels, crop) : (w * fallback.h) / fallback.w);
  return { w, h };
}

function layoutPicture(picture: HTMLImageElement, crop: Crop | null): void {
  const whole = crop ?? { x: 0, y: 0, w: 1, h: 1 };
  picture.style.inlineSize = `${100 / whole.w}%`;
  picture.style.blockSize = `${100 / whole.h}%`;
  picture.style.left = `${(-100 * whole.x) / whole.w}%`;
  picture.style.top = `${(-100 * whole.y) / whole.h}%`;
}

class ImageView implements BlockView, ImageHandle {
  readonly element = document.createElement('div');
  readonly editRoot = null;
  readonly id: string;
  private readonly frameElement: HTMLElement;
  private readonly assets: AssetTable;
  private picture: HTMLImageElement | null = null;
  private placeholder: HTMLElement | null = null;
  /** Why the picture can't show: its file is gone, or the file is there but can't be read. */
  private failed: false | 'missing' | 'unreadable' = false;
  private cropping = false;
  private chrome: HTMLElement[] = [];
  /** Counts refreshes, so a toolbar that loads late never joins a newer one. */
  private chromeGeneration = 0;
  private readonly stops: (() => void)[] = [];

  constructor(
    private current: BlockJson,
    readonly ctx: BlockRenderContext,
  ) {
    this.id = current.id;
    this.assets = assetTable(ctx.page);
    const element = this.element;
    element.className = `${blockStyles.block} ${styles.image}`;
    element.setAttribute('role', 'group');
    element.tabIndex = 0;
    element.dataset.blockId = current.id;
    element.dataset.scope = 'pageObject';
    element.dataset.appMenu = 'page.image';
    this.frameElement = element.appendChild(document.createElement('div'));
    this.frameElement.className = styles.frame;
    // The picture is the block's body: dragging it moves the image in Select and type, as a grip moves a text box
    // (objects/objectsTool.ts). A click still selects it, and the handles at its edges still resize it.
    this.frameElement.dataset.blockDrag = '';
    element.addEventListener('pointerdown', (event) => this.onPointerDown(event));
    element.addEventListener('dblclick', () => {
      if (this.editable()) void import('../images/cropMode').then(({ startCrop }) => startCrop(this));
    });
    this.stops.push(
      this.assets.onChange((id) => {
        if (id !== assetOf(this.current)) return;
        this.failed = false;
        this.render();
      }),
      pageSelection.subscribe(() => this.refreshChrome()),
      readingLock.subscribe(() => this.refreshChrome()),
    );
    shownImages.set(this.id, this);
    shownImageIds.add(this.id);
    this.render();
  }

  block(): BlockJson {
    return this.current;
  }

  asset(): AssetJson | null {
    const id = assetOf(this.current);
    return id ? this.assets.get(id) : null;
  }

  floating(): boolean {
    return isFloating(this.current.frame);
  }

  parts() {
    return { frame: this.frameElement, picture: this.picture };
  }

  wrap(): Wrap {
    return this.floating() ? 'alone' : wrapOf(this.current.data);
  }

  /** Changes how text wraps, as one undo step. Only flowing images wrap. */
  setWrap(wrap: Wrap): void {
    if (this.floating() || !this.editable()) return;
    const patch = wrapPatch(wrap, wrapGapOf(this.current.data));
    this.showChange({ data: patch });
    void this.ctx.sync.send({ edits: [{ edit: 'patchBlock', block: this.id, data: patch }] }).catch(() => undefined);
  }

  showChange(change: { data?: Record<string, unknown>; frame?: Frame }): void {
    const next: BlockJson = { ...this.current };
    if (change.data) next.data = mergeData(this.current.data, change.data);
    if (change.frame) next.frame = change.frame;
    // The layer keeps its own copy of the block, which commands such as Size and position read.
    if (this.ctx.local) this.ctx.local(next);
    else this.update(next);
  }

  setCropping(on: boolean): void {
    this.cropping = on;
    this.element.classList.toggle(styles.cropping, on);
    this.refreshChrome();
  }

  update(next: BlockJson): void {
    if (next.data.asset !== this.current.data.asset) this.failed = false;
    this.current = next;
    this.render();
  }

  measure() {
    const shown = this.rect();
    return { x: shown.x, y: shown.y, w: this.element.offsetWidth || shown.w, h: this.element.offsetHeight || shown.h };
  }

  rect(): Rect {
    const block = this.current;
    const size = shownSize(block, this.asset(), cropOf(block.data));
    return {
      x: block.frame?.x ?? this.element.offsetLeft,
      y: block.frame?.y ?? this.element.offsetTop,
      w: this.frameElement.offsetWidth || size.w,
      h: this.frameElement.offsetHeight || size.h,
    };
  }

  destroy(): void {
    this.stops.forEach((stop) => stop());
    if (shownImages.get(this.id) === this) {
      shownImages.delete(this.id);
      shownImageIds.delete(this.id);
    }
    this.element.remove();
  }

  private editable(): boolean {
    const { lock } = this.current;
    return !this.ctx.reading && !this.ctx.page.readOnly && !readingLock.get() && lock !== 'all' && lock !== 'position';
  }

  private render(): void {
    const block = this.current;
    const id = assetOf(block);
    const asset = this.asset();
    const crop = cropOf(block.data);
    const floating = this.floating();
    this.element.classList.toggle(blockStyles.floating, floating);
    this.element.style.left = floating ? px(block.frame!.x!) : '';
    this.element.style.top = floating ? px(block.frame!.y!) : '';
    const shows = asset !== null && !!id && !this.failed;
    const size = shownSize(block, asset, crop);
    // A placeholder is never smaller than its two lines of text (walk 12 T2-E02-9).
    this.showSize(
      shows ? size : { w: Math.max(size.w, PLACEHOLDER_MIN.w), h: Math.max(size.h, PLACEHOLDER_MIN.h) },
      floating,
    );
    if (shows) this.showPicture(asset, id);
    else this.showPlaceholder(asset);
    if (this.picture) layoutPicture(this.picture, crop);
    this.showWrap();
    const label = imageLabel(block);
    this.element.setAttribute('aria-label', this.failed === 'missing' ? t('images.missingLabel', { label }) : label);
    this.element.dataset.lock = block.lock ?? '';
    this.refreshChrome();
  }

  /** Text wrap, for a flowing image on a page that is not in the compact Reading view. */
  private showWrap(): void {
    const wrap = this.ctx.reading || !this.ctx.host.flag('page.wrapImages') ? 'alone' : this.wrap();
    if (wrap === 'alone') delete this.element.dataset.wrap;
    else this.element.dataset.wrap = wrap;
    this.element.style.setProperty('--wrap-gap', wrap === 'alone' ? '' : `${wrapGapOf(this.current.data)}px`);
    const world = this.ctx.viewport.world;
    // Paragraphs beside a float can not be paint-contained, or their lines would not wrap around it.
    if (wrap === 'left' || wrap === 'right') world.dataset.wrapActive = '';
    else if (!world.querySelector('[data-wrap="left"], [data-wrap="right"]')) delete world.dataset.wrapActive;
  }

  private startGapDrag(event: PointerEvent, side: 'left' | 'right'): void {
    const start = wrapGapOf(this.current.data);
    let gap = start;
    trackDrag(
      event,
      this.ctx.viewport.camera().zoom || 1,
      (dx) => {
        gap = Math.min(MAX_WRAP_GAP, Math.max(0, Math.round(start + (side === 'left' ? dx : -dx))));
        this.element.style.setProperty('--wrap-gap', `${gap}px`);
      },
      () => gap !== start && this.sendGap(gap),
    );
  }

  private sendGap(gap: number): void {
    const patch = wrapPatch(this.wrap(), gap);
    this.showChange({ data: patch });
    void this.ctx.sync
      .send({
        edits: [{ edit: 'patchBlock', block: this.id, data: patch }],
        coalesce: { kind: 'drag', target: `${this.id}:gap` },
      })
      .catch(() => undefined);
  }

  private gapByKey(event: KeyboardEvent, side: 'left' | 'right'): void {
    const step = arrowStep(event, event.shiftKey ? 1 : 4);
    if (!step) return;
    const grow = side === 'left' ? step[0] : -step[0];
    if (grow !== 0) this.sendGap(wrapGapOf(this.current.data) + grow);
  }

  /** A flowing image keeps its ratio when the column is narrower than its width. */
  private showSize(size: { w: number; h: number }, floating: boolean): void {
    const style = this.frameElement.style;
    style.inlineSize = px(size.w);
    style.blockSize = floating ? px(size.h) : '';
    style.aspectRatio = floating ? '' : `${size.w} / ${size.h}`;
  }

  /** The file's name and why it doesn't show, or the syncing message while the page lists no file yet. */
  private showPlaceholder(asset: AssetJson | null): void {
    this.picture?.remove();
    this.picture = null;
    if (!this.placeholder) {
      this.placeholder = this.frameElement.appendChild(document.createElement('div'));
      this.placeholder.className = styles.placeholder;
    }
    const alt = altOf(this.current).trim();
    this.element.toggleAttribute('data-missing', this.failed === 'missing');
    if (!asset || !this.failed) {
      this.placeholder.textContent = alt ? `${alt} (${t('images.missing')})` : t('images.missing');
      return;
    }
    const name = document.createElement('span');
    name.className = styles.placeholderName;
    name.textContent = asset.name || alt;
    const why = document.createElement('span');
    why.textContent = t(this.failed === 'missing' ? 'images.fileMissing' : 'images.unreadable');
    this.placeholder.replaceChildren(name, why);
  }

  /** A picture that can't load: its file is gone, or it can't be read. */
  private async onPictureError(): Promise<void> {
    const id = assetOf(this.current);
    if (!id || this.failed) return;
    this.failed = 'unreadable';
    this.render();
    if (!(await assetFileMissing(this.ctx.page, id)) || assetOf(this.current) !== id) return;
    this.failed = 'missing';
    this.render();
  }

  private showPicture(asset: AssetJson, id: string): void {
    this.placeholder?.remove();
    this.placeholder = null;
    const src = this.ctx.page.assetUrl(id);
    if (!this.picture) {
      const picture = this.frameElement.appendChild(document.createElement('img'));
      picture.className = styles.picture;
      picture.decoding = 'async';
      picture.loading = 'lazy';
      picture.draggable = false;
      picture.addEventListener('error', () => void this.onPictureError());
      this.picture = picture;
    }
    if (this.picture.getAttribute('src') !== src) this.picture.src = src;
    if (asset.width) this.picture.width = asset.width;
    if (asset.height) this.picture.height = asset.height;
    this.picture.alt = decorativeOf(this.current) ? '' : altOf(this.current);
  }

  private onPointerDown(event: PointerEvent): void {
    if (this.cropping || event.button !== 0) return;
    const { blocks } = pageSelection.get();
    const extend = event.shiftKey || event.ctrlKey;
    if (!blocks.includes(this.id) || extend) {
      selectOnPage({ blocks: extend ? [...new Set([...blocks, this.id])] : [this.id], strokes: [] });
    }
    this.element.focus({ preventScroll: true });
  }

  private sendFrame(next: Rect): void {
    const block = this.current;
    const rotate = block.frame?.rotate ? { rotate: block.frame.rotate } : {};
    const frame: Frame = this.floating() ? { x: next.x, y: next.y, w: next.w, h: next.h, ...rotate } : { w: next.w };
    this.showChange({ frame });
    void this.ctx.sync
      .send({ edits: [{ edit: 'moveBlock', block: this.id, frame }], coalesce: { kind: 'resize', target: this.id } })
      .catch(() => undefined);
  }

  private startResize(event: PointerEvent, handle: Handle): void {
    const start = this.rect();
    const floating = this.floating();
    let next = start;
    trackDrag(
      event,
      this.ctx.viewport.camera().zoom || 1,
      (dx, dy, moveEvent) => {
        next = resizeRect(start, handle, dx, dy, moveEvent.shiftKey);
        this.showSize(next, floating);
        if (!floating) return;
        this.element.style.left = px(next.x);
        this.element.style.top = px(next.y);
      },
      () => next !== start && this.sendFrame(next),
    );
  }

  private resizeByKey(event: KeyboardEvent, handle: Handle): void {
    const step = arrowStep(event, event.shiftKey ? 1 : 10);
    if (step) this.sendFrame(resizeRect(this.rect(), handle, step[0], step[1]));
  }

  private refreshChrome(): void {
    this.chrome.forEach((part) => part.remove());
    this.chrome = [];
    const generation = ++this.chromeGeneration;
    const selected = selectedImage()?.id === this.id;
    this.element.classList.toggle(styles.selected, selected);
    if (!selected || this.cropping) return;
    if (!altOf(this.current).trim() && !decorativeOf(this.current)) {
      const badge = this.frameElement.appendChild(document.createElement('span'));
      badge.className = styles.badge;
      badge.textContent = t('images.noAltBadge');
      badge.setAttribute('aria-hidden', 'true');
      this.chrome.push(badge);
    }
    if (!this.editable()) return;
    this.addHandles();
    this.addGapHandle();
    void import('../images/toolbar').then(({ imageToolbar }) => {
      if (generation !== this.chromeGeneration || !this.element.isConnected) return;
      const bar = imageToolbar(this);
      this.element.append(bar);
      this.chrome.push(bar);
    });
  }

  /** A wrapped image has a handle on the edge that faces the text, to change the gap. */
  private addGapHandle(): void {
    const wrap = this.wrap();
    if (wrap !== 'left' && wrap !== 'right') return;
    const button = ownsItsDrag(this.element.appendChild(document.createElement('button')));
    button.type = 'button';
    button.className = `${styles.handle} ${styles.gapHandle}`;
    button.dataset.side = wrap;
    button.tabIndex = -1;
    button.setAttribute('aria-label', t('pageExtras.wrap.gapHandle'));
    button.addEventListener('pointerdown', (event) => this.startGapDrag(event, wrap));
    button.addEventListener('keydown', (event) => this.gapByKey(event, wrap));
    this.chrome.push(button);
  }

  /** A flowing image has one corner handle and stores only its width. */
  private addHandles(): void {
    const handles = this.floating() ? HANDLES : (['se'] as const);
    for (const handle of handles) {
      const button = ownsItsDrag(this.element.appendChild(document.createElement('button')));
      button.type = 'button';
      button.className = `${styles.handle} ${styles[handle]}`;
      button.tabIndex = -1;
      button.setAttribute('aria-label', t('images.resizeHandle', { edge: t(`images.edges.${handle}`) }));
      button.addEventListener('pointerdown', (event) => this.startResize(event, handle));
      button.addEventListener('keydown', (event) => this.resizeByKey(event, handle));
      this.chrome.push(button);
    }
  }
}

export const imageBlockRenderer: BlockRendererDef = {
  id: 'image',
  types: ['image'],
  priority: 0,
  flag: 'page.images',
  create: (block, ctx) => new ImageView(block, ctx),
};
