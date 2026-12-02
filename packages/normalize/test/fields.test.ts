import { describe, expect, it } from 'vitest';
import { detectCurrency, parseDelivery, parseFloor, parseInstallments } from '../src/index.ts';

const sent = new Date('2026-10-26T10:00:00Z');

describe('detectCurrency', () => {
  it.each<[string, 'EGP' | 'USD']>([
    ['6.5 مليون', 'EGP'],
    ['6.5 مليون جنيه', 'EGP'],
    ['250,000$', 'USD'],
    ['250k USD', 'USD'],
    ['250 ألف دولار', 'USD'],
  ])('%s → %s', (input, expected) => {
    expect(detectCurrency(input)).toBe(expected);
  });
});

describe('parseDelivery', () => {
  it.each<[string, number | null, boolean]>([
    ['Q3 2027', 2027, false],
    ['تسليم 2028', 2028, false],
    ['استلام ٢٠٢٩', 2029, false],
    ['Q4-28', 2028, false],
    ['استلام فوري', null, true],
    ['RTM', null, true],
    ['ready to move', null, true],
    ['جاهز للسكن', null, true],
    ['بعد 3 سنين', 2029, false],
    ['delivery in 4 years', 2030, false],
    ['', null, false],
  ])('%s', (input, year, readyToMove) => {
    expect(parseDelivery(input, sent)).toMatchObject({ year, readyToMove });
  });

  it('flags two different years', () => {
    expect(parseDelivery('2027 / 2028', sent)).toEqual({
      year: 2027,
      readyToMove: false,
      ambiguous: true,
    });
  });
});

describe('parseInstallments', () => {
  it.each<[string, number | null, string | null, number | null]>([
    ['8 years quarterly', 8, 'quarterly', 32],
    ['على 8 سنين ربع سنوي', 8, 'quarterly', 32],
    ['اقساط شهرية على 6 سنين', 6, 'monthly', 72],
    ['تقسيط 10 سنوات نص سنوي', 10, 'semi-annual', 20],
    ['7 years annually', 7, 'annual', 7],
    ['على 7 سنين', 7, null, null],
    ['96 شهر', 8, 'monthly', 96],
    ['كل 3 شهور على 5 سنين', 5, 'quarterly', 20],
    ['سنتين', 2, null, null],
    // Lengths written in words, with halves, or hyphenated.
    ['تمن سنين ربع سنوي', 8, 'quarterly', 32],
    ['على خمس سنوات شهري', 5, 'monthly', 60],
    ['over eight years, quarterly', 8, 'quarterly', 32],
    ['10-year plan, semi-annual installments', 10, 'semi-annual', 20],
    ['3 سنين ونص اقساط شهرية', 3.5, 'monthly', 42],
    ['سنة ونص', 1.5, null, null],
    ['سنتين ونص ربع سنوي', 2.5, 'quarterly', 10],
    ['8Y Quarterly', 8, 'quarterly', 32],
    // Frequencies written as a cycle.
    ['تقسيط على ٧ سنين كل ٣ شهور', 7, 'quarterly', 28],
    ['every 6 months over 6 years', 6, 'semi-annual', 12],
    ['equal installments every 3 months for 8 years', 8, 'quarterly', 32],
    ['قسط كل سنة على 5 سنين', 5, 'annual', 5],
    ['اقساط ربع سنوية', null, 'quarterly', null],
    // A count with a frequency gives the length; a length in months keeps its frequency.
    ['32 quarterly installments', 8, 'quarterly', 32],
    ['120 قسط شهري', 10, 'monthly', 120],
    ['over 36 months, quarterly', 3, 'quarterly', 12],
    ['48 months', 4, 'monthly', 48],
    // A count that fits the years and frequency.
    ['28 قسط ربع سنوي على 7 سنين', 7, 'quarterly', 28],
  ])('%s', (input, years, frequency, count) => {
    expect(parseInstallments(input)).toEqual({ years, frequency, count, problem: null });
  });

  it('flags two different frequencies instead of picking one', () => {
    const parsed = parseInstallments('monthly or quarterly over 8 years');
    expect(parsed).toMatchObject({ years: 8, frequency: null, count: null });
    expect(parsed.problem).toBe('Installments name more than one frequency (quarterly, monthly)');
  });

  it('flags a stated count that does not fit the years and frequency', () => {
    const parsed = parseInstallments('24 قسط ربع سنوي على 8 سنين');
    expect(parsed).toMatchObject({ years: 8, frequency: 'quarterly', count: 32 });
    expect(parsed.problem).toBe('Installments say 24 payments, but 8 years quarterly is 32');
  });

  it('flags a cycle the template has no frequency for (every 2 months)', () => {
    const parsed = parseInstallments('كل شهرين على 4 سنين');
    expect(parsed).toMatchObject({ years: 4, frequency: null, count: null });
    expect(parsed.problem).toContain('no matching frequency');
  });
});

describe('parseFloor', () => {
  it.each<[string, string | null]>([
    ['أرضي بجاردن', 'Ground'],
    ['ground floor', 'Ground'],
    ['روف', 'Roof'],
    ['الدور التالت', '3'],
    ['الدور الثالث', '3'],
    ['3rd floor', '3'],
    ['دور 5', '5'],
    ['1-5', '1-5'],
    ['من 1 الى 5', '1-5'],
    ['', null],
    // English ordinal words, as written under a heading.
    ['First Floor', '1'],
    ['second floor', '2'],
    ['Third', '3'],
    ['TENTH FLOOR', '10'],
    ['Ground Floor', 'Ground'],
    // Lists of floors: consecutive → a range, otherwise each number.
    ['5th & 6 & 7', '5-7'],
    ['5, 6 and 7', '5-7'],
    ['5/6/7', '5-7'],
    ['2 & 5', '2, 5'],
    ['first & second', '1-2'],
    ['الدور 3 و 4', '3-4'],
    ['3 و4 و 7', '3, 4, 7'],
  ])('%s → %s', (input, expected) => {
    expect(parseFloor(input)).toBe(expected);
  });
});
