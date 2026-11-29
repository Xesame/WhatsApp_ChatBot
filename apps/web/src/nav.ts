/** The admin console's sidebar. Pure data so a test can check what the firm switch hides. */
export interface NavItem {
  to: string;
  label: string;
  count: 'none' | 'review' | 'jobs' | 'duplicates';
}

const NAV: NavItem[] = [
  { to: '/', label: 'Overview', count: 'none' },
  { to: '/review', label: 'Review', count: 'review' },
  { to: '/duplicates', label: 'Possible duplicates', count: 'duplicates' },
  { to: '/names', label: 'Places & names', count: 'none' },
  { to: '/groups', label: 'Groups', count: 'none' },
  { to: '/whatsapp', label: 'WhatsApp', count: 'none' },
  { to: '/firms', label: 'Firms', count: 'none' },
  { to: '/app', label: 'Listings', count: 'none' },
  { to: '/jobs', label: 'Failed jobs', count: 'jobs' },
  { to: '/test-message', label: 'Test a message', count: 'none' },
  { to: '/settings', label: 'Settings', count: 'none' },
];

/** Pages that belong to the firm side: only the Firms page. Listings stays (the owner's browser). */
const FIRM_ONLY = new Set(['/firms']);

/** With FIRM_DASHBOARD off, the Firms page is not in the menu. */
export function consoleNav(firmDashboard: boolean): NavItem[] {
  return firmDashboard ? NAV : NAV.filter((item) => !FIRM_ONLY.has(item.to));
}
