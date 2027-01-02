import * as crypto from "crypto";
import * as http from "http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServerConfig } from "../types";
import type { DbAdapter } from "./db/adapter";
import { MysqlAdapter } from "./db/mysqlAdapter";
import { PostgresAdapter } from "./db/postgresAdapter";
import { loadDbSkillFromAdapter } from "./dbSkill";
import { ConcurrencyLimiter, TokenBucketRateLimiter } from "./guardrails";
import { createDripDbMcpServer } from "./server";

export type HttpRouteLoader = () => Promise<McpServerConfig>;
export type AdapterFactory = (config: McpServerConfig) => DbAdapter;
export type HttpHostLogger = (
  level: "info" | "warn" | "error",
  message: string
) => void;

export interface RegisteredHttpRoute {
  url: string;
  token: string;
  headers: Record<string, string>;
}

export interface DripDbMcpHttpHostOptions {
  createAdapter?: AdapterFactory;
  log?: HttpHostLogger;
  idleSessionTtlMs?: number;
  maxRequestBodyBytes?: number;
  keepAliveMs?: number;
  maxSessionsPerRoute?: number;
}

interface HttpSessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  adapter: DbAdapter;
  lastActivityAt: number;
  activeRequests: number;
  closed: boolean;
}

interface HttpRouteEntry {
  connectionId: string;
  token: string;
  loader: HttpRouteLoader;
  sessions: Map<string, HttpSessionEntry>;
  pendingInitializations: number;
  rateLimiter: TokenBucketRateLimiter | null;
  concurrency: ConcurrencyLimiter | null;
  rateLimitPerMinute: number | null;
  maxConcurrentQueries: number | null;
  generation: number;
  closed: boolean;
}

function defaultAdapterFactory(config: McpServerConfig): DbAdapter {
  return config.dialect === "postgres"
    ? new PostgresAdapter(config)
    : new MysqlAdapter(config);
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function constantTimeTokenEquals(a: string, b: string): boolean {
  return crypto.timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

function writeJsonRpcError(
  res: http.ServerResponse,
  statusCode: number,
  code: number,
  message: string,
  extraHeaders?: Record<string, string>
): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(extraHeaders ?? {}),
  });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    })
  );
}

export interface HttpHostStartResult {
  host: "127.0.0.1";
  port: number;
  fallbackReason?: "EADDRINUSE" | "EACCES";
}

function tryListen(srv: http.Server, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: Error) => {
      srv.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      srv.removeListener("error", onError);
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind Extension-Host HTTP MCP port."));
        return;
      }
      resolve(addr.port);
    };
    srv.once("error", onError);
    srv.once("listening", onListening);
    srv.listen(port, "127.0.0.1");
  });
}

/**
 * Loopback-only (`127.0.0.1`) Streamable HTTP MCP server host running inside
 * the VS Code Extension Host so database credentials remain strictly in
 * Extension Host memory without ever entering child process environments.
 */
export class DripDbMcpHttpHost {
  private readonly createAdapter: AdapterFactory;
  private readonly log: HttpHostLogger;
  private readonly idleSessionTtlMs: number;
  private readonly maxRequestBodyBytes: number;
  private readonly keepAliveMs: number;
  private readonly maxSessionsPerRoute: number;

  private readonly routes = new Map<string, HttpRouteEntry>();
  private server: http.Server | null = null;
  private boundPort: number | null = null;
  private startPromise: Promise<HttpHostStartResult> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(options: DripDbMcpHttpHostOptions = {}) {
    this.createAdapter = options.createAdapter ?? defaultAdapterFactory;
    this.log = options.log ?? (() => {});
    this.idleSessionTtlMs = options.idleSessionTtlMs ?? 24 * 60 * 60 * 1000;
    this.maxRequestBodyBytes = options.maxRequestBodyBytes ?? 2 * 1024 * 1024;
    this.keepAliveMs = options.keepAliveMs ?? 15_000;
    this.maxSessionsPerRoute = Math.max(1, options.maxSessionsPerRoute ?? 8);
  }

  public get port(): number | null {
    return this.boundPort;
  }

  public async start(preferredPort?: number): Promise<HttpHostStartResult> {
    if (this.disposed) {
      throw new Error("DripDbMcpHttpHost has been closed.");
    }
    if (this.boundPort !== null) {
      return { host: "127.0.0.1", port: this.boundPort };
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const validPreferred =
      typeof preferredPort === "number" &&
      Number.isInteger(preferredPort) &&
      preferredPort >= 1024 &&
      preferredPort <= 65535
        ? preferredPort
        : undefined;

    this.startPromise = (async (): Promise<HttpHostStartResult> => {
      const srv = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.log("error", `Unhandled HTTP MCP request error: ${msg}`);
          writeJsonRpcError(res, 500, -32603, "Internal MCP server error.");
        });
      });

      // Allow long-open manual review / elicitation SSE streams without hitting
      // Node's 5-minute default requestTimeout.
      srv.requestTimeout = 0;
      srv.headersTimeout = 60_000;
      srv.keepAliveTimeout = 60_000;

      let boundPort: number;
      let fallbackReason: "EADDRINUSE" | "EACCES" | undefined;
      try {
        if (validPreferred !== undefined) {
          try {
            boundPort = await tryListen(srv, validPreferred);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "EADDRINUSE" || code === "EACCES") {
              this.log(
                "warn",
                `Preferred loopback port ${validPreferred} unavailable (${code}); falling back to an ephemeral port.`
              );
              fallbackReason = code;
              boundPort = await tryListen(srv, 0);
            } else {
              throw err;
            }
          }
        } else {
          boundPort = await tryListen(srv, 0);
        }
      } catch (err) {
        this.startPromise = null;
        srv.close();
        throw err;
      }

      if (this.disposed) {
        this.startPromise = null;
        srv.close();
        throw new Error("DripDbMcpHttpHost has been closed.");
      }

      this.server = srv;
      this.boundPort = boundPort;
      this.startIdleSweeper();
      this.log(
        "info",
        `Listening on http://127.0.0.1:${boundPort}/mcp/<connectionId>`
      );
      return {
        host: "127.0.0.1",
        port: boundPort,
        ...(fallbackReason ? { fallbackReason } : {}),
      };
    })();

    return this.startPromise;
  }

  public registerConnection(
    connectionId: string,
    loader: HttpRouteLoader,
    token?: string
  ): RegisteredHttpRoute {
    if (this.boundPort === null) {
      throw new Error(
        "DripDbMcpHttpHost.start() must complete before registering routes."
      );
    }
    const cleanToken =
      typeof token === "string" && token.trim() ? token.trim() : undefined;
    let route = this.routes.get(connectionId);
    if (!route || route.closed) {
      route = {
        connectionId,
        token: cleanToken ?? crypto.randomBytes(32).toString("hex"),
        loader,
        sessions: new Map(),
        pendingInitializations: 0,
        rateLimiter: null,
        concurrency: null,
        rateLimitPerMinute: null,
        maxConcurrentQueries: null,
        generation: 0,
        closed: false,
      };
      this.routes.set(connectionId, route);
    } else {
      route.loader = loader;
      if (cleanToken) {
        route.token = cleanToken;
      }
    }

    const url = `http://127.0.0.1:${this.boundPort}/mcp/${encodeURIComponent(
      connectionId
    )}`;
    return {
      url,
      token: route.token,
      headers: {
        Authorization: `Bearer ${route.token}`,
      },
    };
  }

  public async removeConnection(connectionId: string): Promise<void> {
    const route = this.routes.get(connectionId);
    if (!route) return;
    route.closed = true;
    route.generation += 1;
    this.routes.delete(connectionId);
    const entries = [...route.sessions.entries()];
    await Promise.all(
      entries.map(([sid, session]) => this.closeSession(route, sid, session))
    );
  }

  public async invalidateConnection(connectionId: string): Promise<void> {
    const route = this.routes.get(connectionId);
    if (!route) return;
    route.generation += 1;
    const entries = [...route.sessions.entries()];
    await Promise.all(
      entries.map(([sid, session]) => this.closeSession(route, sid, session))
    );
  }

  public async invalidateAll(): Promise<void> {
    const allRoutes = [...this.routes.values()];
    await Promise.all(
      allRoutes.map(async (route) => {
        route.generation += 1;
        const entries = [...route.sessions.entries()];
        await Promise.all(
          entries.map(([sid, session]) => this.closeSession(route, sid, session))
        );
      })
    );
  }

  public async syncConnections(
    activeIds: ReadonlySet<string>
  ): Promise<void> {
    const staleIds: string[] = [];
    for (const id of this.routes.keys()) {
      if (!activeIds.has(id)) {
        staleIds.push(id);
      }
    }
    await Promise.all(
      staleIds.map(async (id) => {
        const route = this.routes.get(id);
        if (!route) return;
        route.closed = true;
        route.generation += 1;
        this.routes.delete(id);
        const entries = [...route.sessions.entries()];
        await Promise.all(
          entries.map(([sid, session]) =>
            this.closeSession(route, sid, session)
          )
        );
      })
    );
  }

  public async close(): Promise<void> {
    this.disposed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }

    const allRoutes = [...this.routes.values()];
    this.routes.clear();
    await Promise.all(
      allRoutes.map(async (route) => {
        route.closed = true;
        const entries = [...route.sessions.entries()];
        await Promise.all(
          entries.map(([sid, session]) =>
            this.closeSession(route, sid, session)
          )
        );
      })
    );

    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    this.startPromise = null;
    if (srv) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private startIdleSweeper(): void {
    if (this.sweepTimer) return;
    const intervalMs = Math.min(600_000, Math.max(30_000, this.idleSessionTtlMs / 4));
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const route of this.routes.values()) {
        for (const [sid, session] of route.sessions.entries()) {
          if (
            session.activeRequests === 0 &&
            now - session.lastActivityAt > this.idleSessionTtlMs
          ) {
            void this.closeSession(route, sid, session);
          }
        }
      }
    }, intervalMs);
    this.sweepTimer.unref?.();
  }

  private async closeSession(
    route: HttpRouteEntry,
    sessionId: string | undefined,
    session: HttpSessionEntry
  ): Promise<void> {
    if (session.closed) return;
    if (session.activeRequests > 0) {
      this.log(
        "warn",
        `Closing HTTP MCP session "${sessionId ?? "(uninitialized)"}" on "${route.connectionId}" while ${session.activeRequests} request(s) are still active.`
      );
    }
    session.closed = true;
    if (sessionId && route.sessions.get(sessionId) === session) {
      route.sessions.delete(sessionId);
    }
    await Promise.allSettled([
      session.server.close(),
      session.adapter.close(),
    ]);
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    req.setTimeout(0);
    res.setTimeout(0);
    res.socket?.setKeepAlive?.(true, 15_000);

    if (this.disposed || this.boundPort === null) {
      writeJsonRpcError(res, 503, -32000, "MCP host is shutting down.");
      return;
    }

    // 1. Block browser CSRF / DNS rebinding via Origin header
    if (req.headers.origin !== undefined) {
      writeJsonRpcError(
        res,
        403,
        -32000,
        "Origin header is not permitted for local DripDB MCP endpoints."
      );
      return;
    }

    // 2. Enforce strict single loopback Host header matching our bound ephemeral port
    let hostHeaderCount = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i].toLowerCase() === "host") {
        hostHeaderCount += 1;
      }
    }
    if (hostHeaderCount > 1) {
      writeJsonRpcError(res, 400, -32600, "Duplicate Host header.");
      return;
    }
    if (hostHeaderCount !== 1) {
      writeJsonRpcError(res, 403, -32000, "Invalid Host header.");
      return;
    }
    const hostHeader = String(req.headers.host ?? "").trim().toLowerCase();
    if (
      hostHeader !== `127.0.0.1:${this.boundPort}` &&
      hostHeader !== `localhost:${this.boundPort}`
    ) {
      writeJsonRpcError(res, 403, -32000, "Invalid Host header.");
      return;
    }

    // 3. Parse /mcp/<connectionId>
    let connectionId: string;
    try {
      const parsedUrl = new URL(
        req.url ?? "/",
        `http://127.0.0.1:${this.boundPort}`
      );
      const match = /^\/mcp\/([^/]+)$/.exec(parsedUrl.pathname);
      if (!match) {
        writeJsonRpcError(res, 404, -32000, "Unknown MCP endpoint.");
        return;
      }
      connectionId = decodeURIComponent(match[1]);
    } catch {
      writeJsonRpcError(res, 400, -32600, "Malformed request URI.");
      return;
    }

    // 4. Enforce allowed Streamable HTTP methods
    const method = (req.method ?? "").toUpperCase();
    if (method !== "GET" && method !== "POST" && method !== "DELETE") {
      writeJsonRpcError(res, 405, -32000, "Method not allowed.", {
        Allow: "GET, POST, DELETE",
      });
      return;
    }

    // 5. Authenticate per-connection Bearer token using constant-time digest check
    const authHeader =
      typeof req.headers.authorization === "string"
        ? req.headers.authorization.trim()
        : "";
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader);
    const providedToken = bearerMatch ? bearerMatch[1] : "";
    const route = this.routes.get(connectionId);
    const expectedToken =
      route && !route.closed
        ? route.token
        : crypto.randomBytes(32).toString("hex");
    const authorized =
      Boolean(route && !route.closed && providedToken) &&
      constantTimeTokenEquals(providedToken, expectedToken);
    if (!authorized || !route) {
      writeJsonRpcError(res, 401, -32000, "Unauthorized.", {
        "WWW-Authenticate": "Bearer",
      });
      return;
    }

    // 6. Dispatch existing stateful session or initialize a new session
    const rawSessionHeader = req.headers["mcp-session-id"];
    if (Array.isArray(rawSessionHeader)) {
      writeJsonRpcError(
        res,
        400,
        -32600,
        "Duplicate mcp-session-id header."
      );
      return;
    }

    if (typeof rawSessionHeader === "string" && rawSessionHeader.trim()) {
      const sid = rawSessionHeader.trim();
      const session = route.sessions.get(sid);
      if (!session || session.closed) {
        writeJsonRpcError(
          res,
          404,
          -32001,
          "MCP session not found or expired."
        );
        return;
      }
      session.activeRequests += 1;
      session.lastActivityAt = Date.now();
      try {
        await session.transport.handleRequest(req, res);
      } finally {
        session.activeRequests = Math.max(0, session.activeRequests - 1);
        session.lastActivityAt = Date.now();
      }
      return;
    }

    if (method !== "POST") {
      writeJsonRpcError(res, 400, -32600, "Missing mcp-session-id header.");
      return;
    }

    const contentType = (req.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.includes("application/json")) {
      writeJsonRpcError(
        res,
        415,
        -32000,
        "Unsupported Media Type: Content-Type must be application/json."
      );
      return;
    }
    let parsedInitBody: unknown;
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > this.maxRequestBodyBytes) {
          writeJsonRpcError(res, 413, -32000, "Request body exceeds maximum size.");
          return;
        }
        chunks.push(buf);
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      parsedInitBody = JSON.parse(rawBody);
    } catch {
      writeJsonRpcError(res, 400, -32700, "Parse error: invalid JSON body.");
      return;
    }

    if (
      route.sessions.size + route.pendingInitializations >=
      this.maxSessionsPerRoute
    ) {
      let oldestIdle: [string, HttpSessionEntry] | null = null;
      for (const entry of route.sessions.entries()) {
        if (entry[1].activeRequests !== 0 || entry[1].closed) continue;
        if (!oldestIdle || entry[1].lastActivityAt < oldestIdle[1].lastActivityAt) {
          oldestIdle = entry;
        }
      }
      if (oldestIdle) {
        await this.closeSession(route, oldestIdle[0], oldestIdle[1]);
      }
      if (
        route.sessions.size + route.pendingInitializations >=
        this.maxSessionsPerRoute
      ) {
        writeJsonRpcError(
          res,
          429,
          -32000,
          `Too many active MCP sessions for connection "${connectionId}".`
        );
        return;
      }
    }

    route.pendingInitializations += 1;
    const initGeneration = route.generation;
    const isRouteStale = (): boolean =>
      this.disposed ||
      route.closed ||
      route.generation !== initGeneration ||
      this.routes.get(connectionId) !== route;

    let sessionRecord: HttpSessionEntry | null = null;
    try {
      let config: McpServerConfig;
      try {
        config = await route.loader();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log("error", `Failed loading config for "${connectionId}": ${msg}`);
        writeJsonRpcError(res, 500, -32000, msg);
        return;
      }

      if (isRouteStale()) {
        writeJsonRpcError(
          res,
          503,
          -32000,
          "Connection route is no longer active."
        );
        return;
      }

      if (
        !route.rateLimiter ||
        route.rateLimitPerMinute !== config.maxQueriesPerMinute
      ) {
        route.rateLimiter = new TokenBucketRateLimiter(config.maxQueriesPerMinute);
        route.rateLimitPerMinute = config.maxQueriesPerMinute;
      }
      if (
        !route.concurrency ||
        route.maxConcurrentQueries !== config.maxConcurrentQueries
      ) {
        route.concurrency = new ConcurrencyLimiter(config.maxConcurrentQueries);
        route.maxConcurrentQueries = config.maxConcurrentQueries;
      }

      const adapter = this.createAdapter(config);
      try {
        const backendInfo = adapter.getServerInfo
          ? await adapter.getServerInfo(AbortSignal.timeout(1500)).catch(() => null)
          : null;
        const dbSkill = config.dbSkillTable
          ? await loadDbSkillFromAdapter(
              adapter,
              config.dialect,
              config.dbSkillTable,
              2500,
              config.database
            )
          : null;

        if (isRouteStale()) {
          await adapter.close().catch(() => {});
          writeJsonRpcError(
            res,
            503,
            -32000,
            "Connection route is no longer active."
          );
          return;
        }

        const mcpServer = createDripDbMcpServer(
          config,
          adapter,
          dbSkill,
          backendInfo,
          {
            rateLimiter: route.rateLimiter,
            concurrency: route.concurrency,
          }
        );

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          keepAliveMs: this.keepAliveMs,
          maxRequestBodySize: this.maxRequestBodyBytes,
          onsessioninitialized: (sid) => {
            if (!sessionRecord || isRouteStale()) {
              return;
            }
            route.sessions.set(sid, sessionRecord);
          },
          onsessionclosed: (sid) => {
            if (sessionRecord) {
              void this.closeSession(route, sid, sessionRecord);
            }
          },
        });

        sessionRecord = {
          server: mcpServer,
          transport,
          adapter,
          lastActivityAt: Date.now(),
          activeRequests: 1,
          closed: false,
        };

        transport.onerror = (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.log("warn", `HTTP MCP transport error (${connectionId}): ${msg}`);
        };

        transport.onclose = () => {
          if (sessionRecord) {
            void this.closeSession(route, transport.sessionId, sessionRecord);
          }
        };

        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedInitBody);

        if (!transport.sessionId || isRouteStale()) {
          await this.closeSession(route, transport.sessionId, sessionRecord);
        }
      } catch (err) {
        if (sessionRecord) {
          await this.closeSession(
            route,
            sessionRecord.transport.sessionId,
            sessionRecord
          );
        } else {
          await adapter.close().catch(() => {});
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.log(
          "error",
          `Failed initializing HTTP MCP session for "${connectionId}": ${msg}`
        );
        writeJsonRpcError(res, 500, -32603, msg);
      }
    } finally {
      route.pendingInitializations = Math.max(
        0,
        route.pendingInitializations - 1
      );
      if (sessionRecord) {
        sessionRecord.activeRequests = Math.max(
          0,
          sessionRecord.activeRequests - 1
        );
        sessionRecord.lastActivityAt = Date.now();
      }
    }
  }
}
