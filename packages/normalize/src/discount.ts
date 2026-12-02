import type { CashOffer } from '@reb/schema';
import { detectCurrency } from './fields.ts';
import { parseAmounts, parseRange } from './numbers.ts';
import { toAsciiDigits } from './text.ts';

/**
 * Cash discounts, checked in code (build plan, rule 4).
 *
 * Hassan (2 Dec 2026): a wrong cash price costs him customers and
 * credibility, and the model often mixes up the three numbers. So the model
 * copies three phrases separately (price before the discount, the discount
 * as a percent or amount, price after the discount) and this file:
 *
 * 1. reads each phrase into a number,
 * 2. works out a missing one only when the other two are written
 *    (10,000,000 − 15% = 8,500,000),
 * 3. checks that all three agree when all three are written, and
 * 4. never assumes: whenever the price before or after the discount had to
 *    be taken from the listing's general price, or the numbers don't add
 *    up, it gives a plain-English reason, so the listing goes to Review
 *    instead of being shown with a wrong cash price.
 */

export interface DiscountPhrases {
  /** The listing's general price phrase ("السعر 10 مليون"), used only when nothing better is written. */
  price: string | null;
  /** "Price before the cash discount" phrase. */
  before: string | null;
  /** The discount itself: "خصم 15% كاش", "Discount 1,200,000". */
  discount: string | null;
  /** "Price after the cash discount" phrase. */
  after: string | null;
}

/**
 * How far apart the written price after discount and the worked-out one may
 * be before it is flagged: half a percent of the price before the discount
 * (brokers round 8,496,000 to 8,500,000), and at least 1,000 pounds/dollars.
 */
export const DISCOUNT_TOLERANCE = 0.005;
const MIN_TOLERANCE = 1_000;

/** A discount above this percent is unusual enough to check by eye. */
export const LARGE_DISCOUNT_PERCENT = 50;

const PERCENT = /(\d+(?:[.,]\d+)?)\s*(%|٪|في\s*الم[يئ]ة|في\s*المي[هة]|بالم[يئ]ة|percent|pct)/i;
const PERCENT_ALL = new RegExp(PERCENT.source, 'gi');
const CURRENCY_WORD = /(egp|l\.?\s?e\b|جنيه|جنية|ج\.?م|(^|\s)ج(\s|$)|\$|usd|dollar|دولار)/i;

const withCommas = (n: number) => Math.round(n).toLocaleString('en-US');
const round1 = (n: number) => Math.round(n * 10) / 10;
const toMinor = (major: number | null) => (major === null ? null : Math.round(major * 100));

/**
 * A price phrase as one number (major units), or null. A bare small number
 * ("8.5") means millions, as everywhere else in the listings. A range gives
 * null: a discount can't be checked against "6 to 9 million".
 */
function priceOf(text: string | null): number | null {
  if (!text) return null;
  const range = parseRange(text);
  if (range.min === null || (range.max !== null && range.max !== range.min)) return null;
  return !range.explicitUnits && range.min < 1000 ? range.min * 1e6 : range.min;
}

export interface ParsedDiscount {
  percent: number | null;
  amount: number | null;
  /** Set when a bare fraction ("0.15", as Excel stores 15%) was read as a percent. */
  fractionRead: boolean;
}

/**
 * The discount phrase: a percent, an amount, or both ("15% = 1,500,000").
 * "0.15" with no currency is how a spreadsheet stores 15%, so it is read as
 * 15% (and the caller says so in Review).
 */
export function parseDiscount(text: string | null): ParsedDiscount {
  const none = { percent: null, amount: null, fractionRead: false };
  if (!text) return none;
  const t = toAsciiDigits(text).replace(/٫/g, '.');
  const percentMatch = PERCENT.exec(t);
  const percent = percentMatch?.[1] ? Number(percentMatch[1].replace(',', '.')) : null;
  const rest = t.replace(PERCENT_ALL, ' ');
  const amounts = parseAmounts(rest);
  const first = amounts[0];
  if (percent === null && first && amounts.length === 1 && first.value > 0 && first.value < 1) {
    if (!CURRENCY_WORD.test(rest) && !first.hasMultiplier) {
      return { percent: round1(first.value * 100), amount: null, fractionRead: true };
    }
  }
  // A small bare number next to a percent ("خصم 15% لمدة 3 شهور") is not money.
  const amount = amounts.find(
    (a) => a.value >= 1000 || a.hasMultiplier || CURRENCY_WORD.test(rest),
  );
  const value = amount?.value ?? null;
  return { percent, amount: value, fractionRead: false };
}

const near = (a: number, b: number, base: number) =>
  Math.abs(a - b) <= Math.max(base * DISCOUNT_TOLERANCE, MIN_TOLERANCE);

/**
 * Reads and checks one cash discount. `who` names it in the reasons
 * ("Cash discount", or "Plan "Cash": cash discount"). Returns null for the
 * offer when no discount, price before or price after discount is written.
 */
export function checkCashDiscount(
  phrases: DiscountPhrases,
  options: { currency: 'EGP' | 'USD'; who?: string },
): { offer: CashOffer | null; reasons: string[]; listedPriceFix: number | null } {
  const who = options.who ?? 'Cash discount';
  const reasons: string[] = [];
  if (!phrases.discount && !phrases.before && !phrases.after) {
    return { offer: null, reasons, listedPriceFix: null };
  }
  const written = [phrases.before, phrases.discount, phrases.after].filter(
    (p): p is string => p !== null,
  );
  const currency =
    detectCurrency(written.join(' ')) === 'USD' || options.currency === 'USD' ? 'USD' : 'EGP';
  const money = (n: number) => `${withCommas(n)} ${currency}`;

  const discount = parseDiscount(phrases.discount);
  if (discount.fractionRead) {
    reasons.push(`${who} "${phrases.discount}" read as ${discount.percent}% (check it)`);
  }
  let before = priceOf(phrases.before);
  const after = priceOf(phrases.after);
  const listed = priceOf(phrases.price);
  const listedRange = parseRange(phrases.price);
  let listedPriceFix: number | null = null;
  const computed: CashOffer['computed'] = [];

  // The listing's price written as a range whose two ends are exactly the
  // prices before and after the discount ("10 مليون بعد الخصم 8.5 مليون" read
  // as 8.5 to 10 million): the real price is the one before the discount.
  if (
    before !== null &&
    after !== null &&
    listedRange.min !== null &&
    listedRange.max !== null &&
    listedRange.min !== listedRange.max &&
    near(listedRange.min, after, before) &&
    near(listedRange.max, before, before)
  ) {
    listedPriceFix = before;
    reasons.push(
      `Price was read as a range ${money(listedRange.min)} to ${money(listedRange.max)}, but those are the prices after and before the cash discount; used ${money(before)}`,
    );
  }

  if (before === null && phrases.before !== null) {
    reasons.push(`${who}: price before the discount "${phrases.before}" could not be read`);
  }
  if (after === null && phrases.after !== null) {
    reasons.push(`${who}: price after the discount "${phrases.after}" could not be read`);
  }
  if (phrases.discount && discount.percent === null && discount.amount === null) {
    reasons.push(`${who} "${phrases.discount}" has no percent or amount`);
  }

  // The listing's price and the written price before the discount must agree.
  if (before !== null && listed !== null && !near(listed, before, before)) {
    reasons.push(
      after !== null && near(listed, after, before)
        ? `Price ${money(listed)} is the price after the cash discount; the price before it is ${money(before)}`
        : `Price ${money(listed)} differs from the price before the cash discount (${money(before)})`,
    );
  }

  // No price before the discount written: take the listing's price only when
  // it can't be the discounted one, and say so whenever it is an assumption.
  if (before === null && listed !== null) {
    if (after !== null) {
      if (listed > after) before = listed;
      else
        reasons.push(
          `${who}: price after the discount ${money(after)} is not below the listed price ${money(listed)}; price before the discount not written`,
        );
    } else if (discount.percent !== null || discount.amount !== null) {
      before = listed;
      reasons.push(
        `${who}: the message does not say whether ${money(listed)} is the price before or after the discount; read as before (check it)`,
      );
    }
  }

  let percent = discount.percent;
  let amount = discount.amount;
  let priceAfter = after;

  if (percent !== null && (percent <= 0 || percent >= 100)) {
    reasons.push(`${who} of ${percent}% is impossible`);
    percent = null;
  } else if (percent !== null && percent > LARGE_DISCOUNT_PERCENT) {
    reasons.push(`${who} of ${percent}% is unusually large (check it)`);
  }
  if (amount !== null && before !== null && amount >= before) {
    reasons.push(`${who} of ${money(amount)} is not below the price ${money(before)}`);
    amount = null;
  }
  if (percent !== null && amount !== null && before !== null) {
    const expected = (before * percent) / 100;
    if (!near(amount, expected, before)) {
      reasons.push(
        `${who}: ${percent}% of ${money(before)} is ${money(expected)}, but the message says ${money(amount)}`,
      );
    }
  }

  if (before !== null && after !== null) {
    if (after >= before) {
      reasons.push(
        `${who}: price after the discount ${money(after)} is not below the price before it ${money(before)}`,
      );
    } else if (percent !== null || amount !== null) {
      // All three written: they must add up.
      const expected = percent !== null ? before * (1 - percent / 100) : before - (amount ?? 0);
      if (!near(after, expected, before)) {
        const how = percent !== null ? `${percent}%` : money(amount ?? 0);
        reasons.push(
          `${who} does not add up: ${money(before)} minus ${how} is ${money(expected)}, but the message says ${money(after)}`,
        );
      }
    } else {
      // Before and after written: the discount follows.
      percent = round1(((before - after) / before) * 100);
      amount = before - after;
      computed.push('discount');
    }
  } else if (before !== null && after === null) {
    if (percent !== null) priceAfter = before * (1 - percent / 100);
    else if (amount !== null) priceAfter = before - amount;
    if (priceAfter !== null) computed.push('priceAfter');
  } else if (before === null && after !== null) {
    if (percent !== null) before = after / (1 - percent / 100);
    else if (amount !== null) before = after + amount;
    if (before !== null) computed.push('priceBefore');
  }

  if (before === null && priceAfter === null) {
    reasons.push(`${who} is written, but no price to apply it to`);
  } else if (before === null && percent === null && amount === null && priceAfter !== null) {
    reasons.push(
      `${who}: price after the discount ${money(priceAfter)} is written, but neither the price before it nor the discount`,
    );
  } else if (percent === null && amount === null) {
    reasons.push(`${who}: the discount itself (percent or amount) is not written`);
  }
  if (percent === null && amount !== null && before !== null)
    percent = round1((amount / before) * 100);
  if (amount === null && percent !== null && before !== null) amount = (before * percent) / 100;

  return {
    offer: {
      currency,
      priceBefore: toMinor(before),
      discountPercent: percent,
      discountAmount: toMinor(amount),
      priceAfter: toMinor(priceAfter),
      computed,
    },
    reasons,
    listedPriceFix,
  };
}
