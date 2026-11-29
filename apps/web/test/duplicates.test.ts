import { describe, expect, it } from 'vitest';
import { mergeLabel, placeText, priceText, recentLine, sizeText } from '../src/pages/duplicates.ts';

describe('Possible duplicates page text', () => {
  it('shows sizes', () => {
    expect(sizeText({ minArea: 150, maxArea: 150 })).toBe('150 m²');
    expect(sizeText({ minArea: 120, maxArea: 180 })).toBe('120–180 m²');
    expect(sizeText({ minArea: null, maxArea: 90 })).toBe('90 m²');
    expect(sizeText({ minArea: null, maxArea: null })).toBe('—');
  });

  it('shows prices from minor units', () => {
    const egp = { priceCurrency: 'EGP' };
    expect(priceText({ ...egp, minPrice: 950_000_000, maxPrice: 950_000_000 })).toBe(
      'EGP 9,500,000',
    );
    expect(priceText({ ...egp, minPrice: 700_000_000, maxPrice: null })).toBe('from EGP 7,000,000');
    expect(priceText({ ...egp, minPrice: 700_000_000, maxPrice: 900_000_000 })).toBe(
      'EGP 7,000,000–9,000,000',
    );
    expect(priceText({ ...egp, minPrice: null, maxPrice: null })).toBe('—');
  });

  it('shows floor and building', () => {
    expect(placeText({ floor: '3', building: 'B' })).toBe('Floor 3, building B');
    expect(placeText({ floor: null, building: 'V-02' })).toBe('Building V-02');
    expect(placeText({ floor: null, building: null })).toBe('—');
  });

  it('says which unit a merge keeps', () => {
    expect(mergeLabel(4, 9)).toBe('Merge: keep 4, fold in 9');
    expect(recentLine({ keepId: 4, dropId: 9, reason: 'Same project and type' })).toBe(
      'Unit 4 ← unit 9: Same project and type',
    );
  });
});
