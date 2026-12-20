// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

/**
 * A sudo cookie outlives the session that made it. The case that matters:
 * an admin of one workspace unlocks member management and signs out, and
 * the next person to sign in at that browser, from another workspace, must
 * not be handed the first one's platform token.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/platform", () => ({ getPlatform: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: { user: { findUnique: vi.fn() }, tenant: { findUnique: vi.fn() } },
}));

import { getPlatform } from "@/lib/platform";
import { prisma } from "@/lib/prisma";
import { MEMBER_SUDO_COOKIE, PASSKEY_SUDO_COOKIE, SUDO_COOKIES, sudoTokenFor } from "./sudo";

const session = { userId: "local-user", tenantId: "local-tenant" };
const verifyToken = vi.fn();

function req(cookies: Record<string, string>): NextRequest {
  return {
    cookies: { get: (name: string) => (name in cookies ? { value: cookies[name] } : undefined) },
  } as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getPlatform).mockReturnValue({ verifyToken } as never);
  verifyToken.mockResolvedValue({ sub: "plat-user", tenant_id: "plat-tenant" });
  vi.mocked(prisma.user.findUnique).mockResolvedValue({ platformUserId: "plat-user" } as never);
  vi.mocked(prisma.tenant.findUnique).mockResolvedValue({ platformTenantId: "plat-tenant" } as never);
});

describe("sudoTokenFor", () => {
  it("hands back a token minted for the session's own member and workspace", async () => {
    expect(await sudoTokenFor(req({ [MEMBER_SUDO_COOKIE]: "tok" }), MEMBER_SUDO_COOKIE, session)).toBe("tok");
    expect(verifyToken).toHaveBeenCalledWith("tok");
    expect(prisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "local-user" } }),
    );
    expect(prisma.tenant.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "local-tenant" } }),
    );
  });

  it("is null without the cookie, and reads only the cookie it was asked for", async () => {
    expect(await sudoTokenFor(req({}), MEMBER_SUDO_COOKIE, session)).toBeNull();
    expect(await sudoTokenFor(req({ [PASSKEY_SUDO_COOKIE]: "tok" }), MEMBER_SUDO_COOKIE, session)).toBeNull();
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it("is null for a token that does not verify, without touching the database", async () => {
    verifyToken.mockRejectedValue(new Error("jwt expired"));
    expect(await sudoTokenFor(req({ [MEMBER_SUDO_COOKIE]: "old" }), MEMBER_SUDO_COOKIE, session)).toBeNull();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it("is null for the previous person's token: another workspace's admin", async () => {
    verifyToken.mockResolvedValue({ sub: "other-user", tenant_id: "other-tenant" });
    expect(await sudoTokenFor(req({ [MEMBER_SUDO_COOKIE]: "theirs" }), MEMBER_SUDO_COOKIE, session)).toBeNull();
  });

  it("is null when only the workspace differs: one person, two workspaces", async () => {
    verifyToken.mockResolvedValue({ sub: "plat-user", tenant_id: "other-tenant" });
    expect(await sudoTokenFor(req({ [MEMBER_SUDO_COOKIE]: "t" }), MEMBER_SUDO_COOKIE, session)).toBeNull();
  });

  it("is null when only the member differs: two people, one workspace", async () => {
    verifyToken.mockResolvedValue({ sub: "other-user", tenant_id: "plat-tenant" });
    expect(await sudoTokenFor(req({ [MEMBER_SUDO_COOKIE]: "t" }), MEMBER_SUDO_COOKIE, session)).toBeNull();
  });

  it.each([
    ["a token with no workspace", { sub: "plat-user", tenant_id: null }, {}],
    ["a token with no subject", { tenant_id: "plat-tenant" }, {}],
    ["a local user with no platform id", undefined, { user: { platformUserId: null } }],
    ["a local workspace with no platform id", undefined, { tenant: { platformTenantId: null } }],
    ["local rows that are gone", undefined, { user: null, tenant: null }],
  ])("is null for %s", async (_what, claims, rows) => {
    if (claims) verifyToken.mockResolvedValue(claims);
    const r = rows as { user?: unknown; tenant?: unknown };
    if ("user" in r) vi.mocked(prisma.user.findUnique).mockResolvedValue(r.user as never);
    if ("tenant" in r) vi.mocked(prisma.tenant.findUnique).mockResolvedValue(r.tenant as never);
    expect(await sudoTokenFor(req({ [MEMBER_SUDO_COOKIE]: "t" }), MEMBER_SUDO_COOKIE, session)).toBeNull();
  });
});

describe("SUDO_COOKIES", () => {
  it("names both cookies with the paths the sudo routes set them on", () => {
    expect(SUDO_COOKIES).toEqual([
      { name: "evo_member_sudo", path: "/api/platform/members" },
      { name: "evo_sudo", path: "/api/platform/passkeys" },
    ]);
  });
});
