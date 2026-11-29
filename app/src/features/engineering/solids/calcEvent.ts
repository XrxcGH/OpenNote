// The live calculation event's name and shape. The page listens for it at start-up (features/page/registrations/
// kitSolids.ts), so they live apart from the opener: start-up then loads none of the kit's opener.

/** A live calculation kept in a page: the tool, what was typed, the unit system, and its answer. */
export interface KitCalcData {
  readonly tool: string;
  readonly texts: Readonly<Record<string, string>>;
  readonly system: 'si' | 'us';
  readonly summary: string;
  readonly latex: string;
}

/** Asks the page to insert a live calculation block; the page's listener sets `handled`. */
export const CALC_EVENT = 'opennote:kitsolids-calc';
export interface KitCalcRequest {
  readonly data: KitCalcData;
  readonly fallback: string;
  handled: boolean;
}
