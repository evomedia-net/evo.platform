// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

/**
 * Sync v2 endpoint. See src/lib/sync/protocol.ts for the wire format and
 * src/lib/sync/server.ts for semantics (advisory lock, arrival-order LWW,
 * tombstones, cursor pagination).
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireApiSession } from "@/lib/auth/dal";
import { applyMutations, pullChanges } from "@/lib/sync/server";
import {
  DEFAULT_PULL_LIMIT,
  MAX_PULL_LIMIT,
  WORKSPACE_MISMATCH,
  type SyncMutation,
} from "@/lib/sync/protocol";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const mutationSchema = z.object({
  seq: z.number().int(),
  table: z.enum(["project", "task"]),
  op: z.enum(["upsert", "delete"]),
  id: z.string().min(1).max(500),
  data: z.record(z.string(), z.unknown()).optional(),
});

const requestSchema = z.object({
  v: z.literal(2),
  tenantId: z.string().min(1).max(100),
  clientId: z.string().max(100),
  cursor: z.string().regex(/^\d+$/),
  horizon: z.string().regex(/^\d+$/).optional(),
  pullLimit: z.number().int().optional(),
  mutations: z.array(mutationSchema).max(5000),
});

export async function POST(req: Request) {
  let tenantId: string;
  try {
    ({ tenantId } = await requireApiSession());
  } catch (res) {
    if (res instanceof Response) return res;
    throw res;
  }

  let parsed;
  try {
    parsed = requestSchema.safeParse(await req.json());
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid sync request", detail: parsed.error.issues },
      { status: 400 },
    );
  }

  // The browser database these mutations and this cursor came from must be
  // the session's own workspace. A page left open on another workspace sends
  // that workspace's queue under this session's cookie; applying it would
  // write one workspace's rows into the other and answer with rows the page
  // should never see. Refused before anything is read or written.
  if (parsed.data.tenantId !== tenantId) {
    return NextResponse.json({ error: WORKSPACE_MISMATCH }, { status: 409 });
  }

  const { cursor, horizon: startedAt, pullLimit, mutations } = parsed.data;
  const limit = Math.max(1, Math.min(pullLimit ?? DEFAULT_PULL_LIMIT, MAX_PULL_LIMIT));

  try {
    const result = await prisma.$transaction(
      async (tx) => {
        // Serializes all sync writes for this tenant; makes the shared
        // sequence cursor gap-safe. See invariant note in sync/server.ts.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}))`;
        const apply = await applyMutations(tx, tenantId, mutations as SyncMutation[]);

        // A cursor older than the GC horizon may have missed hard-deleted
        // tombstones — mutations still applied above (no data loss), but the
        // client must wipe its replica and re-pull from scratch. Unless it
        // started from scratch under this same horizon: then nothing has been
        // purged since, and sending it back would never let it finish.
        const gc = await tx.syncGcHorizon.findUnique({ where: { id: 1 } });
        const clientCursor = BigInt(cursor);
        const horizon = gc?.horizon ?? BigInt(0);
        if (
          clientCursor > BigInt(0) &&
          clientCursor < horizon &&
          startedAt !== horizon.toString()
        ) {
          return { apply, pull: null, horizon };
        }

        const pull = await pullChanges(tx, tenantId, clientCursor, limit);
        return { apply, pull, horizon };
      },
      { timeout: 30_000 },
    );

    if (!result.pull) {
      return NextResponse.json({
        applied: result.apply.applied,
        rejected: result.apply.rejected,
        changes: { projects: [], tasks: [] },
        cursor,
        horizon: result.horizon.toString(),
        hasMore: false,
        resyncRequired: true,
      });
    }

    return NextResponse.json({
      applied: result.apply.applied,
      rejected: result.apply.rejected,
      changes: {
        projects: result.pull.projects,
        tasks: result.pull.tasks,
      },
      cursor: result.pull.cursor.toString(),
      horizon: result.horizon.toString(),
      hasMore: result.pull.hasMore,
      resyncRequired: false,
    });
  } catch (err) {
    console.error("[/api/sync] failed", err);
    const msg = err instanceof Error ? err.message : "Sync failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

/** Health check — requires a session so it can't be used to probe the DB. */
export async function GET() {
  try {
    await requireApiSession();
  } catch (res) {
    if (res instanceof Response) return res;
    throw res;
  }
  try {
    await prisma.$queryRaw`SELECT 1`;
    return NextResponse.json({ status: "ok" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "DB unreachable";
    return NextResponse.json({ status: "error", error: msg }, { status: 503 });
  }
}
