import { redirect } from '@remix-run/node';

// New rules are created in the Automations tab dialog (same form as editing).
export function loader() {
  return redirect('/admin/notifications?tab=automations');
}
