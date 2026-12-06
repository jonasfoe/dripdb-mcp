import type { DripDbConnectionSummary } from "./types";

export function buildServerLabel(conn: DripDbConnectionSummary): string {
  const dialectTag = conn.format === "postgres" ? "PostgreSQL" : "MySQL";
  return `DripDB: ${conn.name} (${dialectTag})`;
}

/**
 * Warn if `HTTP_PROXY` / `ALL_PROXY` is set without exempting loopback
 * (`127.0.0.1` / `localhost` / `*`), which can interfere with local HTTP MCP calls.
 */
export function detectLoopbackProxyHazard(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const proxyVar =
    env.HTTP_PROXY?.trim() ||
    env.http_proxy?.trim() ||
    env.ALL_PROXY?.trim() ||
    env.all_proxy?.trim();
  if (!proxyVar) {
    return null;
  }

  const noProxyRaw = env.NO_PROXY ?? env.no_proxy ?? "";
  const entries = noProxyRaw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  const hasLoopbackBypass = entries.some(
    (entry) =>
      entry === "*" ||
      entry === "127.0.0.1" ||
      entry === "localhost" ||
      entry === "127.0.0.0/8" ||
      entry.endsWith(".localhost")
  );
  if (hasLoopbackBypass) {
    return null;
  }

  return (
    "Detected HTTP_PROXY/ALL_PROXY without loopback excluded in NO_PROXY. " +
    'Local Extension-Host HTTP MCP requests to 127.0.0.1 may fail unless NO_PROXY includes "127.0.0.1,localhost".'
  );
}
