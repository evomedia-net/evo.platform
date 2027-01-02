// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

/**
 * Sync v2 wire protocol — shared between the client (src/lib/sync/client.ts)
 * and the server (src/lib/sync/server.ts, /api/sync).
 *
 * Design invariants:
 *  - Cursor is a single BigInt (string-encoded on the wire) over one global
 *    Postgres sequence shared by both synced tables. One timeline means a
 *    project row and its tasks are totally ordered against each other.
 *  - Conflict resolution is server-receive-order LWW: mutations apply
 *    unconditionally in arrival order. No client clocks anywhere.
 *  - Deletes are tombstones (deletedAt) and sync like updates.
 */

export type SyncTable = "project" | "task";
export type SyncOp = "upsert" | "delete";

export interface ProjectData {
  name: string;
  description?: string | null;
  status: string;
}

export interface TaskData {
  projectId: string;
  title: string;
  done: boolean;
}

export interface SyncMutation {
  /** Client-local outbox sequence; echoed back in applied/rejected. */
  seq: number;
  table: SyncTable;
  op: SyncOp;
  id: string;
  data?: ProjectData | TaskData;
}

export interface SyncRequestV2 {
  v: 2;
  /**
   * The workspace whose browser database this request was built from. The
   * server refuses the request (409, WORKSPACE_MISMATCH) unless it is the
   * signed-in session's workspace.
   *
   * The session cookie is shared by every tab; the database is not. A page
   * left open on workspace A keeps syncing after the browser signs in to
   * workspace B, and without this its queued writes were applied to B and
   * B's rows were pulled into the page still showing A.
   */
  tenantId: string;
  /** Stable per-browser UUID, for diagnostics only. */
  clientId: string;
  /** String-encoded BigInt; "0" for a first sync. */
  cursor: string;
  /**
   * The `horizon` the server answered with when this replica was started from
   * "0". While it is still the server's horizon, nothing has been purged that
   * this replica could have missed, however low its cursor is. Without it a
   * first sync of more than one page was sent back to the start every time
   * its cursor was below the horizon.
   */
  horizon?: string;
  pullLimit?: number;
  mutations: SyncMutation[];
}

export type RejectReason = "id-conflict" | "invalid";

export interface ServerProject {
  id: string;
  name: string;
  description: string | null;
  status: string;
  deletedAt: string | null;
  rowVersion: string; // BigInt as string
  updatedAt: string;
}

export interface ServerTask {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
  deletedAt: string | null;
  rowVersion: string;
  updatedAt: string;
}

export interface SyncResponseV2 {
  applied: number[];
  rejected: Array<{ seq: number; reason: RejectReason }>;
  changes: {
    projects: ServerProject[];
    tasks: ServerTask[];
  };
  /** New client cursor (string BigInt). */
  cursor: string;
  /** True when a pull page was truncated — client should loop immediately. */
  hasMore: boolean;
  /** The server's GC horizon (string BigInt); see SyncRequestV2.horizon. */
  horizon: string;
  /** True when the client cursor predates the tombstone GC horizon —
   *  client must wipe its tenant DB and re-pull from "0". */
  resyncRequired: boolean;
}

/** The 409 error a request for another workspace's database is refused with. */
export const WORKSPACE_MISMATCH = "workspace-mismatch";

/** The 403 error while the workspace has lapsed; same value as in auth/dal. */
export const BILLING_ONLY_ERROR = "billing-only";

export const DEFAULT_PULL_LIMIT = 1000;
export const MAX_PULL_LIMIT = 2000;
