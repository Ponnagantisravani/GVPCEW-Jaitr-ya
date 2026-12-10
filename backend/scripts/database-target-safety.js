const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function assertSafeDatabaseTarget(databaseUrl) {
  if (!databaseUrl) throw new Error('DATABASE_URL is required.');

  let host;
  try {
    host = new URL(databaseUrl).hostname.toLowerCase();
  } catch {
    throw new Error('DATABASE_URL is not a valid database URL.');
  }

  // Deliberately log only the hostname. Never print the connection string.
  console.log(`Database target host: ${host}`);
  if (!LOCAL_HOSTS.has(host) && process.env.CONFIRM_PROD !== 'yes') {
    throw new Error('Refusing to modify a remote database. Set CONFIRM_PROD=yes for this command to continue.');
  }
  return host;
}
