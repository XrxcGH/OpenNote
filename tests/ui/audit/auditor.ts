// The auditor: measures the surface the page shows now, saves a screenshot, and keeps the findings (see README.md).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, Request } from '@playwright/test';
import { cellName, slug } from './cells';
import type { Cell } from './cells';
import { measureLayout } from './measure';
import type { FindingKind } from './measure';

/** Where per-cell results go. The ratchet spec merges them. Set OPENNOTE_AUDIT_OUT to keep them elsewhere. */
export const OUT_DIR = process.env.OPENNOTE_AUDIT_OUT ?? join(import.meta.dirname, 'out');
/** Screenshots are saved only when a folder is named, so CI skips the cost. */
export const SHOTS_DIR = process.env.OPENNOTE_AUDIT_SHOTS ?? '';

export interface Finding {
  surface: string;
  kind: FindingKind;
  selector: string;
  detail: string;
  text?: string;
  /** The cells (size, theme, density) where it occurs. */
  cells: string[];
  screenshot?: string;
}

const isCode = (request: Request) => ['script', 'stylesheet'].includes(request.resourceType());

export class Auditor {
  readonly findings = new Map<string, Finding>();
  readonly surfaces: string[] = [];
  private readonly loading = new Set<Request>();
  /** Code has arrived since the last wait for it, so a panel may be about to show. */
  private arrived = false;

  constructor(
    private readonly page: Page,
    private readonly cell: Cell,
  ) {
    page.on('request', (request) => {
      if (isCode(request)) this.loading.add(request);
    });
    page.on('requestfinished', (request) => {
      if (this.loading.delete(request)) this.arrived = true;
    });
    page.on('requestfailed', (request) => this.loading.delete(request));
  }

  /** Waits for lazy panels, fades, and mounting to finish. */
  async settle(): Promise<void> {
    // Most lazy panels show nothing while their code loads, so only the requests tell that one is on its way.
    await this.page.waitForTimeout(50);
    for (let waited = 0; (this.loading.size > 0 || this.arrived) && waited < 5000;) {
      // React can hold a lazy panel back for 300 ms after its code arrives, and the panel can then ask for more.
      const wait = this.loading.size > 0 ? 50 : 350;
      if (wait === 350) this.arrived = false;
      await this.page.waitForTimeout(wait);
      waited += wait;
    }
    // A request that never reports its end is waited for once, not before every measurement.
    this.loading.clear();
    await this.page.evaluate(async () => {
      const frame = () =>
        new Promise<void>((done) => {
          requestAnimationFrame(() => done());
          setTimeout(done, 500);
        });
      await Promise.race([document.fonts.ready, new Promise((done) => setTimeout(done, 1500))]);
      await frame();
      await new Promise<void>((done) => setTimeout(done, 120));
      // A paused or very long animation never finishes, so each wait is capped; one command's leftover must not hang a cell.
      let capped = false;
      const cap = new Promise<void>((done) => setTimeout(done, 1500)).then(() => {
        capped = true;
      });
      // One animation can start as another ends, so the page is still only when two looks in a row find none.
      for (let quiet = 0; quiet < 2 && !capped;) {
        const running = document
          .getAnimations()
          .filter(
            (animation) =>
              animation.playState === 'running' && animation.effect?.getComputedTiming().iterations !== Infinity,
          )
          .map((animation) => animation.finished.catch(() => undefined));
        quiet = running.length > 0 ? 0 : quiet + 1;
        await Promise.race([Promise.all(running), cap]);
        await frame();
      }
    });
  }

  /** Measures one surface. `scope` limits the element checks to the inside of a selector. */
  async visit(surface: string, scope: string | null = null): Promise<number> {
    await this.settle();
    this.surfaces.push(surface);
    if (process.env.OPENNOTE_AUDIT_TRACE) console.log(`[audit] ${new Date().toISOString().slice(14, 23)} ${surface}`);
    const raw = await this.page.evaluate(measureLayout, { scope });
    if (process.env.OPENNOTE_AUDIT_TRACE) console.log(`[audit]   measured ${raw.length}`);
    let shot: string | undefined;
    if (SHOTS_DIR && (this.cell.density === 'mouse' || raw.length > 0)) {
      const name = `${slug(surface)}-${this.cell.theme}-${this.cell.size.id}${this.cell.density === 'touch' ? '-touch' : ''}.png`;
      mkdirSync(SHOTS_DIR, { recursive: true });
      shot = join(SHOTS_DIR, name);
      await this.page.screenshot({ path: shot, scale: 'css', timeout: 10_000 }).catch(() => undefined);
    }
    for (const one of raw) {
      const key = `${surface}|${one.kind}|${one.selector}`;
      const have = this.findings.get(key);
      if (have) {
        if (!have.cells.includes(cellName(this.cell))) have.cells.push(cellName(this.cell));
        continue;
      }
      this.findings.set(key, { surface, ...one, cells: [cellName(this.cell)], screenshot: shot });
    }
    return raw.length;
  }

  save(): void {
    mkdirSync(OUT_DIR, { recursive: true });
    const body = { cell: cellName(this.cell), surfaces: this.surfaces, findings: [...this.findings.values()] };
    writeFileSync(join(OUT_DIR, `cell-${slug(cellName(this.cell))}.json`), JSON.stringify(body, null, 1));
  }
}
