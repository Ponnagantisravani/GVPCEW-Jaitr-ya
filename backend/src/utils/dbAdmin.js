import pg from "pg";

const { Client } = pg;

export function parseDatabaseUrl(databaseUrl) {
  const url = new URL(databaseUrl);

  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.replace(/^\//, "")
  };
}

export function getSslConfig(
  databaseUrl,
  sslMode = process.env.DATABASE_SSL_MODE || ""
) {
  const normalizedMode = sslMode.trim().toLowerCase();
  const parsedUrl = new URL(databaseUrl);
  const hostname = parsedUrl.hostname.toLowerCase();
  const isLocalhost = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";

  // Local development databases should never be forced to use TLS.
  if (isLocalhost) return false;

  const urlRequiresSsl = parsedUrl.searchParams.get("sslmode")?.toLowerCase() === "require";
  const isRenderDatabase = hostname.endsWith(".render.com");
  if (urlRequiresSsl || isRenderDatabase) return { rejectUnauthorized: false };

  if (
    normalizedMode === "disable" ||
    normalizedMode === "false" ||
    normalizedMode === "off"
  ) {
    return false;
  }

  if (
    normalizedMode === "require" ||
    normalizedMode === "true" ||
    normalizedMode === "on"
  ) {
    return { rejectUnauthorized: false };
  }

  return false;
}

export async function createAdminClient(
  databaseUrl,
  databaseName = "postgres"
) {
  const config = parseDatabaseUrl(databaseUrl);

  return new Client({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: databaseName,
    ssl: getSslConfig(databaseUrl)
  });
}
