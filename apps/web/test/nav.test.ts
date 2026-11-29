import { describe, expect, it } from 'vitest';
import { consoleNav } from '../src/nav.ts';

describe('console menu and the firm switch', () => {
  it('shows Firms only while the firm dashboard is on; Listings always stays', () => {
    const on = consoleNav(true).map((i) => i.to);
    const off = consoleNav(false).map((i) => i.to);
    expect(on).toContain('/firms');
    expect(on).toContain('/app');
    expect(off).not.toContain('/firms');
    expect(off).toContain('/app');
  });

  it('keeps every other page when off', () => {
    expect(consoleNav(false).map((i) => i.to)).toEqual([
      '/',
      '/review',
      '/duplicates',
      '/names',
      '/groups',
      '/whatsapp',
      '/app',
      '/jobs',
      '/test-message',
      '/settings',
    ]);
  });
});
