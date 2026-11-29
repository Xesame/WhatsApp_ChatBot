import { describe, expect, it } from 'vitest';
import {
  chooseKept,
  compareUnits,
  DEFAULT_TOLERANCES,
  findDuplicates,
  looseTolerances,
  pairKey,
  planMerges,
  type SweepUnit,
} from '../src/index.ts';

let nextId = 1;
const unit = (overrides: Partial<SweepUnit> = {}): SweepUnit => {
  const id = overrides.id ?? nextId++;
  return {
    id,
    status: 'active',
    messageIds: [id * 100],
    approved: false,
    firstSeenAt: new Date('2026-11-01T10:00:00Z'),
    projectId: 7,
    developerId: 2,
    unitType: 'Apartment',
    unitCode: null,
    floor: null,
    building: null,
    bedrooms: 3,
    minArea: 150,
    maxArea: 150,
    minPrice: 950_000_000,
    maxPrice: 950_000_000,
    priceCurrency: 'EGP',
    ...overrides,
  };
};

const verdict = (a: Partial<SweepUnit>, b: Partial<SweepUnit>) =>
  compareUnits(unit(a), unit(b))?.verdict ?? null;

describe('compareUnits: sure duplicates', () => {
  it('is sure when everything agrees', () => {
    const found = compareUnits(unit(), unit());
    expect(found?.verdict).toBe('sure');
    expect(found?.reason).toBe('Same project and type; size and price match');
  });

  it('is sure within the normal tolerances (5% size, 10% price)', () => {
    expect(
      verdict({}, { minArea: 155, maxArea: 155, minPrice: 1_000_000_000, maxPrice: null }),
    ).toBe('sure');
  });

  it('is sure with the same unit code, and says so', () => {
    const found = compareUnits(unit({ unitCode: 'V-12' }), unit({ unitCode: 'v-12' }));
    expect(found?.verdict).toBe('sure');
    expect(found?.reason).toContain('same code V-12');
  });

  it('allows unknown developer, bedrooms, floor or building on one side', () => {
    expect(verdict({ developerId: null, bedrooms: null }, { floor: '3', building: 'B' })).toBe(
      'sure',
    );
  });

  it('accepts overlapping floors and loosely written buildings', () => {
    expect(verdict({ floor: '5-7', building: 'V-02' }, { floor: '6', building: 'v 02' })).toBe(
      'sure',
    );
  });

  it('treats the argument order the same', () => {
    const a = unit({ minArea: 150, maxArea: 150 });
    const b = unit({ minArea: 153, maxArea: 153, minPrice: 980_000_000, maxPrice: null });
    expect(compareUnits(a, b)).toEqual(compareUnits(b, a));
  });
});

describe('compareUnits: only possible', () => {
  it.each<[string, Partial<SweepUnit>]>([
    ['the other has no size', { minArea: null, maxArea: null }],
    ['the other has no price', { minPrice: null, maxPrice: null }],
    ['the size is only close (8%)', { minArea: 162, maxArea: 162 }],
    ['the price is only close (15%)', { minPrice: 1_100_000_000, maxPrice: 1_100_000_000 }],
    ['only one names a unit code', { unitCode: 'A-101' }],
  ])('when %s', (_label, other) => {
    expect(verdict({}, other)).toBe('possible');
  });

  it('explains why it is not sure', () => {
    expect(compareUnits(unit(), unit({ minPrice: null, maxPrice: null }))?.reason).toBe(
      'Same project and type; size matches, one has no price',
    );
    expect(compareUnits(unit(), unit({ minArea: 162, maxArea: 162 }))?.reason).toBe(
      'Same project and type; size is close, price matches',
    );
  });

  it('is possible when only the price is close and sizes are far apart', () => {
    expect(compareUnits(unit(), unit({ minArea: 200, maxArea: 200 }))?.reason).toBe(
      'Same project and type; price matches, sizes differ',
    );
  });

  it('is possible for the same long unit code in different projects', () => {
    const found = compareUnits(
      unit({ unitCode: 'TH-204', projectId: 7 }),
      unit({ unitCode: 'th 204', projectId: null, minArea: 300, maxArea: 300 }),
    );
    expect(found).toEqual({
      verdict: 'possible',
      reason: 'Same unit code TH-204 in different projects',
    });
  });

  it('does not pair a short code across projects, or different developers or types', () => {
    expect(verdict({ unitCode: 'A1', projectId: 7 }, { unitCode: 'A1', projectId: 8 })).toBeNull();
    expect(
      verdict(
        { unitCode: 'TH-204', projectId: 7 },
        { unitCode: 'TH-204', projectId: 8, developerId: 9 },
      ),
    ).toBeNull();
    expect(
      verdict(
        { unitCode: 'TH-204', projectId: 7 },
        { unitCode: 'TH-204', projectId: 8, unitType: 'Villa' },
      ),
    ).toBeNull();
  });

  it('uses tolerances twice as wide as matching', () => {
    expect(looseTolerances(DEFAULT_TOLERANCES)).toEqual({
      areaFraction: 0.1,
      areaMinimumM2: 6,
      priceFraction: 0.2,
    });
  });
});

describe('compareUnits: not duplicates', () => {
  it.each<[string, Partial<SweepUnit>, Partial<SweepUnit>]>([
    ['no project', { projectId: null }, { projectId: null }],
    ['different projects', {}, { projectId: 8 }],
    ['different unit types', {}, { unitType: 'Duplex' }],
    ['different developers', {}, { developerId: 3 }],
    ['different unit codes', { unitCode: 'A-1' }, { unitCode: 'A-2' }],
    ['different bedrooms', {}, { bedrooms: 2 }],
    ['different buildings', { building: 'V-02' }, { building: 'V-03' }],
    ['floors that share none', { floor: '3' }, { floor: '5' }],
    [
      'size and price both far apart',
      {},
      { minArea: 200, maxArea: 200, minPrice: 2_000_000_000, maxPrice: null },
    ],
    ['a sold unit', {}, { status: 'sold' }],
    ['a withdrawn unit', { status: 'withdrawn' }, {}],
    ['an already merged unit', {}, { status: 'merged' }],
    [
      'different price currencies and no size',
      { minArea: null, maxArea: null },
      { minArea: null, maxArea: null, priceCurrency: 'USD' },
    ],
  ])('%s', (_label, a, b) => {
    expect(verdict(a, b)).toBeNull();
  });

  it('never pairs two units from the same message (siblings of a price list)', () => {
    expect(verdict({ messageIds: [5] }, { messageIds: [5, 6] })).toBeNull();
  });

  it('does pair units from the same message when they name the same code', () => {
    expect(verdict({ messageIds: [5], unitCode: 'B-7' }, { messageIds: [5], unitCode: 'b7' })).toBe(
      'sure',
    );
  });

  it('never pairs a unit with itself', () => {
    const a = unit();
    expect(compareUnits(a, a)).toBeNull();
  });
});

describe('chooseKept', () => {
  const at = (iso: string) => new Date(iso);
  it('keeps the approved one', () => {
    const a = unit({ id: 1, firstSeenAt: at('2026-01-01') });
    const b = unit({ id: 2, approved: true, firstSeenAt: at('2026-02-01') });
    expect(chooseKept(a, b).keep.id).toBe(2);
    expect(chooseKept(b, a).keep.id).toBe(2);
  });
  it('else the older one', () => {
    const a = unit({ id: 1, firstSeenAt: at('2026-03-01') });
    const b = unit({ id: 2, firstSeenAt: at('2026-02-01') });
    expect(chooseKept(a, b)).toEqual({ keep: b, drop: a });
  });
  it('else the lower id', () => {
    const a = unit({ id: 4 });
    const b = unit({ id: 3 });
    expect(chooseKept(a, b).keep.id).toBe(3);
  });
});

describe('findDuplicates', () => {
  it('finds each pair once, with the default kept unit first', () => {
    const a = unit({ id: 10, firstSeenAt: new Date('2026-11-05') });
    const b = unit({ id: 11, firstSeenAt: new Date('2026-11-02') });
    const c = unit({ id: 12, minPrice: null, maxPrice: null, firstSeenAt: new Date('2026-11-08') });
    const other = unit({ id: 13, projectId: 99 });
    const pairs = findDuplicates([a, b, c, other]);
    expect(pairs.map((p) => [p.keepId, p.dropId, p.verdict])).toEqual([
      [10, 12, 'possible'],
      [11, 10, 'sure'],
      [11, 12, 'possible'],
    ]);
  });

  it('lists a same-code pair across projects once even when it also shares a bucket', () => {
    const a = unit({ id: 20, unitCode: 'TH-204' });
    const b = unit({ id: 21, unitCode: 'TH-204' });
    expect(findDuplicates([a, b])).toHaveLength(1);
  });

  it('skips sold and withdrawn units', () => {
    expect(findDuplicates([unit({ status: 'sold' }), unit()])).toEqual([]);
  });

  it('uses the given tolerances', () => {
    const a = unit();
    const b = unit({ minArea: 162, maxArea: 162 });
    expect(findDuplicates([a, b])[0]?.verdict).toBe('possible');
    const wide = { ...DEFAULT_TOLERANCES, areaFraction: 0.1 };
    expect(findDuplicates([a, b], wide)[0]?.verdict).toBe('sure');
  });
});

describe('planMerges', () => {
  const plan = (units: SweepUnit[], dismissed: string[] = []) =>
    planMerges(units, findDuplicates(units), { dismissed: new Set(dismissed) }).map((m) => [
      m.keepId,
      m.dropId,
    ]);

  it('never merges a pair Hassan dismissed, even when it is sure now', () => {
    const a = unit({ id: 70 });
    const b = unit({ id: 71 });
    expect(plan([a, b], [pairKey(70, 71)])).toEqual([]);
    expect(pairKey(71, 70)).toBe(pairKey(70, 71));
  });

  it('a dismissed pair keeps a chain apart (A = C, C = B, A / B dismissed)', () => {
    const a = unit({ id: 72 });
    const b = unit({ id: 73 });
    const c = unit({ id: 74 });
    expect(plan([a, b, c], [pairKey(72, 73)])).toEqual([[72, 74]]);
  });

  it('forms a group only when every pair inside it is sure', () => {
    // A = B and B = C are sure, but A and C are only close: C stays out.
    const a = unit({
      id: 75,
      minArea: 100,
      maxArea: 100,
      minPrice: 500_000_000,
      maxPrice: 500_000_000,
    });
    const b = unit({
      id: 76,
      minArea: 104,
      maxArea: 104,
      minPrice: 540_000_000,
      maxPrice: 540_000_000,
    });
    const c = unit({
      id: 77,
      minArea: 108,
      maxArea: 108,
      minPrice: 590_000_000,
      maxPrice: 590_000_000,
    });
    expect(compareUnits(a, b)?.verdict).toBe('sure');
    expect(compareUnits(b, c)?.verdict).toBe('sure');
    expect(compareUnits(a, c)?.verdict).toBe('possible');
    expect(plan([a, b, c])).toEqual([[75, 76]]);
  });

  it('merges a chain into one kept unit', () => {
    const a = unit({ id: 30, approved: true, firstSeenAt: new Date('2026-11-09') });
    const b = unit({ id: 31, firstSeenAt: new Date('2026-11-01') });
    const c = unit({ id: 32, firstSeenAt: new Date('2026-11-02') });
    const units = [a, b, c];
    const merges = planMerges(units, findDuplicates(units));
    expect(merges.map((m) => [m.keepId, m.dropId])).toEqual([
      [30, 31],
      [30, 32],
    ]);
    expect(merges[0]?.reason).toBe('Same project and type; size and price match');
  });

  it('ignores possible pairs', () => {
    const units = [unit({ id: 40 }), unit({ id: 41, minPrice: null, maxPrice: null })];
    expect(planMerges(units, findDuplicates(units))).toEqual([]);
  });

  it('never folds two siblings together through a chain', () => {
    // 51 and 52 are siblings (one price list); 50 matches both.
    const a = unit({ id: 50, messageIds: [1] });
    const b = unit({ id: 51, messageIds: [2] });
    const c = unit({ id: 52, messageIds: [2] });
    const units = [a, b, c];
    const merges = planMerges(units, findDuplicates(units));
    expect(merges.map((m) => [m.keepId, m.dropId])).toEqual([[50, 51]]);
  });

  it('never folds two different floors together through a unit with no floor', () => {
    const a = unit({ id: 55, floor: '3' });
    const b = unit({ id: 56, floor: null });
    const c = unit({ id: 57, floor: '5' });
    const units = [a, b, c];
    expect(planMerges(units, findDuplicates(units)).map((m) => [m.keepId, m.dropId])).toEqual([
      [55, 56],
    ]);
  });

  it('keeps separate groups apart', () => {
    const units = [
      unit({ id: 60 }),
      unit({ id: 61 }),
      unit({ id: 62, projectId: 8 }),
      unit({ id: 63, projectId: 8 }),
    ];
    expect(planMerges(units, findDuplicates(units)).map((m) => [m.keepId, m.dropId])).toEqual([
      [60, 61],
      [62, 63],
    ]);
  });
});
