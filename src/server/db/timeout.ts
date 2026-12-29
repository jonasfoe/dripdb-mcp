export type TimeoutDialect = "mysql" | "postgres";

export function formatQueryTimeoutError(
  timeoutMs: number,
  dialect: TimeoutDialect,
  detail?: string,
  settingName = "dripdbMcp.queryTimeoutMs"
): Error {
  const engineLabel = dialect === "postgres" ? "PostgreSQL" : "MySQL/MariaDB";
  const suffix = detail?.trim() ? ` (${detail.trim()})` : "";
  return new Error(
    `Query timed out after ${timeoutMs} ms (${engineLabel})${suffix}. ` +
      `The database query was cancelled. Narrow the query with selective WHERE filters, indexed columns, or a smaller LIMIT, inspect the plan with explain_query, or ask the user to raise ${settingName} (or the connection's timeout limit) if a longer run is genuinely needed.`
  );
}

export function isServerQueryTimeoutError(
  err: unknown,
  dialect: TimeoutDialect
): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const obj = err as { code?: unknown; errno?: unknown; message?: unknown };
  const code = typeof obj.code === "string" ? obj.code : "";
  const errno = typeof obj.errno === "number" ? obj.errno : undefined;
  const msg = typeof obj.message === "string" ? obj.message : "";

  if (dialect === "mysql") {
    return (
      errno === 3024 ||
      errno === 1969 ||
      code === "ER_QUERY_TIMEOUT" ||
      /maximum statement execution time exceeded|max_statement_time exceeded/i.test(
        msg
      )
    );
  }

  return (
    code === "57014" &&
    /statement timeout/i.test(msg)
  );
}

export function formatTransientDbError(
  err: unknown,
  dialect: TimeoutDialect
): Error | null {
  if (!err || typeof err !== "object") {
    return null;
  }
  const obj = err as { code?: unknown; message?: unknown };
  const code = typeof obj.code === "string" ? obj.code : "";
  const msg =
    err instanceof Error
      ? err.message
      : typeof obj.message === "string"
        ? obj.message
        : String(err);

  const transientCode =
    code === "PROTOCOL_CONNECTION_LOST" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EPIPE" ||
    code === "ECONNREFUSED";
  const transientMsg =
    /connection terminated unexpectedly|packets out of order|lost connection to mysql server|server has gone away/i.test(
      msg
    );

  if (!transientCode && !transientMsg) {
    return null;
  }

  const engineLabel = dialect === "postgres" ? "PostgreSQL" : "MySQL/MariaDB";
  const detail = code ? `${code}: ${msg}` : msg;
  return new Error(
    `${engineLabel} connection was interrupted (${detail}). Retry the query, or simplify/narrow it if the database server closed a long-running connection.`
  );
}

export async function runWithBoundedRollback(
  rollbackFn: () => Promise<unknown>,
  destroyFn: () => void,
  releaseFn: () => void,
  tainted: boolean,
  timeoutMs = 2000
): Promise<void> {
  if (tainted) {
    try {
      destroyFn();
    } catch {
      // ignore destroy errors
    }
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      rollbackFn(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("ROLLBACK timed out"));
        }, Math.max(50, timeoutMs));
      }),
    ]);
    releaseFn();
  } catch {
    try {
      destroyFn();
    } catch {
      // ignore destroy errors
    }
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function raceWithCancelGrace<T>(opts: {
  fn: () => Promise<T>;
  timeoutMs: number;
  cancelGraceMs: number;
  dialect: TimeoutDialect;
  signal?: AbortSignal;
  settingName?: string;
  requestCancel: () => Promise<boolean>;
  forceDestroy: () => void;
}): Promise<T> {
  const {
    fn,
    timeoutMs,
    cancelGraceMs,
    dialect,
    signal,
    settingName,
    requestCancel,
    forceDestroy,
  } = opts;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let mainTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (mainTimer) {
        clearTimeout(mainTimer);
        mainTimer = undefined;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const forceFail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        forceDestroy();
      } catch {
        // ignore destroy failures
      }
      reject(err);
    };

    const beginCancel = (reasonErr: Error) => {
      if (settled) return;
      if (graceTimer) return;
      graceTimer = setTimeout(() => {
        forceFail(reasonErr);
      }, Math.max(10, cancelGraceMs));

      void requestCancel()
        .then((sent) => {
          if (!sent && !settled) {
            forceFail(reasonErr);
          }
        })
        .catch(() => {
          if (!settled) {
            forceFail(reasonErr);
          }
        });
    };

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      beginCancel(new Error("Query cancelled by client."));
    };

    if (signal?.aborted) {
      settled = true;
      reject(new Error("Query cancelled by client."));
      return;
    }

    signal?.addEventListener("abort", onAbort, { once: true });

    mainTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      beginCancel(formatQueryTimeoutError(timeoutMs, dialect, undefined, settingName));
    }, Math.max(1, timeoutMs));

    let fnPromise: Promise<T>;
    try {
      fnPromise = fn();
    } catch (syncErr) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(syncErr);
      return;
    }

    // Suppress late rejections when forceFail has already settled the race.
    fnPromise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (timedOut) {
          reject(formatQueryTimeoutError(timeoutMs, dialect, undefined, settingName));
          return;
        }
        if (aborted) {
          reject(new Error("Query cancelled by client."));
          return;
        }
        if (isServerQueryTimeoutError(err, dialect)) {
          const detail = err instanceof Error ? err.message : String(err);
          reject(formatQueryTimeoutError(timeoutMs, dialect, detail, settingName));
          return;
        }
        reject(formatTransientDbError(err, dialect) ?? err);
      }
    );
  });
}
