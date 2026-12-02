import type { RawUnit } from '@reb/schema';
import { describe, expect, it } from 'vitest';
import {
  appearsIn,
  isLearnedPriceReason,
  isNameReason,
  nameReasonFields,
  MILLIONS_ASSUMED_REASON,
  normalizeUnit,
  PRICE_RANGE_FACTOR,
  priceReason,
  scoreConfidence,
  type NormalizeContext,
} from '../src/index.ts';

const blank: RawUnit = {
  category: null,
  developer: null,
  project: null,
  city: null,
  unit_type: null,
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

const MESSAGE =
  'ميفيدا التجمع شقة 3 غرف 150 متر الدور التالت نص تشطيب يبدأ من 9.5 مليون مقدم 10% على 8 سنين ربع سنوي صيانة 8% استلام 2028';

const ctx = (overrides: Partial<NormalizeContext> = {}): NormalizeContext => ({
  sourceText: MESSAGE,
  sentAt: new Date('2026-10-26T00:00:00Z'),
  developer: null,
  project: { id: 7, name: 'Mivida', similarity: 1, developerId: 2, cityId: 1 },
  city: { id: 1, name: 'New Cairo', similarity: 1 },
  suggestions: { developer: null, project: null, city: null },
  ...overrides,
});

const raw: RawUnit = {
  ...blank,
  project: 'ميفيدا',
  city: 'التجمع',
  unit_type: 'Apartment',
  finishing: 'Semi-finished',
  floor: 'الدور التالت',
  bedrooms: '3 غرف',
  area: '150 متر',
  price: 'يبدأ من 9.5 مليون',
  down_payment: 'مقدم 10%',
  installments: 'على 8 سنين ربع سنوي',
  maintenance: 'صيانة 8%',
  delivery: 'استلام 2028',
  evidence: { project: 'ميفيدا', unit_type: 'شقة', area: '150 متر', price: 'يبدأ من 9.5 مليون' },
};

describe('normalizeUnit', () => {
  it('turns raw phrases into template values, computing everything in code', () => {
    const unit = normalizeUnit(raw, ctx());
    expect(unit).toMatchObject({
      category: 'Residential',
      developerId: 2, // from the matched project
      projectId: 7,
      cityId: 1,
      unitType: 'Apartment',
      floor: '3',
      finishingSpecs: 'Semi-finished',
      minArea: 150,
      maxArea: 150,
      minPrice: 950_000_000, // EGP 9.5M in piastres
      maxPrice: null, // "starting from": Min only
      priceCurrency: 'EGP',
      deliveryYear: 2028,
      downPayment: 10,
      installmentYears: 8,
      installmentFrequency: 'quarterly',
      installmentsCount: 32,
      maintenance: 8,
      maintenanceCurrency: '%',
      bedrooms: 3,
      readyToMove: false,
    });
    expect(unit.confidence).toBe(1);
    expect(unit.needsReview).toBe(false);
  });

  it('drops values that are not in the message (no invention) and asks for review', () => {
    const unit = normalizeUnit({ ...raw, price: '12 مليون', developer: 'Emaar' }, ctx());
    expect(unit.minPrice).toBeNull();
    expect(unit.reviewReasons).toEqual(
      expect.arrayContaining([
        'Dropped developer "Emaar": not found in the message',
        'Dropped price "12 مليون": not found in the message',
        'No price',
      ]),
    );
    expect(unit.needsReview).toBe(true);
  });

  it('keeps the building label as written, trimmed and short', () => {
    const text = `${MESSAGE} BUILDING V-02`;
    expect(normalizeUnit({ ...raw, building: '  V-02 ' }, ctx({ sourceText: text })).building).toBe(
      'V-02',
    );
    expect(
      normalizeUnit({ ...raw, building: '  ' }, ctx({ sourceText: text })).building,
    ).toBeNull();
    expect(normalizeUnit(raw, ctx()).building).toBeNull();
    // Like every copied field, a building that is not in the message is dropped.
    expect(
      normalizeUnit({ ...raw, building: 'V-09' }, ctx({ sourceText: text })).building,
    ).toBeNull();
  });

  it('accepts values written with different digits or spacing than the message', () => {
    expect(appearsIn('١٥٠ متر', MESSAGE)).toBe(true);
    expect(appearsIn('9.5مليون', 'السعر 9.5 مليون')).toBe(true);
    expect(appearsIn('Mountain View', MESSAGE)).toBe(false);
  });

  it('flags evidence that is not a real quote', () => {
    const unit = normalizeUnit(
      { ...raw, evidence: { ...raw.evidence, price: 'السعر 9 مليون' } },
      ctx(),
    );
    expect(unit.reviewReasons).toContain('Evidence for price is not a quote from the message');
  });

  it('reads a bare "6.5" price as millions, but asks for review', () => {
    const unit = normalizeUnit(
      { ...raw, price: 'السعر 6.5' },
      ctx({ sourceText: `${MESSAGE} السعر 6.5` }),
    );
    expect(unit.minPrice).toBe(650_000_000);
    expect(unit.reviewReasons).toContain('Price had no "million"/"thousand"; read as millions');
  });

  it('keeps USD prices in USD and flags them', () => {
    const unit = normalizeUnit(
      { ...raw, price: '250,000 $' },
      ctx({ sourceText: `${MESSAGE} 250,000 $` }),
    );
    expect(unit).toMatchObject({
      priceCurrency: 'USD',
      minPrice: 25_000_000,
      maxPrice: 25_000_000,
    });
    expect(unit.reviewReasons).toContain('Priced in USD');
  });

  it('computes the down-payment percent from an amount and keeps the amount', () => {
    const text = 'شقة 150 متر السعر 10 مليون مقدم مليون';
    const unit = normalizeUnit(
      { ...raw, price: 'السعر 10 مليون', down_payment: 'مقدم مليون', area: '150 متر' },
      ctx({ sourceText: text }),
    );
    expect(unit).toMatchObject({ downPayment: 10, downPaymentAmount: 100_000_000 });
  });

  it('marks ready-to-move units and leaves the delivery year empty', () => {
    const unit = normalizeUnit(
      { ...raw, delivery: 'استلام فوري' },
      ctx({ sourceText: `${MESSAGE} استلام فوري` }),
    );
    expect(unit).toMatchObject({ readyToMove: true, deliveryYear: null });
  });

  it('records unknown names for review and keeps them in extras', () => {
    const unit = normalizeUnit(
      { ...raw, project: 'كمبوند جديد' },
      ctx({ sourceText: `${MESSAGE} كمبوند جديد`, project: null, city: null }),
    );
    expect(unit.projectId).toBeNull();
    expect(unit.extras).toMatchObject({ unmatched: { project: 'كمبوند جديد', city: 'التجمع' } });
    expect(unit.confidence).toBeLessThan(0.7);
    expect(unit.needsReview).toBe(true);
  });

  it('notes a fuzzy name match', () => {
    const unit = normalizeUnit(
      raw,
      ctx({ project: { id: 7, name: 'Mivida', similarity: 0.62, developerId: 2, cityId: 1 } }),
    );
    expect(unit.reviewReasons).toContain('project "ميفيدا" matched "Mivida" by similarity (0.62)');
  });

  it("prefers the project's developer and city when they conflict", () => {
    const unit = normalizeUnit(raw, ctx({ city: { id: 9, name: 'Sheikh Zayed', similarity: 1 } }));
    expect(unit.cityId).toBe(1);
    expect(unit.reviewReasons).toContain(
      'Project "Mivida" is not in "Sheikh Zayed"; used the project\'s city',
    );
  });

  it('infers category from unit type when not stated', () => {
    expect(normalizeUnit({ ...raw, unit_type: 'Clinic' }, ctx()).category).toBe('Medical');
    expect(normalizeUnit({ ...raw, unit_type: 'Office' }, ctx()).category).toBe('Administrative');
  });

  it('flags an implausible price per square metre', () => {
    const text = 'شقة 150 متر السعر 90 الف';
    const unit = normalizeUnit(
      { ...raw, price: 'السعر 90 الف', area: '150 متر' },
      ctx({ sourceText: text }),
    );
    expect(unit.reviewReasons.some((r) => r.startsWith('Price per m²'))).toBe(true);
  });
});

describe('names', () => {
  it('suggests instead of attaching a weak match', () => {
    const text = 'Zomra East شقة 150 متر السعر 9.5 مليون';
    const unit = normalizeUnit(
      { ...raw, project: 'Zomra East', city: null, price: 'السعر 9.5 مليون' },
      ctx({
        sourceText: text,
        project: null,
        city: null,
        suggestions: {
          developer: null,
          project: { id: 7, name: 'ZED East', similarity: 0.43 },
          city: null,
        },
      }),
    );
    expect(unit.projectId).toBeNull();
    expect(unit.extras.unmatched).toMatchObject({ project: 'Zomra East' });
    expect((unit.extras.suggested as { project: { id: number } }).project.id).toBe(7);
    expect(unit.reviewReasons).toContain(
      'project "Zomra East" is not in the known list (closest: ZED East, 0.43)',
    );
  });

  it('keeps the price score it used, for later re-checks', () => {
    // A plain-digit price has no "million"/"thousand": it scores 0.6 without any reason.
    const text = 'ميفيدا شقة 150 متر السعر 6500000';
    const plain = normalizeUnit(
      { ...raw, city: null, price: 'السعر 6500000', evidence: { ...raw.evidence, price: null } },
      ctx({ sourceText: text, city: null }),
    );
    expect(plain.minPrice).toBe(650_000_000);
    expect(plain.reviewReasons).not.toContain(MILLIONS_ASSUMED_REASON);
    expect(plain.extras.priceFactor).toBe(0.6);
    expect(normalizeUnit(raw, ctx()).extras.priceFactor).toBe(1);
    expect(normalizeUnit({ ...raw, price: null }, ctx()).extras.priceFactor).toBe(0);
  });

  it('records names as written', () => {
    const text = 'Taj misr Dejoya 2 R8 شقة 150 متر السعر 9.5 مليون';
    const unit = normalizeUnit(
      {
        ...raw,
        developer: 'Taj misr',
        project: 'Dejoya 2 R8',
        city: null,
        price: 'السعر 9.5 مليون',
      },
      ctx({ sourceText: text, project: null, city: null }),
    );
    expect(unit.extras.written).toEqual({
      developer: ['Taj misr'],
      project: ['Dejoya 2 R8'],
      city: [],
    });
  });

  it('recognises name reasons', () => {
    for (const reason of [
      'project "X" is not in the known list',
      'project "Zomra East" is not in the known list (closest: ZED East, 0.43)',
      'project "X" matched "Y" by similarity (0.77)',
      'Developer "A" does not build "B"; used the project\'s developer',
      'Project "B" is not in "C"; used the project\'s city',
    ]) {
      expect(isNameReason(reason)).toBe(true);
    }
    expect(isNameReason('No area')).toBe(false);
    expect(isNameReason('Price per m² (4132 EGP) looks wrong')).toBe(false);
  });

  it('says which names a name reason is about', () => {
    expect(nameReasonFields('project "X" is not in the known list')).toEqual(['project']);
    expect(nameReasonFields('city "Y" matched "Z" by similarity (0.80)')).toEqual(['city']);
    expect(nameReasonFields('developer "A" is not in the known list (closest: B, 0.5)')).toEqual([
      'developer',
    ]);
    // The clash reasons are about the project too: another project ends them.
    expect(
      nameReasonFields(`Developer "A" does not build "B"; used the project's developer`),
    ).toEqual(['developer', 'project']);
    expect(nameReasonFields(`Project "B" is not in "C"; used the project's city`)).toEqual([
      'city',
      'project',
    ]);
    expect(nameReasonFields('No area')).toEqual([]);
  });

  it('scores confidence like before', () => {
    expect(normalizeUnit(raw, ctx()).confidence).toBe(1);
    expect(
      scoreConfidence({
        projectSimilarity: 1,
        developerPart: 1,
        hasUnitType: true,
        priceFactor: 1,
        hasArea: true,
      }),
    ).toBe(1);
    expect(
      scoreConfidence({
        projectSimilarity: 0.4,
        developerPart: 0.6,
        hasUnitType: false,
        priceFactor: 0.6,
        hasArea: true,
      }),
    ).toBe(0.54);
  });
});

describe('learned price range', () => {
  const usual = { median: 41_000, projectName: 'Dejoya 2 R8', unitType: 'Apartment' };
  const text = 'شقة 264 متر السعر 1091000';
  const priced = { ...raw, area: '264 متر', price: 'السعر 1091000' };

  it('flags a price far from the usual one', () => {
    const unit = normalizeUnit(priced, ctx({ sourceText: text, usualPricePerM2: usual }));
    expect(unit.reviewReasons).toContain(
      'Price per m² 4,133 EGP is far from the usual 41,000 for Dejoya 2 R8 apartments',
    );
  });

  it('accepts a price within 2.5x', () => {
    expect(PRICE_RANGE_FACTOR).toBe(2.5);
    expect(priceReason(30_000, usual)).toBeNull();
    expect(priceReason(41_000 * 2.5, usual)).toBeNull();
    expect(priceReason(41_000 / 2.5 - 1, usual)).not.toBeNull();
  });

  it('falls back to the fixed range without a learned one', () => {
    expect(priceReason(4_132, null)).toBeNull();
    expect(priceReason(2_000, null)).toBe('Price per m² (2000 EGP) looks wrong');
  });

  it('skips the check without area or in USD', () => {
    const noArea = normalizeUnit(
      { ...priced, area: null },
      ctx({ sourceText: text, usualPricePerM2: usual }),
    );
    expect(noArea.reviewReasons.some((r) => r.startsWith('Price per m²'))).toBe(false);
    const usd = normalizeUnit(
      { ...priced, price: 'السعر 1091000 دولار' },
      ctx({ sourceText: `${text} دولار`, usualPricePerM2: usual }),
    );
    expect(usd.reviewReasons).toContain('Priced in USD');
    expect(usd.reviewReasons.some((r) => r.startsWith('Price per m²'))).toBe(false);
  });
});

describe('isLearnedPriceReason', () => {
  it('matches only the learned text', () => {
    expect(
      isLearnedPriceReason('Price per m² 4,133 EGP is far from the usual 41,000 for X apartments'),
    ).toBe(true);
    expect(isLearnedPriceReason('Price per m² (2000 EGP) looks wrong')).toBe(false);
    expect(isLearnedPriceReason('No area')).toBe(false);
  });
});

describe('payment plans on a unit', () => {
  const planBlank = {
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
  const text = `${MESSAGE} خطة 1: مقدم 20% على 5 سنين شهري. خطة 2: مقدم 5% كاش خصم 12%`;

  it('fills the unit columns from the first plan and keeps every plan', () => {
    const unit = normalizeUnit(
      {
        ...raw,
        down_payment: null,
        installments: null,
        payment_plans: [
          { ...planBlank, down_payment: 'مقدم 20%', installments: 'على 5 سنين شهري' },
          { ...planBlank, down_payment: 'مقدم 5%', cash_discount: 'خصم 12%' },
        ],
      },
      ctx({ sourceText: text }),
    );
    expect(unit.paymentPlans).toHaveLength(2);
    expect(unit).toMatchObject({
      downPayment: 20,
      installmentYears: 5,
      installmentFrequency: 'monthly',
      installmentsCount: 60,
      // The cash discount of the second plan is kept (it used to be lost
      // because only the first plan was read).
      cashDiscount: 12,
      cashDiscountType: 'Percentage',
    });
  });

  it('takes the cash discount from the first plan', () => {
    const unit = normalizeUnit(
      {
        ...raw,
        payment_plans: [{ ...planBlank, down_payment: 'مقدم 5%', cash_discount: 'خصم 12%' }],
      },
      ctx({ sourceText: text }),
    );
    expect(unit).toMatchObject({
      downPayment: 5,
      cashDiscount: 12,
      cashDiscountType: 'Percentage',
    });
  });

  it('keeps the old behaviour when there are no plans', () => {
    const unit = normalizeUnit(raw, ctx());
    expect(unit.paymentPlans).toEqual([]);
    expect(unit).toMatchObject({ downPayment: 10, installmentYears: 8, installmentsCount: 32 });
  });

  it('reports a dropped plan phrase in the unit review reasons', () => {
    const unit = normalizeUnit(
      { ...raw, payment_plans: [{ ...planBlank, down_payment: 'مقدم 77%' }] },
      ctx(),
    );
    expect(unit.reviewReasons).toContain(
      'Dropped down_payment "مقدم 77%": not found in the message',
    );
  });
});
