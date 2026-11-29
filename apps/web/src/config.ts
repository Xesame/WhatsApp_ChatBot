import { useQuery } from '@tanstack/react-query';
import { api } from './api.ts';

/**
 * Site settings the page needs before it can show anything. The API owns the
 * FIRM_DASHBOARD setting; the page asks for it once (GET /api/config) instead
 * of baking it in at build time, so flipping it needs only an API restart.
 */
export function useConfig() {
  return useQuery({
    queryKey: ['config'],
    queryFn: () => api<{ firmDashboard: boolean }>('/api/config'),
    staleTime: Infinity,
  });
}
