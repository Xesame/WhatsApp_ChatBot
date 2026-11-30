import { describe, expect, it } from 'vitest';
import { fileLabel } from '../src/pages/TestMessage.tsx';

describe('Test a message: file labels', () => {
  it('names the file kind from its extension', () => {
    expect(fileLabel('Prices.XLSX')).toBe('Excel sheet');
    expect(fileLabel('brochure.pdf')).toBe('PDF');
    expect(fileLabel('flyer.jpg')).toBe('Picture');
    expect(fileLabel(null)).toBe('Picture');
  });
});
