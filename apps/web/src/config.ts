import { useQuery } from '@tanstack/react-query';
import { api } from './api.ts';

/**
 * Site settings the page needs before it can show anything. The API owns the
 * FIRM_DASHBOARD setting; the page asks for it once (GET /api/config) instead
 * of baking it in at build time, so flipping it needs only an API restart.
 */
export interface SiteConfig {
  firmDashboard: boolean;
  /** This is the test copy, not the real system. */
  staging: boolean;
  /** The running version (short commit id); null when not started by the updater. */
  version: string | null;
}

export function useConfig() {
  return useQuery({
    queryKey: ['config'],
    queryFn: () => api<SiteConfig>('/api/config'),
    staleTime: Infinity,
  });
}
