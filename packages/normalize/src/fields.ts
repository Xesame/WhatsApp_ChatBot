import { WORD_NUMBERS } from './numbers.ts';
import { toAsciiDigits } from './text.ts';

/** Everything below is pure: phrase in, value out, with a test for each rule. */

/** "$", "USD", "dollar", "دولار" → USD; anything else is EGP (the main currency). */
export function detectCurrency(text: string | null | undefined): 'EGP' | 'USD' {
  return text && /(\$|usd|dollar|دولار|دولار)/i.test(text) ? 'USD' : 'EGP';
}

export interface Delivery {
  year: number | null;
  readyToMove: boolean;
  /** More than one year was mentioned; the first was used. */
  ambiguous: boolean;
}

const READY =
  /(استلام\s*فور[يى]|فور[يى]|جاهز|جاهزه|جاهزة|ready|rtm|immediate|delivered|move\s*in\s*now|كامل\s*التسليم)/i;

/**
 * "Q3 2027" → 2027; "تسليم 2028" → 2028; "استلام فوري" / "RTM" → ready to
 * move; "بعد 3 سنين" / "in 3 years" → the message's year + 3.
 */
export function parseDelivery(text: string | null | undefined, sentAt: Date): Delivery {
  if (!text) return { year: null, readyToMove: false, ambiguous: false };
  const t = toAsciiDigits(text.toLowerCase());
  if (READY.test(t)) return { year: null, readyToMove: true, ambiguous: false };

  const years = [...t.matchAll(/(?:^|[^\d])(20\d{2})(?!\d)/g)].map((m) => Number(m[1]));
  const shortQuarter = /q\s*[1-4]\s*[-/ ]?\s*(\d{2})(?!\d)/.exec(t);
  if (years.length === 0 && shortQuarter?.[1]) years.push(2000 + Number(shortQuarter[1]));
  if (years.length > 0) {
    return { year: years[0] ?? null, readyToMove: false, ambiguous: new Set(years).size > 1 };
  }

  const relative = /(\d+(?:\.\d+)?)\s*(سنين|سنوات|سنه|سنة|years?|yrs?)/.exec(t);
  if (relative?.[1]) {
    return {
      year: sentAt.getUTCFullYear() + Math.ceil(Number(relative[1])),
      readyToMove: false,
      ambiguous: false,
    };
  }
  return { year: null, readyToMove: false, ambiguous: false };
}

export type Frequency = 'monthly' | 'quarterly' | 'semi-annual' | 'annual';

export interface Installments {
  years: number | null;
  frequency: Frequency | null;
  /** years × payments per year, or a stated number of installments. */
  count: number | null;
  /**
   * Why the phrase can't be trusted as read, in plain English, or null.
   * Shown in Review: two different frequencies, a count that doesn't fit
   * the years, or a frequency the template can't hold ("every 2 months").
   */
  problem: string | null;
}

const PER_YEAR: Record<Frequency, number> = {
  monthly: 12,
  quarterly: 4,
  'semi-annual': 2,
  annual: 1,
};

const MONTH_WORD = '(?:شهور|شهر|اشهر|أشهر|months?)';

/**
 * Every payment frequency a phrase names, in the order of the checks.
 * Order matters: "ربع سنوي" and "نص سنوي" also contain "سنوي", and
 * "quarterly" must not also count as "monthly".
 */
function frequenciesOf(t: string): Frequency[] {
  const found: Frequency[] = [];
  let rest = t;
  const take = (pattern: RegExp, frequency: Frequency) => {
    if (pattern.test(rest)) {
      found.push(frequency);
      rest = rest.replace(new RegExp(pattern.source, 'gu'), ' ');
    }
  };
  take(
    new RegExp(`(ربع\\s*سن|quarter|(?:كل|every)\\s*(?:3|three|تلات|ثلاث)\\s*${MONTH_WORD})`, 'u'),
    'quarterly',
  );
  take(
    new RegExp(
      `(نص\\s*سن|نصف\\s*سن|semi[-\\s]*annual(?:ly)?|semi|half[-\\s]*year|bi-?annual|(?:كل|every)\\s*(?:6|six|ست)\\s*${MONTH_WORD})`,
      'u',
    ),
    'semi-annual',
  );
  take(/(شهر[يى](?!ن)|monthly|per\s*month|(?:كل|every)\s*(?:شهر|month)(?![\p{L}]))/u, 'monthly');
  take(/(سنو[يى]|annual|yearly|per\s*year|(?:كل|every)\s*(?:سن[ةه]|year)(?![\p{L}]))/u, 'annual');
  return found;
}

/** "كل شهرين" / "every 2 months": paid on a cycle the template has no word for. */
const OTHER_CYCLE = new RegExp(
  `(كل\\s*شهرين|(?:كل|every)\\s*(?:2|4|5|two|four|five)\\s*${MONTH_WORD}|every\\s*other\\s*month)`,
  'u',
);

const YEAR_WORD = '(?:سنين|سنوات|سنه|سنة|سنتين|years?|yrs?|y(?![\\p{L}]))';
const HALF_AFTER = /^\s*(?:و\s*(?:نص|نصف)|and\s*a\s*half|&\s*(?:a\s*)?half|½)/u;

/**
 * Number words before a year or month word become digits: "تمن سنين" →
 * "8 سنين", "eight years" → "8 years", so the rest only reads digits.
 */
function wordsToDigits(t: string): string {
  return t.replace(
    new RegExp(
      `(?<![\\p{L}])(\\p{L}+)(\\s*)(?=${YEAR_WORD}|${MONTH_WORD}|(?:قسط|اقساط|أقساط|installments?))`,
      'gu',
    ),
    (whole, word: string, space: string) => {
      const n = WORD_NUMBERS[word];
      return n === undefined ? whole : `${n}${space}`;
    },
  );
}

/**
 * How long the installments run, in years, or null. "8 سنين", "10-year",
 * "8Y", "تمن سنين", "3 سنين ونص" (3.5), "سنة ونص" (1.5), "سنتين" (2).
 */
function yearsIn(t: string): number | null {
  const digits = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*-?\\s*${YEAR_WORD}`, 'u').exec(t);
  if (digits?.[1]) {
    const after = t.slice(digits.index + digits[0].length);
    return Number(digits[1]) + (HALF_AFTER.test(after) ? 0.5 : 0);
  }
  const two = /سنتين/u.exec(t);
  if (two) return 2 + (HALF_AFTER.test(t.slice(two.index + two[0].length)) ? 0.5 : 0);
  const one = /(?:^|[^\p{L}])(?:سن[ةه]|year)(?![\p{L}])/u.exec(t);
  if (one && HALF_AFTER.test(t.slice(one.index + one[0].length))) return 1.5;
  if (/(سن[ةه]\s*واحد[ةه]|one\s*year)/u.test(t)) return 1;
  return null;
}

/**
 * Reads an installment phrase. The count is always computed here, never by
 * the model.
 *   "8 years quarterly"          → 8 years × 4 = 32
 *   "على 7 سنين"                 → 7 years, frequency and count unknown
 *   "96 شهر"                     → 96 monthly installments over 8 years
 *   "32 quarterly installments"  → 32 over 8 years
 *   "تمن سنين كل 3 شهور"          → 8 years, quarterly, 32
 *   "3 سنين ونص شهري"             → 3.5 years, monthly, 42
 * A count stated next to years and a frequency is kept only when it fits;
 * otherwise `problem` says so (and the computed count is used).
 */
export function parseInstallments(text: string | null | undefined): Installments {
  if (!text) return { years: null, frequency: null, count: null, problem: null };
  const t = wordsToDigits(toAsciiDigits(text.toLowerCase()).replace(/٫/g, '.'));
  const frequencies = [...new Set(frequenciesOf(t))];
  const problems: string[] = [];
  if (frequencies.length > 1) {
    problems.push(`Installments name more than one frequency (${frequencies.join(', ')})`);
  }
  if (OTHER_CYCLE.test(t)) {
    problems.push(`Installments are paid on a cycle with no matching frequency ("${text.trim()}")`);
  }
  let frequency: Frequency | null = frequencies.length === 1 ? (frequencies[0] ?? null) : null;

  // "كل 3 شهور" is a cycle, not a length: it is not "over 3 months".
  const cycle = new RegExp(`(?:كل|every)\\s*\\d+\\s*${MONTH_WORD}`, 'gu');
  const withoutCycles = t.replace(cycle, ' ');
  const months = new RegExp(`(\\d+)\\s*${MONTH_WORD}(?!\\s*ي)`, 'u').exec(withoutCycles);
  let years = yearsIn(withoutCycles);
  const countMatch = /(\d+)\s*(?:\p{L}+\s+)?(?:قسط|اقساط|أقساط|installments?)/u.exec(withoutCycles);
  const statedCount = countMatch?.[1] ? Number(countMatch[1]) : null;

  if (years === null && months?.[1]) {
    // "96 شهر" / "over 36 months": a length in months. Monthly unless another frequency is named.
    years = Number(months[1]) / 12;
    if (frequency === null && frequencies.length === 0) frequency = 'monthly';
  }
  if (frequency === null && frequencies.length === 0 && years !== null && statedCount !== null) {
    // "96 قسط على 8 سنين": 12 a year, so monthly.
    const perYear = statedCount / years;
    frequency = (Object.keys(PER_YEAR) as Frequency[]).find((f) => PER_YEAR[f] === perYear) ?? null;
  }
  if (years === null && statedCount !== null && frequency !== null) {
    // "32 quarterly installments": the length follows from the count.
    years = statedCount / PER_YEAR[frequency];
  }
  const computed =
    years !== null && frequency !== null ? Math.round(years * PER_YEAR[frequency]) : null;
  if (computed !== null && statedCount !== null && statedCount !== computed) {
    problems.push(
      `Installments say ${statedCount} payments, but ${years} years ${frequency} is ${computed}`,
    );
  }
  const count = computed ?? (years === null ? statedCount : null);
  return {
    years: years === null ? null : Math.round(years * 100) / 100,
    frequency,
    count,
    problem: problems.length > 0 ? problems.join('; ') : null,
  };
}

const ORDINALS: Record<string, number> = {
  الاول: 1,
  الأول: 1,
  اول: 1,
  أول: 1,
  التاني: 2,
  الثاني: 2,
  تاني: 2,
  ثاني: 2,
  التالت: 3,
  الثالث: 3,
  تالت: 3,
  ثالث: 3,
  الرابع: 4,
  رابع: 4,
  الخامس: 5,
  خامس: 5,
  السادس: 6,
  سادس: 6,
  السابع: 7,
  سابع: 7,
  الثامن: 8,
  التامن: 8,
  ثامن: 8,
  تامن: 8,
  التاسع: 9,
  تاسع: 9,
  العاشر: 10,
  عاشر: 10,
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
};

/**
 * The floor numbers named in a phrase, in order: digits ("5th", "6") and
 * ordinal words ("first", "التالت"). Words are split on spaces and list
 * separators (",", "&", "/", "+"); an Arabic "و" ("and") stuck to a number
 * ("و4") is dropped.
 */
function floorNumbers(t: string): number[] {
  const found: number[] = [];
  for (const token of t.split(/[\s,&/+،]+/)) {
    const word = token.replace(/^و(?=\d)/, '');
    const digits = /^(\d+)(?:st|nd|rd|th)?$/.exec(word)?.[1];
    const n = digits !== undefined ? Number(digits) : ORDINALS[word];
    if (n !== undefined) found.push(n);
  }
  return found;
}

/**
 * Floor in the template's form: "Ground", "Roof", "3", a range "1-5", or a
 * list "2, 5".
 * "أرضي بجاردن" → Ground; "الدور التالت" → 3; "3rd floor" → 3;
 * "First Floor" → 1; "5th & 6 & 7" → 5-7 (consecutive floors read as a
 * range); "2 & 5" → "2, 5" (not consecutive, so each floor is kept).
 */
export function parseFloor(text: string | null | undefined): string | null {
  if (!text) return null;
  const t = toAsciiDigits(text.toLowerCase());
  if (/(ارض[يى]|أرض[يى]|ground|\bgf\b|\bg\b)/.test(t)) return 'Ground';
  if (/(روف|roof|سطح)/.test(t)) return 'Roof';
  const range = /(\d+)\s*(?:-|–|to|الى|إلى|ل)\s*(\d+)/.exec(t);
  if (range?.[1] && range[2]) return `${range[1]}-${range[2]}`;
  // Several floors listed: sorted and de-duplicated; a run with no gaps
  // (5, 6, 7) becomes "5-7", anything else stays a list.
  const listed = [...new Set(floorNumbers(t))].sort((a, b) => a - b);
  const first = listed[0];
  const last = listed[listed.length - 1];
  if (first !== undefined && last !== undefined) {
    if (listed.length === 1) return String(first);
    return last - first === listed.length - 1 ? `${first}-${last}` : listed.join(', ');
  }
  const number = /(\d+)(?:st|nd|rd|th)?/.exec(t);
  if (number?.[1]) return number[1];
  for (const word of t.split(/\s+/)) {
    const n = ORDINALS[word];
    if (n !== undefined) return String(n);
  }
  return null;
}
