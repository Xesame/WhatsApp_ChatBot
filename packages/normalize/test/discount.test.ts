import type { RawPaymentPlan, RawUnit } from '@reb/schema';
import { describe, expect, it } from 'vitest';
import {
  checkCashDiscount,
  normalizeUnit,
  parseDiscount,
  type DiscountPhrases,
  type NormalizeContext,
} from '../src/index.ts';

/**
 * Cash discounts in the forms brokers post them. Hassan (2 Dec 2026): the
 * price before, the discount and the price after must be read separately
 * and must agree; anything missing or off goes to Review.
 */

const phrases = (p: Partial<DiscountPhrases>): DiscountPhrases => ({
  price: null,
  before: null,
  discount: null,
  after: null,
  ...p,
});
const egp = { currency: 'EGP' as const };

describe('parseDiscount', () => {
  it.each<[string, number | null, number | null, boolean]>([
    ['خصم 15% كاش', 15, null, false],
    ['خصم كاش ١٥٪', 15, null, false],
    ['Cash discount 12.5%', 12.5, null, false],
    ['خصم 1.5 مليون للكاش', null, 1_500_000, false],
    ['Discount 1,200,000 EGP', null, 1_200_000, false],
    ['خصم 20% (2,000,000 ج)', 20, 2_000_000, false],
    // Excel stores 15% as 0.15; read back as a percent, and said so.
    ['0.15', 15, null, true],
    // A small count next to a percent is not money.
    ['خصم 10% لمدة 3 شهور', 10, null, false],
  ])('%s', (text, percent, amount, fractionRead) => {
    expect(parseDiscount(text)).toEqual({ percent, amount, fractionRead });
  });
});

describe('checkCashDiscount', () => {
  it('works out the price after the discount when the price before and the percent are written', () => {
    const { offer, reasons } = checkCashDiscount(
      phrases({
        price: 'السعر 10,000,000 ج',
        before: 'السعر 10,000,000 ج',
        discount: 'خصم 15% كاش',
      }),
      egp,
    );
    expect(reasons).toEqual([]);
    expect(offer).toEqual({
      currency: 'EGP',
      priceBefore: 1_000_000_000,
      discountPercent: 15,
      discountAmount: 150_000_000,
      priceAfter: 850_000_000,
      computed: ['priceAfter'],
    });
  });

  it('accepts all three when they add up (rounded by the broker)', () => {
    const { offer, reasons } = checkCashDiscount(
      phrases({
        before: 'Total price: 3,952,000 L.E',
        discount: 'Cash discount 10%',
        after: 'Cash price: 3,557,000 L.E', // exactly 3,556,800
      }),
      egp,
    );
    expect(reasons).toEqual([]);
    expect(offer).toMatchObject({ priceAfter: 355_700_000, computed: [] });
  });

  it('flags three numbers that do not add up', () => {
    const { reasons } = checkCashDiscount(
      phrases({
        before: 'السعر 10 مليون',
        discount: 'خصم 15%',
        after: 'بعد الخصم 8 مليون',
      }),
      egp,
    );
    expect(reasons).toEqual([
      'Cash discount does not add up: 10,000,000 EGP minus 15% is 8,500,000 EGP, but the message says 8,000,000 EGP',
    ]);
  });

  it('works out the discount from the prices before and after', () => {
    const { offer, reasons } = checkCashDiscount(
      phrases({ before: 'السعر 12 مليون', after: 'الكاش 9.6 مليون' }),
      egp,
    );
    expect(reasons).toEqual([]);
    expect(offer).toMatchObject({
      discountPercent: 20,
      discountAmount: 240_000_000,
      computed: ['discount'],
    });
  });

  it('works out the price before from the price after and the percent', () => {
    const { offer, reasons } = checkCashDiscount(
      phrases({ discount: 'خصم 20%', after: 'بعد الخصم 8 مليون' }),
      egp,
    );
    expect(reasons).toEqual([]);
    expect(offer).toMatchObject({ priceBefore: 1_000_000_000, computed: ['priceBefore'] });
  });

  it('asks when only the general price is written: before or after the discount?', () => {
    const { offer, reasons } = checkCashDiscount(
      phrases({ price: '7,250,000 EGP', discount: 'خصم 10% كاش' }),
      egp,
    );
    expect(reasons).toEqual([
      'Cash discount: the message does not say whether 7,250,000 EGP is the price before or after the discount; read as before (check it)',
    ]);
    expect(offer).toMatchObject({ priceBefore: 725_000_000, priceAfter: 652_500_000 });
  });

  it('flags a listed price that is really the price after the discount', () => {
    const { reasons } = checkCashDiscount(
      phrases({
        price: '8.5 مليون',
        before: 'بدل 10 مليون',
        discount: 'خصم 15%',
        after: '8.5 مليون كاش',
      }),
      egp,
    );
    expect(reasons).toEqual([
      'Price 8,500,000 EGP is the price after the cash discount; the price before it is 10,000,000 EGP',
    ]);
  });

  it('fixes a price read as a range from the prices before and after the discount', () => {
    const { reasons, listedPriceFix } = checkCashDiscount(
      phrases({
        price: '10 مليون - 8.5 مليون',
        before: '10 مليون',
        discount: 'خصم 15%',
        after: '8.5 مليون',
      }),
      egp,
    );
    expect(listedPriceFix).toBe(10_000_000);
    expect(reasons[0]).toContain('are the prices after and before the cash discount');
  });

  it('flags a discount with nothing to apply it to', () => {
    expect(checkCashDiscount(phrases({ discount: 'خصم 15% كاش' }), egp).reasons).toEqual([
      'Cash discount is written, but no price to apply it to',
    ]);
  });

  it('flags a price after the discount with no discount', () => {
    expect(checkCashDiscount(phrases({ after: 'Cash price 6,000,000' }), egp).reasons).toEqual([
      'Cash discount: price after the discount 6,000,000 EGP is written, but neither the price before it nor the discount',
    ]);
  });

  it('flags an impossible or unusual discount', () => {
    expect(
      checkCashDiscount(phrases({ before: '5,000,000', discount: 'خصم 120%' }), egp).reasons,
    ).toContain('Cash discount of 120% is impossible');
    expect(
      checkCashDiscount(phrases({ before: '5,000,000', discount: 'خصم 60%' }), egp).reasons,
    ).toContain('Cash discount of 60% is unusually large (check it)');
    expect(
      checkCashDiscount(phrases({ before: '5,000,000', after: '5,500,000' }), egp).reasons,
    ).toContain(
      'Cash discount: price after the discount 5,500,000 EGP is not below the price before it 5,000,000 EGP',
    );
  });

  it('checks a percent against an amount written next to it', () => {
    expect(
      checkCashDiscount(phrases({ before: '10,000,000', discount: 'خصم 20% (1,500,000 ج)' }), egp)
        .reasons,
    ).toEqual([
      'Cash discount: 20% of 10,000,000 EGP is 2,000,000 EGP, but the message says 1,500,000 EGP',
    ]);
  });

  it('says when a spreadsheet fraction was read as a percent', () => {
    const { offer, reasons } = checkCashDiscount(
      phrases({ before: '9800000', discount: '0.15' }),
      egp,
    );
    expect(reasons).toEqual(['Cash discount "0.15" read as 15% (check it)']);
    expect(offer).toMatchObject({ priceAfter: 833_000_000 });
  });

  it('keeps US dollars', () => {
    const { offer } = checkCashDiscount(
      phrases({ before: '$450,000', discount: '10% cash discount' }),
      egp,
    );
    expect(offer).toMatchObject({ currency: 'USD', priceAfter: 40_500_000 });
  });
});

// --- Whole listings, as the model returns them -----------------------------

const blankPlan: RawPaymentPlan = {
  label: null,
  down_payment: null,
  installment_amount: null,
  installments: null,
  plan_price: null,
  cash_discount: null,
  price_before_discount: null,
  price_after_discount: null,
  notes: null,
};

const blankUnit: RawUnit = {
  category: null,
  developer: null,
  project: null,
  city: null,
  unit_type: 'Apartment',
  unit_code: null,
  floor: null,
  building: null,
  finishing: null,
  bedrooms: null,
  bathrooms: null,
  area: null,
  land_area: null,
  garden_area: null,
  outdoor_area: null,
  price: null,
  delivery: null,
  maintenance: null,
  down_payment: null,
  installments: null,
  cash_discount: null,
  price_before_discount: null,
  price_after_discount: null,
  payment_plans: [],
  notes: null,
  evidence: { project: null, unit_type: null, area: null, price: null },
};

const ctx = (sourceText: string): NormalizeContext => ({
  sourceText,
  sentAt: new Date('2026-12-02T10:00:00Z'),
  developer: null,
  project: { id: 7, name: 'Mivida', similarity: 1, developerId: 2, cityId: 1 },
  city: null,
  suggestions: { developer: null, project: null, city: null },
});

const discountReasons = (reasons: string[]) =>
  reasons.filter((r) => /discount|installment|frequency|years/i.test(r));

describe('normalizeUnit with a cash discount', () => {
  const MESSAGE = `ميفيدا - شقة 165 متر
السعر 10,000,000 ج
خصم 15% كاش
يعني الكاش 8,500,000 ج
او مقدم 10% والباقي على 8 سنين ربع سنوي`;

  it('keeps the price before, the discount and the price after, all checked', () => {
    const unit = normalizeUnit(
      {
        ...blankUnit,
        area: '165 متر',
        price: 'السعر 10,000,000 ج',
        price_before_discount: 'السعر 10,000,000 ج',
        cash_discount: 'خصم 15% كاش',
        price_after_discount: 'الكاش 8,500,000 ج',
        payment_plans: [
          { ...blankPlan, down_payment: 'مقدم 10%', installments: 'على 8 سنين ربع سنوي' },
          {
            ...blankPlan,
            label: 'كاش',
            cash_discount: 'خصم 15% كاش',
            price_after_discount: 'الكاش 8,500,000 ج',
          },
        ],
      },
      ctx(MESSAGE),
    );
    expect(discountReasons(unit.reviewReasons)).toEqual([]);
    expect(unit).toMatchObject({
      minPrice: 1_000_000_000,
      cashDiscount: 15,
      cashDiscountType: 'Percentage',
      installmentYears: 8,
      installmentFrequency: 'quarterly',
      installmentsCount: 32,
    });
    expect(unit.extras.cashOffer).toEqual({
      currency: 'EGP',
      priceBefore: 1_000_000_000,
      discountPercent: 15,
      discountAmount: 150_000_000,
      priceAfter: 850_000_000,
      computed: [],
    });
    expect(unit.paymentPlans[1]).toMatchObject({ cash: true, planPrice: 850_000_000 });
  });

  it('sends the listing to Review when the cash price does not add up', () => {
    const text = MESSAGE.replace('8,500,000', '8,000,000');
    const unit = normalizeUnit(
      {
        ...blankUnit,
        area: '165 متر',
        price: 'السعر 10,000,000 ج',
        price_before_discount: 'السعر 10,000,000 ج',
        cash_discount: 'خصم 15% كاش',
        price_after_discount: 'الكاش 8,000,000 ج',
      },
      ctx(text),
    );
    expect(unit.needsReview).toBe(true);
    expect(unit.reviewReasons).toContain(
      'Cash discount does not add up: 10,000,000 EGP minus 15% is 8,500,000 EGP, but the message says 8,000,000 EGP',
    );
  });

  it('reads the discount of a cash plan listed after the installment plans', () => {
    const text = `Zeltara - 3BR 180m
Total price 12,600,000 EGP
Plan 1: 5% DP over 10 years monthly
Plan 2: Cash 25% discount, total after discount 9,450,000 EGP`;
    const unit = normalizeUnit(
      {
        ...blankUnit,
        area: '180m',
        price: 'Total price 12,600,000 EGP',
        payment_plans: [
          {
            ...blankPlan,
            label: 'Plan 1',
            down_payment: '5% DP',
            installments: 'over 10 years monthly',
          },
          {
            ...blankPlan,
            label: 'Plan 2',
            cash_discount: 'Cash 25% discount',
            price_after_discount: 'total after discount 9,450,000 EGP',
          },
        ],
      },
      ctx(text),
    );
    expect(discountReasons(unit.reviewReasons)).toEqual([]);
    expect(unit).toMatchObject({
      cashDiscount: 25,
      installmentYears: 10,
      installmentsCount: 120,
      installmentFrequency: 'monthly',
    });
    expect(unit.extras.cashOffer).toMatchObject({
      priceBefore: 1_260_000_000,
      priceAfter: 945_000_000,
    });
  });

  it('fills the template discount from the prices before and after when no percent is written', () => {
    const text = 'فيلا 300 متر السعر 30 مليون والكاش 24 مليون';
    const unit = normalizeUnit(
      {
        ...blankUnit,
        unit_type: 'Villa',
        area: '300 متر',
        price: 'السعر 30 مليون',
        price_before_discount: 'السعر 30 مليون',
        price_after_discount: 'الكاش 24 مليون',
      },
      ctx(text),
    );
    expect(discountReasons(unit.reviewReasons)).toEqual([]);
    expect(unit).toMatchObject({ cashDiscount: 20, cashDiscountType: 'Percentage' });
    expect(unit.extras.cashOffer).toMatchObject({ computed: ['discount'] });
  });

  it('asks how often the installments are paid when only the years are written', () => {
    const text = 'شقة 120 متر 5 مليون مقدم 10% على 7 سنين';
    const unit = normalizeUnit(
      {
        ...blankUnit,
        area: '120 متر',
        price: '5 مليون',
        payment_plans: [{ ...blankPlan, down_payment: 'مقدم 10%', installments: 'على 7 سنين' }],
      },
      ctx(text),
    );
    expect(unit.reviewReasons).toContain(
      'How often installments are paid (monthly, quarterly...) is not written: Plan 1',
    );
    expect(unit).toMatchObject({ installmentYears: 7, installmentFrequency: null });
  });
});
