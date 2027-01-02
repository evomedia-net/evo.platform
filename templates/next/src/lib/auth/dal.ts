// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

/**
 * Data Access Layer for auth enforcement. The proxy only does optimistic
 * cookie-presence redirects — every server component and route handler that
 * touches data goes through here.
 */
import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { auth } from "@/auth";

export interface SessionContext {
  userId: string;
  tenantId: string;
  role: string;
  email: string;
  /** The workspace has lapsed and this admin is here to pay, nothing else. */
  billingOnly: boolean;
}

/** The 403 error a billing-only session gets everywhere but on billing. */
export const BILLING_ONLY = "billing-only";

async function currentSession(): Promise<SessionContext | null> {
  const session = await auth();
  if (!session?.user?.id || !session.user.tenantId) return null;
  return {
    userId: session.user.id,
    tenantId: session.user.tenantId,
    role: session.user.role ?? "MEMBER",
    email: session.user.email ?? "",
    billingOnly: session.user.billingOnly === true,
  };
}

/**
 * For server components/pages: session context or redirect to /login. The
 * app layout shows billing in place of any page while `billingOnly` is set.
 */
export const verifySession = cache(async (): Promise<SessionContext> => {
  const session = await currentSession();
  if (!session) redirect("/login");
  return session;
});

const refusal = (error: string, status: number) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * For route handlers: session context or a throwable 401/403 Response. A
 * billing-only session is refused unless the route says it is part of paying,
 * so a new route is closed to it by default.
 */
export async function requireApiSession(
  opts: { allowBillingOnly?: boolean } = {},
): Promise<SessionContext> {
  const session = await currentSession();
  if (!session) throw refusal("Unauthorized", 401);
  if (session.billingOnly && !opts.allowBillingOnly) throw refusal(BILLING_ONLY, 403);
  return session;
}
