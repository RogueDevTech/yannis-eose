/**
 * DATABASE_URL with Aiven UI params (statusColor, tLSMode, etc.) stripped:
 * Postgres rejects them. Shared by the main pool and the job-lock connection.
 */
export function resolveDatabaseUrl(): string {
  let connectionString = process.env['DATABASE_URL'];
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is required');
  }
  const aivenParams = [
    'statusColor',
    'env',
    'name',
    'tLSMode',
    'usePrivateKey',
    'safeModeLevel',
    'advancedSafeModeLevel',
    'driverVersion',
    'lazyload',
  ];
  try {
    const url = new URL(connectionString.replace(/^postgresql:/, 'https:'));
    aivenParams.forEach((p) => url.searchParams.delete(p));
    connectionString = url.toString().replace(/^https:/, 'postgresql:');
  } catch {
    // If URL parse fails, use as-is
  }
  return connectionString;
}
