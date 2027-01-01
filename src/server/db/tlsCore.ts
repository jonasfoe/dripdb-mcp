import * as crypto from "crypto";
import * as net from "net";
import { Duplex } from "stream";
import * as tls from "tls";
import * as mysqlCore from "mysql2";
import type * as mysql from "mysql2/promise";

export type TlsSslMode = "require" | "pin-cert" | "disable" | "skip-verify";

const PINNED_MYSQL_SSL_CONFIGS = new WeakMap<object, string>();
const MYSQL_START_TLS_PATCHED = Symbol.for("dripgrep.pinnedStartTlsPatched");

export const PG_SSL_REQUEST_PACKET = Buffer.from([
  0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f,
]);

export function normalizeCertFingerprint256(raw?: string): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  let cleaned = raw.trim();
  if (/^sha256:/i.test(cleaned)) {
    cleaned = cleaned.slice("sha256:".length).trim();
  }
  const hex = cleaned.replace(/[:\s-]/g, "").toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(hex)) {
    return undefined;
  }
  const pairs: string[] = [];
  for (let i = 0; i < hex.length; i += 2) {
    pairs.push(hex.slice(i, i + 2));
  }
  return pairs.join(":");
}

export function computeCertFingerprint256(rawDer: Buffer): string {
  const hex = crypto.createHash("sha256").update(rawDer).digest("hex").toUpperCase();
  const pairs: string[] = [];
  for (let i = 0; i < hex.length; i += 2) {
    pairs.push(hex.slice(i, i + 2));
  }
  return pairs.join(":");
}

export function verifyPeerCertificatePin(
  socket: tls.TLSSocket,
  expectedFingerprint256: string,
  host: string,
  port: number
): Error | null {
  const normalizedExpected = normalizeCertFingerprint256(expectedFingerprint256);
  if (!normalizedExpected) {
    return new Error(
      `Invalid pinned TLS certificate SHA-256 fingerprint configured for ${host}:${port}.`
    );
  }
  const peer = socket.getPeerCertificate(false);
  if (!peer || !Buffer.isBuffer(peer.raw) || peer.raw.length === 0) {
    return new Error(
      `TLS handshake with ${host}:${port} did not present a peer certificate to verify against pinned SHA-256 ${normalizedExpected}.`
    );
  }
  const actual = computeCertFingerprint256(peer.raw);
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(normalizedExpected, "utf8");
  if (
    actualBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(actualBuf, expectedBuf)
  ) {
    return new Error(
      `TLS certificate pin mismatch for ${host}:${port}. Expected SHA-256 ${normalizedExpected}, got ${actual}.`
    );
  }
  return null;
}

export function resolveServerName(host: string): string | undefined {
  const trimmed = host.trim();
  if (!trimmed) {
    return undefined;
  }
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  const zoneIdx = unwrapped.indexOf("%");
  const ipCandidate = zoneIdx >= 0 ? unwrapped.slice(0, zoneIdx) : unwrapped;
  if (!unwrapped || net.isIP(ipCandidate) !== 0) {
    return undefined;
  }
  const sniHost = unwrapped.replace(/\.+$/, "");
  return sniHost || undefined;
}

interface MysqlBaseConnectionInternal {
  config: {
    host: string;
    port: number;
    ssl?: object | false;
  };
  stream: Duplex & {
    removeAllListeners(event?: string | symbol): unknown;
  };
  packetParser: {
    execute(data: Buffer): void;
  };
  _handleNetworkError(err: Error): void;
  startTLS(onSecure: (err?: Error) => void): void;
}

/**
 * Install an idempotent wrapper on `mysql2`'s `Connection.prototype.startTLS`
 * (inherited by `PoolConnection` as well) so `pin-cert` connections verify the
 * leaf certificate's SHA-256 fingerprint before any MySQL credentials are sent,
 * and never use TLS session resumption (which omits `peer.raw` in TLS 1.3).
 */
export function installMysqlPinningStartTls(): void {
  const connCtor = (
    mysqlCore as unknown as {
      Connection?: { prototype?: MysqlBaseConnectionInternal & Record<symbol, unknown> };
    }
  ).Connection;
  const proto = connCtor?.prototype;
  if (!proto || typeof proto.startTLS !== "function") {
    throw new Error("mysql2 Connection.prototype.startTLS is unavailable for TLS pinning.");
  }
  if (proto[MYSQL_START_TLS_PATCHED]) {
    return;
  }

  const origStartTLS = proto.startTLS;
  proto.startTLS = function patchedStartTLS(
    this: MysqlBaseConnectionInternal,
    onSecure: (err?: Error) => void
  ): void {
    const sslObj = this.config?.ssl;
    const pinnedFp =
      sslObj && typeof sslObj === "object"
        ? PINNED_MYSQL_SSL_CONFIGS.get(sslObj)
        : undefined;
    if (!pinnedFp) {
      origStartTLS.call(this, onSecure);
      return;
    }

    let secureEstablished = false;
    this.stream.removeAllListeners("data");
    const secureSocket = tls.connect(
      {
        rejectUnauthorized: false,
        requestCert: false,
        checkServerIdentity: () => undefined,
        secureContext: tls.createSecureContext({ minVersion: "TLSv1.2" }),
        socket: this.stream,
        servername: resolveServerName(this.config.host),
      },
      () => {
        secureEstablished = true;
        const pinErr = verifyPeerCertificatePin(
          secureSocket,
          pinnedFp,
          this.config.host,
          this.config.port
        );
        if (pinErr) {
          secureSocket.destroy();
          onSecure(pinErr);
          return;
        }
        onSecure();
      }
    );

    secureSocket.on("error", (err) => {
      if (secureEstablished) {
        this._handleNetworkError(err);
      } else {
        onSecure(err);
      }
    });
    secureSocket.on("data", (data) => {
      this.packetParser.execute(data);
    });
    this.stream = secureSocket;
  };

  proto[MYSQL_START_TLS_PATCHED] = true;
}

export function buildMysqlTlsOptions(
  ssl: TlsSslMode,
  sslCertFingerprint256?: string | null
): mysql.SslOptions | undefined {
  if (ssl === "disable") return undefined;
  if (ssl === "require") {
    return {
      rejectUnauthorized: true,
      verifyIdentity: true,
      minVersion: "TLSv1.2",
    } as mysql.SslOptions;
  }
  if (ssl === "pin-cert") {
    const normalized = normalizeCertFingerprint256(
      sslCertFingerprint256 ?? undefined
    );
    if (!normalized) {
      throw new Error(
        'TLS mode "pin-cert" requires a valid pinned SHA-256 certificate fingerprint.'
      );
    }
    installMysqlPinningStartTls();
    const pinnedOptions: mysql.SslOptions = {
      rejectUnauthorized: false,
      minVersion: "TLSv1.2",
    };
    PINNED_MYSQL_SSL_CONFIGS.set(pinnedOptions, normalized);
    return pinnedOptions;
  }
  if (ssl === "skip-verify") {
    return {
      rejectUnauthorized: false,
      minVersion: "TLSv1.2",
    };
  }
  throw new Error(`Unsupported TLS mode: ${String(ssl)}`);
}

/**
 * Duplex stream wrapper for `pg` (`Client` and `Pool`) that performs PostgreSQL
 * `SSLRequest` -> `'S'` negotiation, upgrades to TLS >= 1.2, and verifies the
 * pinned leaf X.509 SHA-256 fingerprint before signaling `connect` (so `pg`
 * never transmits `StartupMessage` or credentials on a mismatched certificate).
 */
export class PinnedPostgresTlsStream extends Duplex {
  private readonly expectedFingerprint256: string;
  private tcpSocket: net.Socket | null = null;
  private pendingTlsSocket: tls.TLSSocket | null = null;
  private tlsSocket: tls.TLSSocket | null = null;
  private aborted = false;
  private noDelay = false;
  private keepAlive = false;
  private keepAliveDelay = 0;

  constructor(expectedFingerprint256: string) {
    super();
    const normalized = normalizeCertFingerprint256(expectedFingerprint256);
    if (!normalized) {
      throw new Error(
        'TLS mode "pin-cert" requires a valid pinned SHA-256 certificate fingerprint.'
      );
    }
    this.expectedFingerprint256 = normalized;
  }

  public connect(portOrPath: number | string, host?: string): this {
    if (typeof portOrPath === "string") {
      queueMicrotask(() => {
        this.destroy(
          new Error("Pinned TLS certificate verification requires TCP host/port connections.")
        );
      });
      return this;
    }

    if (this.destroyed || this.aborted) {
      return this;
    }

    const targetHost = (host || "127.0.0.1").trim();
    const tcpSocket = net.connect(portOrPath, targetHost);
    this.tcpSocket = tcpSocket;
    if (this.noDelay) {
      tcpSocket.setNoDelay(true);
    }
    if (this.keepAlive) {
      tcpSocket.setKeepAlive(true, this.keepAliveDelay);
    }

    let settledPreTls = false;
    let awaitingSslReply = false;

    const failPreTls = (err: Error) => {
      if (settledPreTls) return;
      settledPreTls = true;
      tcpSocket.removeAllListeners();
      tcpSocket.destroy();
      this.destroy(err);
    };

    tcpSocket.on("error", (err) => {
      failPreTls(err);
    });

    tcpSocket.once("close", () => {
      if (!settledPreTls && !this.tlsSocket) {
        failPreTls(new Error("Connection closed before TLS handshake completed."));
      }
    });

    tcpSocket.once("connect", () => {
      awaitingSslReply = true;
      tcpSocket.write(PG_SSL_REQUEST_PACKET);
    });

    tcpSocket.on("data", (chunk: Buffer) => {
      if (!awaitingSslReply || settledPreTls || this.destroyed || this.aborted) return;
      if (chunk.length === 0) return;

      awaitingSslReply = false;
      tcpSocket.removeAllListeners("data");
      tcpSocket.removeAllListeners("error");
      tcpSocket.removeAllListeners("close");

      const code = chunk.toString("utf8", 0, 1);
      if (code === "N") {
        failPreTls(new Error("The server does not support SSL connections"));
        return;
      }
      if (code !== "S") {
        failPreTls(new Error("There was an error establishing an SSL connection"));
        return;
      }

      const tlsSocket = tls.connect(
        {
          socket: tcpSocket,
          rejectUnauthorized: false,
          checkServerIdentity: () => undefined,
          minVersion: "TLSv1.2",
          servername: resolveServerName(targetHost),
        },
        () => {
          if (settledPreTls || this.destroyed || this.aborted) {
            settledPreTls = true;
            this.pendingTlsSocket = null;
            tlsSocket.removeAllListeners();
            tlsSocket.destroy();
            return;
          }
          const pinErr = verifyPeerCertificatePin(
            tlsSocket,
            this.expectedFingerprint256,
            targetHost,
            portOrPath
          );
          if (pinErr) {
            settledPreTls = true;
            this.pendingTlsSocket = null;
            tlsSocket.removeAllListeners();
            tlsSocket.destroy();
            this.destroy(pinErr);
            return;
          }

          settledPreTls = true;
          this.pendingTlsSocket = null;
          this.tlsSocket = tlsSocket;
          if (this.noDelay) {
            tlsSocket.setNoDelay(true);
          }
          if (this.keepAlive) {
            tlsSocket.setKeepAlive(true, this.keepAliveDelay);
          }

          tlsSocket.on("data", (data) => {
            if (!this.push(data)) {
              tlsSocket.pause();
            }
          });
          tlsSocket.once("end", () => {
            this.push(null);
          });
          tlsSocket.once("close", () => {
            if (!this.destroyed) {
              this.destroy();
            }
          });
          tlsSocket.on("error", (err) => {
            this.destroy(err);
          });

          // If PostgreSQL sent anything immediately post-handshake, push any trailing
          // bytes from the pre-TLS chunk isn't applicable here because SSLRequest
          // only ever replies with 1 byte ('S' / 'N').
          this.emit("connect");
        }
      );

      this.pendingTlsSocket = tlsSocket;

      tlsSocket.once("error", (err) => {
        if (!settledPreTls) {
          settledPreTls = true;
          this.pendingTlsSocket = null;
          tlsSocket.removeAllListeners();
          tlsSocket.destroy();
          this.destroy(err);
        }
      });

      tlsSocket.once("close", () => {
        if (!settledPreTls) {
          settledPreTls = true;
          this.pendingTlsSocket = null;
          tlsSocket.removeAllListeners();
          tlsSocket.destroy();
          this.destroy(new Error("TLS connection closed before handshake completed."));
        }
      });
    });

    return this;
  }

  public getPeerCertificate(
    detailed?: boolean
  ): tls.PeerCertificate | tls.DetailedPeerCertificate | Record<string, never> {
    if (!this.tlsSocket) {
      return {};
    }
    return detailed
      ? this.tlsSocket.getPeerCertificate(true)
      : this.tlsSocket.getPeerCertificate(false);
  }

  public setNoDelay(noDelay = true): this {
    this.noDelay = noDelay;
    this.tlsSocket?.setNoDelay(noDelay);
    this.tcpSocket?.setNoDelay(noDelay);
    return this;
  }

  public setKeepAlive(enable = false, initialDelay = 0): this {
    this.keepAlive = enable;
    this.keepAliveDelay = initialDelay;
    this.tlsSocket?.setKeepAlive(enable, initialDelay);
    this.tcpSocket?.setKeepAlive(enable, initialDelay);
    return this;
  }

  public override cork(): void {
    super.cork();
    this.tlsSocket?.cork();
  }

  public override uncork(): void {
    super.uncork();
    this.tlsSocket?.uncork();
  }

  public ref(): this {
    this.tlsSocket?.ref();
    this.tcpSocket?.ref();
    return this;
  }

  public unref(): this {
    this.tlsSocket?.unref();
    this.tcpSocket?.unref();
    return this;
  }

  public override _read(_size: number): void {
    this.tlsSocket?.resume();
  }

  public override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    const target = this.tlsSocket;
    if (!target || target.destroyed) {
      callback(new Error("TLS connection is not open."));
      return;
    }
    if (typeof chunk === "string") {
      target.write(chunk, encoding, callback);
    } else {
      target.write(chunk, callback);
    }
  }

  public override _final(callback: (error?: Error | null) => void): void {
    if (this.tlsSocket && !this.tlsSocket.destroyed) {
      this.tlsSocket.end(() => callback());
      return;
    }
    callback();
  }

  public override _destroy(
    err: Error | null,
    callback: (error?: Error | null) => void
  ): void {
    this.aborted = true;
    if (this.pendingTlsSocket && !this.pendingTlsSocket.destroyed) {
      this.pendingTlsSocket.destroy();
    }
    this.pendingTlsSocket = null;
    if (this.tlsSocket && !this.tlsSocket.destroyed) {
      this.tlsSocket.destroy();
    }
    if (this.tcpSocket && !this.tcpSocket.destroyed) {
      this.tcpSocket.destroy();
    }
    callback(err);
  }
}

export interface PostgresTlsConfig {
  ssl: boolean | { rejectUnauthorized: boolean; minVersion?: tls.SecureVersion } | undefined;
  stream?: () => PinnedPostgresTlsStream;
}

export function buildPostgresTlsConfig(
  ssl: TlsSslMode,
  sslCertFingerprint256?: string | null
): PostgresTlsConfig {
  if (ssl === "disable") return { ssl: undefined };
  if (ssl === "require") {
    return {
      ssl: {
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
      },
    };
  }
  if (ssl === "pin-cert") {
    const normalized = normalizeCertFingerprint256(
      sslCertFingerprint256 ?? undefined
    );
    if (!normalized) {
      throw new Error(
        'TLS mode "pin-cert" requires a valid pinned SHA-256 certificate fingerprint.'
      );
    }
    return {
      ssl: false,
      stream: () => new PinnedPostgresTlsStream(normalized),
    };
  }
  if (ssl === "skip-verify") {
    return {
      ssl: {
        rejectUnauthorized: false,
        minVersion: "TLSv1.2",
      },
    };
  }
  throw new Error(`Unsupported TLS mode: ${String(ssl)}`);
}
