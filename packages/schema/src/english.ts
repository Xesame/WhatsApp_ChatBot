/**
 * English-only export cells.
 *
 * Hassan's customers see the exported data in an English-only app, so no
 * export (Excel, CSV or JSON) may contain a single Arabic character. Every
 * string cell of every export goes through `toEnglishCell` (in
 * `toTemplateRow` and the payment plan rows), so there is one rule in one
 * place:
 *
 * - `name` (developer, project, city): the English name is used only if it
 *   has no Arabic letters. Otherwise the cell is left blank, and the row's
 *   Notes say "English name missing for <column>". We never guess a
 *   translation here: the English name comes from Places & names, where a
 *   web search suggests one and Hassan confirms it.
 * - `code` (unit code, floor, building): Arabic-Indic digits become 0-9,
 *   a small fixed dictionary turns common words into English
 *   ("عمارة 5" → "Building 5"), and any Arabic word still left is dropped
 *   (the row's Notes say so).
 * - `text` (notes, plan labels and notes): digits are converted and Arabic
 *   words are dropped, keeping the rest. The model already writes notes in
 *   English, so this only catches what slipped through.
 *
 * Plain code, no model (rule 4): the same input always gives the same cell.
 */

/**
 * The Arabic Unicode blocks: Arabic, Supplement, Extended-B (0870), Extended-A, Presentation
 * Forms A and B. Forms B ends at FEFC here: FEFF in that block is the
 * byte-order mark that starts our CSV files, not an Arabic character.
 */
const ARABIC = '\u0600-\u06FF\u0750-\u077F\u0870-\u089F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC';
const ARABIC_CHAR = new RegExp(`[${ARABIC}]`);
const ARABIC_RUN = new RegExp(`[${ARABIC}]+`, 'g');

/** True when the text has any character from the Arabic blocks. */
export function hasArabic(text: string): boolean {
  return ARABIC_CHAR.test(text);
}

/** Arabic-Indic (٠-٩) and Persian (۰-۹) digits → 0-9. */
export function toAsciiDigits(text: string): string {
  return text.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (d) => {
    const code = d.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

/**
 * True when the text is only Arabic punctuation and the marks around
 * letters (diacritics, stretching): nothing to translate or to note.
 */
function onlyMarks(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    const mark =
      [0x60c, 0x61b, 0x61f, 0x66a, 0x66b, 0x640, 0x670].includes(code) ||
      (code >= 0x64b && code <= 0x65f);
    if (!mark) return false;
  }
  return true;
}

/** Arabic punctuation that has a plain equivalent (kept, not dropped). */
const PUNCTUATION: Record<string, string> = { '،': ',', '؛': ';', '؟': '?', '٪': '%', '٫': '.' };

/**
 * A word in its comparable form: no diacritics or stretching, the usual
 * alef / ya / ta marbuta variants folded, and no leading "ال" ("the").
 */
function wordKey(word: string): string {
  const folded = word
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه');
  return folded.length > 3 && folded.startsWith('ال') ? folded.slice(2) : folded;
}

/**
 * Words that often appear in unit codes, building labels and floors, in
 * their comparable form (see `wordKey`). Small on purpose: a word not here
 * is dropped and noted, never guessed.
 */
export const CODE_WORDS: Readonly<Record<string, string>> = {
  عماره: 'Building',
  مبني: 'Building',
  برج: 'Tower',
  فيلا: 'Villa',
  فيلله: 'Villa',
  فيللا: 'Villa',
  دور: 'Floor',
  طابق: 'Floor',
  بلوك: 'Block',
  مرحله: 'Phase',
  قطعه: 'Plot',
  شقه: 'Apartment',
  وحده: 'Unit',
  نموذج: 'Model',
  منطقه: 'Zone',
  رقم: 'No.',
  ارضي: 'Ground',
  روف: 'Roof',
  بدروم: 'Basement',
  محل: 'Shop',
  مكتب: 'Office',
  عياده: 'Clinic',
  شاليه: 'Chalet',
  دوبلكس: 'Duplex',
  بنتهاوس: 'Penthouse',
};

/** Spaces and punctuation left behind after words were dropped. */
function tidy(text: string): string | null {
  const cleaned = text
    .replace(/\s+/g, ' ')
    .replace(/\(\s*\)|\[\s*\]/g, '')
    .replace(/\s+([,.;:!?)\]])/g, '$1')
    .replace(/([([])\s+/g, '$1')
    // a separator followed by another one: keep the second (", ." → ".")
    .replace(/[,;:]\s*(?=[,;:.!?])/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.;:!?\-–—/|]+/, '')
    .replace(/[\s,;:\-\u2013\u2014/|]+$/, '')
    .trim();
  return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : null;
}

export type EnglishCellKind = 'name' | 'code' | 'text';

export interface EnglishCell {
  value: string | null;
  /** Something Arabic could not be kept (a name left blank, or words dropped). */
  dropped: boolean;
}

/** The English form of one export cell (see the top of this file). */
export function toEnglishCell(
  value: string | null | undefined,
  kind: EnglishCellKind,
): EnglishCell {
  if (value === null || value === undefined) return { value: null, dropped: false };
  const text = toAsciiDigits(value);
  // A name that is empty has no English name either.
  if (kind === 'name' && text.trim() === '') return { value: null, dropped: true };
  if (!hasArabic(text)) return { value: text, dropped: false };
  if (kind === 'name') return { value: null, dropped: true };
  const droppedWords: string[] = [];
  const replaced = text.replace(ARABIC_RUN, (rawRun) => {
    // Presentation forms (FB50-FEFC) are folded to the plain letters first, so the dictionary still finds the word.
    const run = rawRun.normalize('NFKC');
    const punctuation = run
      .replace(/[^\u060C\u061B\u061F\u066A\u066B]/g, '')
      .replace(/[\u060C\u061B\u061F\u066A\u066B]/g, (ch) => PUNCTUATION[ch] ?? '');
    const key = wordKey(run.replace(/[^\u0621-\u064A\u0671-\u06D3]/g, ''));
    if (!key) {
      // Only punctuation is kept; any other Arabic mark (a form we cannot read) is dropped and noted.
      if (!onlyMarks(run)) droppedWords.push(run);
      return punctuation;
    }
    const word = kind === 'code' ? CODE_WORDS[key] : undefined;
    if (word) return ` ${word}${punctuation} `;
    droppedWords.push(run);
    return ` ${punctuation} `;
  });
  const result = tidy(replaced);
  return { value: result, dropped: droppedWords.length > 0 || result === null };
}
