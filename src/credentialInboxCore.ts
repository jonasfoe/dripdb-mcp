import * as crypto from "crypto";

export interface CredentialRequest<T> {
  requestId: string;
  promise: Promise<T | null>;
  cancel: () => void;
}

export interface CredentialInbox<T> {
  createCredentialRequest: (timeoutMs?: number) => CredentialRequest<T>;
  receiveConnectionParams: (requestId: string, params: T) => boolean;
}

export function createCredentialInbox<T>(): CredentialInbox<T> {
  interface PendingEntry {
    resolve: (params: T | null) => void;
    timer: ReturnType<typeof setTimeout>;
  }

  const pendingRequests = new Map<string, PendingEntry>();

  function createCredentialRequest(timeoutMs = 5000): CredentialRequest<T> {
    const requestId = crypto.randomBytes(16).toString("hex");
    let settled = false;

    let resolveOuter!: (params: T | null) => void;
    const promise = new Promise<T | null>((resolve) => {
      resolveOuter = resolve;
    });

    const finish = (params: T | null) => {
      if (settled) return;
      settled = true;
      const entry = pendingRequests.get(requestId);
      if (entry) {
        clearTimeout(entry.timer);
        pendingRequests.delete(requestId);
      }
      resolveOuter(params);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    pendingRequests.set(requestId, {
      resolve: finish,
      timer,
    });

    return {
      requestId,
      promise,
      cancel: () => finish(null),
    };
  }

  function receiveConnectionParams(requestId: string, params: T): boolean {
    if (typeof requestId !== "string" || !requestId || !params) {
      return false;
    }
    const entry = pendingRequests.get(requestId);
    if (!entry) {
      return false;
    }
    entry.resolve(params);
    return true;
  }

  return {
    createCredentialRequest,
    receiveConnectionParams,
  };
}
