/** The entry's number as staff see it, e.g. ACC-JV-2026-001. */
export function journalReference(entry: { referenceNumber?: string | null; entryNumber: number }): string {
  return entry.referenceNumber ?? `#${entry.entryNumber}`;
}
