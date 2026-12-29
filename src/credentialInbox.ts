import { createCredentialInbox } from "./credentialInboxCore";
import type { DbConnectionParams } from "./types";

const inbox = createCredentialInbox<DbConnectionParams>();

/**
 * Create a single-use, short-lived credential handoff request ID so DripDB
 * can push credentials directly to DripDB MCP without exposing passwords on a
 * public pull API.
 */
export function createCredentialRequest(timeoutMs = 5000): {
  requestId: string;
  promise: Promise<DbConnectionParams | null>;
  cancel: () => void;
} {
  return inbox.createCredentialRequest(timeoutMs);
}

/**
 * Receive credentials pushed by DripDB for an active single-use `requestId`.
 * Returns `false` (and discards `params`) for unknown or expired request IDs.
 */
export function receiveConnectionParams(
  requestId: string,
  params: DbConnectionParams
): boolean {
  return inbox.receiveConnectionParams(requestId, params);
}
