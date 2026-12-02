import { PAYMENTS_PER_YEAR, type PaymentPlan, type RawPaymentPlan, type Unit } from '@reb/schema';
import { detectCurrency, parseInstallments } from './fields.ts';
import { parseAmounts, parsePercentOrAmount } from './numbers.ts';
import { toAsciiDigits } from './text.ts';
import { appearsIn } from './unit.ts';

/**
 * Payment plans: a unit can offer several (0% down, 10% down, ...). The model
 * only copies each plan's phrases; everything below turns them into numbers
 * in code (build plan, rule 4). Money is in minor units (piastres).
 */

export interface PlanContext {
  /** The text the model read, for the no-invention check. */
  sourceText: string;
  /** The currency to assume when a plan's phrases name none. */
  unitCurrency: 'EGP' | 'USD';
  /**
   * The unit's single price (minor units), when it has one, to estimate how
   * long a plan with no written length runs. Only shown as a hint in Review.
   */
  unitPrice?: number | null;
}

/** The phrases a plan copies from the message (all checked against the message). */
const PLAN_PHRASES = [
  'label',
  'down_payment',
  'installment_amount',
  'installments',
  'plan_price',
  'cash_discount',
  'price_before_discount',
  'price_after_discount',
] as const satisfies readonly (keyof RawPaymentPlan)[];

const toMinor = (major: number | null) => (major === null ? null : Math.round(major * 100));

const PERCENT_TOKEN = /\d+(?:[.,]\d+)?\s*(%|٪|في\s*الم[يئ]ة|في\s*المي[هة]|بالم[يئ]ة|percent|pct)/gi;

/**
 * Numbers that are a length or a count, not money: "على 8 سنين", "12 قسط",
 * "over 10 years", "36 months". They are removed before an amount is read,
 * so "مقدم 10% على 8 سنين" has no down payment amount (not 8 EGP).
 * Lengths and counts are small, so only numbers under 1,000 (not part of a
 * longer number like "12,000") are removed, and the word must end there:
 * "15,000 monthly" and "قسط 12,000 شهريا" keep their amounts.
 */
const DURATION_TOKEN =
  /(?<![\d.,])\d{1,3}(?:\.\d+)?\s*(years?|yrs?|سنين|سنوات|سنة|سنه|سنتين|عام|أعوام|اعوام|months?|شهور|شهر|أشهر|اشهر|installments?|أقساط|اقساط|قسط)(?!\p{L})/giu;

/**
 * First amount in a phrase, ignoring any percent and any length or count in
 * it ("10% DP DP: 395,200" → 395,200). A small bare number ("Monthly 850")
 * is more likely a slip than money, so an amount under 1,000 counts only
 * when the phrase names a currency.
 */
function firstAmount(text: string | null): number | null {
  if (!text) return null;
  // Arabic digits and separators become ASCII first ("١٢٬٠٠٠" → "12,000"), so
  // the length-or-count check below sees one number, not "12" and "000".
  const ascii = text
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/٬/g, ',')
    .replace(/٫/g, '.');
  const cleaned = ascii.replace(PERCENT_TOKEN, ' ').replace(DURATION_TOKEN, ' ');
  const namesCurrency = EGP_WORDS.test(cleaned) || detectCurrency(cleaned) === 'USD';
  const amount = parseAmounts(cleaned).find((a) => a.value >= 1000 || namesCurrency);
  return amount?.value ?? null;
}

/**
 * A label that says the percent is a down payment, and wording that says it is not.
 * English cues must be whole words ("Downtown 10%" and "10% deposit-free" are
 * not down payments; "downpayment" and "down-payment" are). "دفعة" alone is a
 * down payment, but "دفعة استلام" is the payment on delivery, so it does not count.
 */
const DOWN_CUE =
  /(\bd\.?\s?p\b|\bdown(?:\s*-?\s*payment)?\b|\bdeposit\b(?!\s*-?\s*free)|مقدم|مقدّم|دفع[ةه](?!\s*(?:ال)?استلام))/i;
const NOT_DOWN_PAYMENT = /(cash|discount|maintenance|كاش|نقد|خصم|صيانة|صيانه)/i;

const EGP_WORDS = /(egp|l\.?\s?e\b|جنيه|جنية|ج\.?م|(^|\s)ج(\s|$))/i;

function currencyOf(phrases: (string | null)[], fallback: 'EGP' | 'USD'): 'EGP' | 'USD' {
  const text = phrases.filter((p): p is string => p !== null).join(' ');
  if (detectCurrency(text) === 'USD') return 'USD';
  return EGP_WORDS.test(text) ? 'EGP' : fallback;
}

/**
 * Normalizes the plans of one unit. Returns the plans, the reasons for review
 * (phrases dropped because the message does not contain them), and the
 * checked raw plans (aligned with `plans`) so the caller can read the cash
 * discount of a plan.
 */
export function normalizePlans(
  rawPlans: RawPaymentPlan[],
  ctx: PlanContext,
): { plans: PaymentPlan[]; reasons: string[]; checked: RawPaymentPlan[] } {
  const reasons: string[] = [];
  const plans: PaymentPlan[] = [];
  const checked: RawPaymentPlan[] = [];
  // Plans whose installments miss how often they are paid, or for how long
  // (Hassan, 2 Dec: these must be asked, never guessed). One reason each.
  const noFrequency: string[] = [];
  const noLength: string[] = [];

  for (const input of rawPlans) {
    const raw: RawPaymentPlan = { ...input };
    // No invention: a phrase the message doesn't contain is dropped.
    for (const field of PLAN_PHRASES) {
      const value = raw[field];
      if (value !== null && !appearsIn(value, ctx.sourceText)) {
        reasons.push(`Dropped ${field} "${value}": not found in the message`);
        raw[field] = null;
      }
    }
    // A plan with nothing left in it carries no information.
    if (Object.values(raw).every((v) => v === null)) continue;

    const down = parsePercentOrAmount(raw.down_payment);
    // Gemini sometimes writes the percent only in the label ("10% DP") and the
    // amount in down_payment. Use the label's percent only when it names exactly
    // one percent and says it is a down payment (never "Cash 15% discount").
    if (down.percent === null) {
      const label = toAsciiDigits(raw.label ?? '');
      const labelPercents = [...label.matchAll(PERCENT_TOKEN)];
      const [only] = labelPercents.length === 1 ? labelPercents : [];
      if (only && DOWN_CUE.test(label) && !NOT_DOWN_PAYMENT.test(label)) {
        down.percent = parsePercentOrAmount(only[0]).percent;
      }
    }
    // Read the same way with or without a percent, so a length ("على 8 سنين")
    // never becomes the amount.
    const downAmount = firstAmount(raw.down_payment);
    // The length and frequency are read from the installments phrase first,
    // then from the amount ("Quarterly: 104,612") and the label ("خطة 8 سنين").
    const installment = parseInstallments(raw.installments);
    const fromAmount = parseInstallments(raw.installment_amount);
    const fromLabel = parseInstallments(raw.label);
    const frequency = installment.frequency ?? fromAmount.frequency ?? fromLabel.frequency;
    const years = installment.years ?? fromLabel.years;
    const count =
      installment.count !== null && installment.frequency !== null
        ? installment.count
        : years !== null && frequency
          ? Math.round(years * PAYMENTS_PER_YEAR[frequency])
          : installment.count;
    const name = raw.label?.trim() ? `Plan "${raw.label.trim()}"` : `Plan ${plans.length + 1}`;
    for (const problem of [installment.problem, fromAmount.problem]) {
      if (problem) reasons.push(`${name}: ${problem}`);
    }
    if (
      installment.frequency !== null &&
      fromAmount.frequency !== null &&
      installment.frequency !== fromAmount.frequency
    ) {
      reasons.push(
        `${name}: installments say ${installment.frequency} but the amount says ${fromAmount.frequency}`,
      );
    }
    const installmentAmount = toMinor(firstAmount(raw.installment_amount));
    const discount = parsePercentOrAmount(raw.cash_discount);
    const hasDiscount =
      discount.percent !== null || discount.amount !== null || raw.price_after_discount !== null;
    const cashLabel = raw.label !== null && /(cash|كاش|نقد)/i.test(raw.label);
    const noInstallment = installmentAmount === null && count === null && years === null;

    const plan: PaymentPlan = {
      position: plans.length,
      label: raw.label?.trim() || null,
      downPaymentPercent:
        down.percent !== null && down.percent >= 0 && down.percent <= 100 ? down.percent : null,
      downPaymentAmount: toMinor(downAmount),
      installmentAmount,
      installmentFrequency: frequency,
      installmentsCount: count !== null && count > 0 ? count : null,
      // A plan "over 0 years" has no length; the column needs a positive number.
      installmentYears: years !== null && years > 0 && years <= 30 ? years : null,
      // A cash plan's total is its price after the discount, when only that is written.
      planPrice: toMinor(firstAmount(raw.plan_price ?? raw.price_after_discount)),
      cash: noInstallment && (hasDiscount || cashLabel),
      notes: raw.notes?.trim().slice(0, 300) || null,
      currency: currencyOf(
        [raw.down_payment, raw.installment_amount, raw.plan_price],
        ctx.unitCurrency,
      ),
    };
    if (!plan.cash && (installmentAmount !== null || years !== null || frequency !== null)) {
      if (frequency === null) noFrequency.push(name);
      if (plan.installmentYears === null && plan.installmentsCount === null) {
        const estimate = estimateYears(plan, ctx.unitPrice ?? null);
        noLength.push(
          estimate === null ? name : `${name} (the amounts suggest about ${estimate} years)`,
        );
      }
    }
    plans.push(plan);
    checked.push(raw);
  }
  if (noFrequency.length > 0) {
    reasons.push(
      `How often installments are paid (monthly, quarterly...) is not written: ${noFrequency.join(', ')}`,
    );
  }
  if (noLength.length > 0) {
    reasons.push(`Number of installment years is not written: ${noLength.join(', ')}`);
  }
  return { plans, reasons, checked };
}

/**
 * How many years a plan with equal installments would take to pay off, from
 * its price, down payment and installment amount, rounded to half a year.
 * Only a hint for the reviewer (never stored): plans often add delivery or
 * yearly payments. Null when the amounts are missing or the answer is odd.
 */
export function estimateYears(plan: PaymentPlan, unitPrice: number | null): number | null {
  const price = plan.planPrice ?? unitPrice;
  if (price === null || plan.installmentAmount === null || plan.installmentFrequency === null) {
    return null;
  }
  const down =
    plan.downPaymentAmount ??
    (plan.downPaymentPercent !== null ? (price * plan.downPaymentPercent) / 100 : null);
  if (down === null || plan.installmentAmount <= 0) return null;
  const payments = (price - down) / plan.installmentAmount;
  const years = Math.round((payments / PAYMENTS_PER_YEAR[plan.installmentFrequency]) * 2) / 2;
  return years >= 1 && years <= 15 ? years : null;
}

/** What the plan costs per month, in minor units; null without an amount or frequency. */
export function monthlyEquivalent(plan: PaymentPlan): number | null {
  if (plan.installmentAmount === null || plan.installmentFrequency === null) return null;
  return Math.round((plan.installmentAmount * PAYMENTS_PER_YEAR[plan.installmentFrequency]) / 12);
}

/** The unit's own payment columns that follow its first plan. */
export type PlanColumns = Pick<
  Unit,
  | 'downPayment'
  | 'downPaymentAmount'
  | 'installmentsCount'
  | 'installmentYears'
  | 'installmentFrequency'
>;

/**
 * The unit's own columns taken from its first plan, the way `normalizeUnit`
 * fills them: a down payment stated only as an amount becomes a percent of
 * the unit's lowest price (both in minor units). No plan: all empty.
 */
export function columnsFromPlan(
  plan: PaymentPlan | undefined,
  minPrice: number | null,
): PlanColumns {
  if (!plan) {
    return {
      downPayment: null,
      downPaymentAmount: null,
      installmentsCount: null,
      installmentYears: null,
      installmentFrequency: null,
    };
  }
  let downPayment = plan.downPaymentPercent;
  if (downPayment === null && plan.downPaymentAmount !== null && minPrice) {
    const percent = Math.round((plan.downPaymentAmount / minPrice) * 1000) / 10;
    downPayment = percent <= 100 ? percent : null;
  }
  return {
    downPayment,
    downPaymentAmount: plan.downPaymentAmount,
    installmentsCount: plan.installmentsCount,
    installmentYears: plan.installmentYears,
    installmentFrequency: plan.installmentFrequency,
  };
}
