/** The admin console's sidebar. Pure data so a test can check what the firm switch hides. */
export interface NavItem {
  to: string;
  label: string;
  count: 'none' | 'review' | 'jobs';
}

const NAV: NavItem[] = [
  { to: '/', label: 'Overview', count: 'none' },
  { to: '/review', label: 'Review', count: 'review' },
  { to: '/names', label: 'Places & names', count: 'none' },
  { to: '/groups', label: 'Groups', count: 'none' },
  { to: '/whatsapp', label: 'WhatsApp', count: 'none' },
  { to: '/firms', label: 'Firms', count: 'none' },
  { to: '/app', label: 'Listings', count: 'none' },
  { to: '/jobs', label: 'Failed jobs', count: 'jobs' },
  { to: '/test-message', label: 'Test a message', count: 'none' },
  { to: '/settings', label: 'Settings', count: 'none' },
];

/** Pages that belong to the firm side: the Firms page and the dashboard's listing search. */
const FIRM_ONLY = new Set(['/firms', '/app']);

/** With FIRM_DASHBOARD off, the firm pages are not in the menu. */
export function consoleNav(firmDashboard: boolean): NavItem[] {
  return firmDashboard ? NAV : NAV.filter((item) => !FIRM_ONLY.has(item.to));
}
