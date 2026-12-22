import { useEffect } from 'react';

/**
 * Shown on every page of the staging copy, so nobody mistakes test listings
 * for the real ones (or deletes real ones thinking they are test ones). Clicks
 * pass through it, so it never blocks a button underneath.
 */
export function StagingLabel() {
  useEffect(() => {
    const title = document.title;
    document.title = `TEST - ${title}`;
    return () => {
      document.title = title;
    };
  }, []);
  return (
    <p
      dir="ltr"
      className="pointer-events-none fixed right-3 bottom-3 z-50 rounded-control bg-lime px-3 py-1 text-xs font-extrabold text-ink"
    >
      Test copy, not the real listings
    </p>
  );
}
