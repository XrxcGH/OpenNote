// The smart tables' light public face. Their flags live with the tools' (features/tools/flags.ts); this module holds
// the engine's plain-data readers that another feature uses without the tables themselves. The index runs the sheet
// registrations and loads the editor's table code, so the subject kits' data fields read text through this module.
export { daysToIso, parseDate } from './engine/dates';
export { EN_US, parseLocaleNumber } from './engine/locale';
export type { Locale } from './engine/locale';
export { parseDelimited, sniffDelimiter, stripBom } from './engine/paste/delimited';
export type { Delimiter } from './engine/paste/delimited';
export { lettersFromColumn as columnLetter } from '../../core/expr/refs';
