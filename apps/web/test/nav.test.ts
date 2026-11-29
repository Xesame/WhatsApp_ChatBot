import { describe, expect, it } from 'vitest';
import { consoleNav } from '../src/nav.ts';

describe('console menu and the firm switch', () => {
  it('shows Firms and Listings only while the firm dashboard is on', () => {
    const on = consoleNav(true).map((i) => i.to);
    const off = consoleNav(false).map((i) => i.to);
    expect(on).toContain('/firms');
    expect(on).toContain('/app');
    expect(off).not.toContain('/firms');
    expect(off).not.toContain('/app');
  });

  it('keeps every other page when off', () => {
    expect(consoleNav(false).map((i) => i.to)).toEqual([
      '/',
      '/review',
      '/names',
      '/groups',
      '/whatsapp',
      '/jobs',
      '/test-message',
      '/settings',
    ]);
  });
});
