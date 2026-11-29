import type { DuplicateSide } from '../api.ts';

/**
 * Text for the Possible duplicates page, kept apart from the page so it can
 * be tested. Prices arrive in minor units (piastres / cents).
 */

const number = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

/** "150 m²", "120–180 m²", or a dash when unknown. */
export function sizeText(side: Pick<DuplicateSide, 'minArea' | 'maxArea'>): string {
  const { minArea: low, maxArea: high } = side;
  if (low === null && high === null) return '—';
  if (low === null || high === null || low === high) return `${number(low ?? high ?? 0)} m²`;
  return `${number(low)}–${number(high)} m²`;
}

/** "EGP 9,500,000", "from EGP 7,000,000", "EGP 7,000,000–9,000,000", or a dash. */
export function priceText(
  side: Pick<DuplicateSide, 'minPrice' | 'maxPrice' | 'priceCurrency'>,
): string {
  const { minPrice: low, maxPrice: high, priceCurrency: currency } = side;
  const money = (minor: number) => number(minor / 100);
  if (low === null && high === null) return '—';
  if (high === null && low !== null) return `from ${currency} ${money(low)}`;
  if (low === null && high !== null) return `up to ${currency} ${money(high)}`;
  if (low === high || low === null || high === null) return `${currency} ${money(low ?? 0)}`;
  return `${currency} ${money(low)}–${money(high)}`;
}

/** "Floor 3, building B", "Floor 3", "Building B" or a dash. */
export function placeText(side: Pick<DuplicateSide, 'floor' | 'building'>): string {
  const parts = [
    side.floor ? `Floor ${side.floor}` : null,
    side.building ? `building ${side.building}` : null,
  ].filter((p) => p !== null);
  if (parts.length === 0) return '—';
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The label of the button that merges the pair keeping `keep`. */
export const mergeLabel = (keep: number, drop: number) => `Merge: keep ${keep}, fold in ${drop}`;

/** One line of "Merged automatically in the last 7 days". */
export const recentLine = (merge: { keepId: number; dropId: number; reason: string }) =>
  `Unit ${merge.keepId} ← unit ${merge.dropId}${merge.reason ? `: ${merge.reason}` : ''}`;
