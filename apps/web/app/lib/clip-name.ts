/** Hard-clip a customer/user name for table cells. Full name goes in a `title` attr. */
export function clipName(name: string | null | undefined, max = 20): string {
  if (!name) return '—';
  return name.length > max ? name.slice(0, max) + '…' : name;
}

/** First word of a name (e.g. "Ridwan Kofoworade Keji" → "Ridwan"). Full name goes in a `title` attr. */
export function firstName(name: string | null | undefined): string {
  const first = name?.trim().split(/\s+/)[0];
  return first || '—';
}
