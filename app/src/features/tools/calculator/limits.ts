// The calculator's size limits. They live apart from the dialect, so the unit engine (units.ts) reads them without
// building the dialect's function tables.

/** The longest expression, in characters. */
export const MAX_LENGTH = 2000;

/** How many nested groups, signs, and powers an expression can have. */
export const MAX_DEPTH = 100;
