// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

/**
 * JIT provisioning must key local users on the PLATFORM's identity, and the
 * session must be bound to the workspace that was actually authenticated
 * against. The local workspace is keyed the same way, on the platform's
 * workspace id: a slug is freed when its workspace is purged and may be
 * chosen again, so a slug match alone says nothing about whose data a row
 * holds (see "workspace matching" below).
 *
 * The first two rules exist because of one bug. The platform scopes accounts per
 * workspace (`@@unique([tenantId, email])`), so one address is a different
 * person — different password — in each workspace. Provisioning upserted the
 * local row on the address alone, merging them; the session then resolved to
 * the user's OLDEST membership rather than the one just proven. A tenant
 * admin of any workspace could create a member carrying a victim's address
 * (the platform marks it verified on the admin's say-so), sign in with it,
 * and receive a session scoped to the victim's workspace.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const verifyToken = vi.fn();
const getMemberStanding = vi.fn();

vi.mock("server-only", () => ({}));
// Mock the SDK, not the module under test: getPlatform() constructs this
// class, so every EvoPlatform instance the real code builds is this stub.
vi.mock("@evoplatform/sdk-node", () => ({
  EvoPlatform: class {
    verifyToken = verifyToken;
    getMemberStanding = getMemberStanding;
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    tenant: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    user: { upsert: vi.fn(), findUnique: vi.fn() },
    membership: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

// isPlatformMode()/getPlatform() read this at call time.
process.env.PLATFORM_URL = "https://platform.test";

import { prisma } from "@/lib/prisma";
import { platformMemberStanding, provisionFromPlatform } from "@/lib/platform";

const loginResult = (email: string, tenantSlug: string) =>
  ({
    accessToken: "token",
    user: { name: "A User", tenant: { name: "Victim Corp" } },
    // The claims are what the platform VERIFIED, which is the whole point:
    // provisioning must read identity from here, never from a form.
    _claims: { sub: "platform-user-1", email, tenant_slug: tenantSlug, roles: [] },
  }) as never;

/** What the local Tenant table holds, by the unique key it is looked up on. */
const tenantRows = (rows: {
  byPlatformId?: Record<string, unknown>;
  bySlug?: Record<string, unknown>;
}) =>
  vi.mocked(prisma.tenant.findUnique).mockImplementation(((args: {
    where: { platformTenantId?: string; slug?: string };
  }) =>
    Promise.resolve(
      (args.where.platformTenantId !== undefined
        ? rows.byPlatformId?.[args.where.platformTenantId]
        : rows.bySlug?.[args.where.slug ?? ""]) ?? null,
    )) as never);

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  // The usual case: this platform workspace has signed in before, so a local
  // row already carries its id.
  tenantRows({ byPlatformId: { "pt-1": { id: "tenant-b", platformTenantId: "pt-1" } } });
  vi.mocked(prisma.tenant.update).mockResolvedValue({ id: "tenant-b" } as never);
  vi.mocked(prisma.tenant.create).mockResolvedValue({ id: "tenant-new" } as never);
  vi.mocked(prisma.user.upsert).mockResolvedValue({ id: "local-1" } as never);
  vi.mocked(prisma.membership.findUnique).mockResolvedValue({ role: "MEMBER" } as never);
});

describe("provisionFromPlatform", () => {
  it("keys the local user on the platform id, never the email address", async () => {
    verifyToken.mockResolvedValue({
      sub: "platform-user-1",
      email: "victim@othercorp.com",
      tenant_id: "pt-1",
      tenant_slug: "attacker-co",
      roles: [],
    });

    await provisionFromPlatform(loginResult("victim@othercorp.com", "attacker-co"));

    const call = vi.mocked(prisma.user.upsert).mock.calls[0]![0];
    // The regression: `where: { email }` matched a DIFFERENT platform user who
    // happened to share the address, handing over their local account.
    expect(call.where).toEqual({ platformUserId: "platform-user-1" });
    expect(call.where).not.toHaveProperty("email");
  });

  it("returns the tenant that was authenticated against, so the session can bind to it", async () => {
    verifyToken.mockResolvedValue({
      sub: "platform-user-1",
      email: "a@b.test",
      tenant_id: "pt-1",
      tenant_slug: "attacker-co",
      roles: [],
    });

    const out = await provisionFromPlatform(loginResult("a@b.test", "attacker-co"));

    // Previously this returned the user alone and the caller resolved a tenant
    // from their memberships — the second half of the takeover.
    expect(out?.tenantId).toBe("tenant-b");
  });

  it("refuses a login carrying no workspace rather than guessing one", async () => {
    verifyToken.mockResolvedValue({
      sub: "platform-user-1",
      email: "admin@platform.test",
      tenant_slug: null,
      roles: [],
    });

    const out = await provisionFromPlatform({
      accessToken: "t",
      user: { name: "Platform Admin", tenant: null },
    } as never);

    expect(out).toBeNull();
    expect(prisma.user.upsert).not.toHaveBeenCalled();
  });

  // The slug is a label; the platform's workspace id is the identity. A slug
  // is freed when its workspace is purged, and a later signup may choose it.
  describe("workspace matching", () => {
    const claims = (tenantId: string | null, slug = "acme") => ({
      sub: "platform-user-1",
      email: "a@b.test",
      tenant_id: tenantId,
      tenant_slug: slug,
      roles: [],
    });
    const login = { accessToken: "t", user: { name: "A", tenant: { name: "Acme" } } } as never;

    it("matches on the platform workspace id, whatever row holds the slug", async () => {
      verifyToken.mockResolvedValue(claims("pt-1"));
      tenantRows({
        byPlatformId: { "pt-1": { id: "tenant-b", platformTenantId: "pt-1" } },
        // Another workspace's row under the same slug must not even be read.
        bySlug: { acme: { id: "tenant-other", platformTenantId: "pt-other" } },
      });

      const out = await provisionFromPlatform(login);

      expect(out?.tenantId).toBe("tenant-b");
      expect(prisma.tenant.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.tenant.findUnique).toHaveBeenCalledWith({
        where: { platformTenantId: "pt-1" },
      });
      expect(prisma.tenant.update).toHaveBeenCalledWith({
        where: { id: "tenant-b" },
        data: { name: "Acme" },
      });
      expect(prisma.tenant.create).not.toHaveBeenCalled();
    });

    it("creates the row with the platform id on a workspace's first sign-in", async () => {
      verifyToken.mockResolvedValue(claims("pt-9"));
      tenantRows({});

      const out = await provisionFromPlatform(login);

      expect(prisma.tenant.create).toHaveBeenCalledWith({
        data: { slug: "acme", name: "Acme", platformTenantId: "pt-9" },
      });
      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect(out?.tenantId).toBe("tenant-new");
    });

    it("stamps the id on a row made before the id was recorded, when the operator lists its slug", async () => {
      vi.stubEnv("PLATFORM_ADOPT_SLUGS", "other, Acme ");
      verifyToken.mockResolvedValue(claims("pt-9"));
      tenantRows({ bySlug: { acme: { id: "tenant-legacy", platformTenantId: null } } });
      vi.mocked(prisma.tenant.update).mockResolvedValue({ id: "tenant-legacy" } as never);

      const out = await provisionFromPlatform(login);

      expect(prisma.tenant.update).toHaveBeenCalledWith({
        where: { id: "tenant-legacy" },
        data: { name: "Acme", platformTenantId: "pt-9" },
      });
      expect(prisma.tenant.create).not.toHaveBeenCalled();
      expect(out?.tenantId).toBe("tenant-legacy");
    });

    // Anyone can pick a slug at platform signup. A row with no platform id
    // is whoever's slug matches first, unless the operator says otherwise.
    it.each([undefined, "", "other,acme-two"])(
      "refuses a row with no platform id whose slug is not listed (%s), and writes nothing",
      async (listed) => {
        if (listed !== undefined) vi.stubEnv("PLATFORM_ADOPT_SLUGS", listed);
        verifyToken.mockResolvedValue(claims("pt-9"));
        tenantRows({ bySlug: { acme: { id: "tenant-legacy", platformTenantId: null } } });
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});

        const out = await provisionFromPlatform(login);

        expect(out).toBeNull();
        expect(prisma.tenant.update).not.toHaveBeenCalled();
        expect(prisma.tenant.create).not.toHaveBeenCalled();
        expect(prisma.user.upsert).not.toHaveBeenCalled();
        expect(logged).toHaveBeenCalledTimes(1);
        expect(logged.mock.calls[0]![0]).toContain('slug "acme"');
        expect(logged.mock.calls[0]![0]).toContain("PLATFORM_ADOPT_SLUGS");
        logged.mockRestore();
      },
    );

    // The regression. The row under this slug belongs to a different platform
    // workspace, one that has since been purged, and its slug chosen again.
    // Upserting on the slug handed that row, and its data, to the newcomer.
    it("refuses a slug bound to a different platform workspace, and writes nothing", async () => {
      verifyToken.mockResolvedValue(claims("pt-new"));
      tenantRows({ bySlug: { acme: { id: "tenant-old", platformTenantId: "pt-old" } } });
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});

      const out = await provisionFromPlatform(login);

      expect(out).toBeNull();
      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect(prisma.tenant.create).not.toHaveBeenCalled();
      expect(prisma.user.upsert).not.toHaveBeenCalled();
      expect(prisma.membership.create).not.toHaveBeenCalled();
      expect(prisma.membership.update).not.toHaveBeenCalled();
      // One line for the operator, naming the slug and the row to look at.
      expect(logged).toHaveBeenCalledTimes(1);
      expect(logged.mock.calls[0]![0]).toContain('slug "acme"');
      expect(logged.mock.calls[0]![0]).toContain("tenant-old");
      logged.mockRestore();
    });

    it("refuses a token that carries a slug but no workspace id", async () => {
      verifyToken.mockResolvedValue(claims(null));

      expect(await provisionFromPlatform(login)).toBeNull();
      expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
      expect(prisma.user.upsert).not.toHaveBeenCalled();
    });
  });

  // The platform owns roles in platform mode, so a demotion there has to reach
  // the app. Only ever RAISING the local role -- which is what "never
  // downgrade an OWNER" amounted to in practice -- meant revoking someone's
  // admin on the platform left them admin here for the life of the row.
  describe("role reconciliation", () => {
    beforeEach(() => {
      verifyToken.mockResolvedValue({
        sub: "platform-user-1",
        email: "a@b.test",
        tenant_id: "pt-1",
        tenant_slug: "acme",
        roles: [],
      });
    });

    it("lowers ADMIN to MEMBER when the platform no longer grants admin", async () => {
      vi.mocked(prisma.membership.findUnique).mockResolvedValue({ role: "ADMIN" } as never);
      await provisionFromPlatform(loginResult("a@b.test", "acme"));
      expect(prisma.membership.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { role: "MEMBER" } }),
      );
    });

    it("raises MEMBER to ADMIN when the platform grants admin", async () => {
      verifyToken.mockResolvedValue({
        sub: "platform-user-1",
        email: "a@b.test",
        tenant_id: "pt-1",
        tenant_slug: "acme",
        roles: ["admin"],
      });
      vi.mocked(prisma.membership.findUnique).mockResolvedValue({ role: "MEMBER" } as never);
      await provisionFromPlatform(loginResult("a@b.test", "acme"));
      expect(prisma.membership.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { role: "ADMIN" } }),
      );
    });

    // Not the old carve-out returning: the platform grants "admin" or nothing
    // and has no OWNER, so reconciling OWNER against these claims would demote
    // every workspace owner on their next login.
    it("leaves OWNER alone, because the platform never issues that role", async () => {
      vi.mocked(prisma.membership.findUnique).mockResolvedValue({ role: "OWNER" } as never);
      await provisionFromPlatform(loginResult("a@b.test", "acme"));
      expect(prisma.membership.update).not.toHaveBeenCalled();
    });

    it("writes nothing when the role already matches", async () => {
      vi.mocked(prisma.membership.findUnique).mockResolvedValue({ role: "MEMBER" } as never);
      await provisionFromPlatform(loginResult("a@b.test", "acme"));
      expect(prisma.membership.update).not.toHaveBeenCalled();
    });
  });

  // The first sign-in from a workspace has no membership row to reconcile;
  // it is created with whatever role the platform's claims grant.
  describe("first sign-in from a workspace", () => {
    beforeEach(() => {
      vi.mocked(prisma.membership.findUnique).mockResolvedValue(null as never);
    });

    it("creates a MEMBER membership when the platform grants no admin", async () => {
      verifyToken.mockResolvedValue({
        sub: "platform-user-1",
        email: "a@b.test",
        tenant_id: "pt-1",
        tenant_slug: "acme",
        roles: [],
      });
      await provisionFromPlatform(loginResult("a@b.test", "acme"));
      expect(prisma.membership.create).toHaveBeenCalledWith({
        data: { userId: "local-1", tenantId: "tenant-b", role: "MEMBER" },
      });
      expect(prisma.membership.update).not.toHaveBeenCalled();
    });

    it("creates an ADMIN membership when the platform grants admin", async () => {
      verifyToken.mockResolvedValue({
        sub: "platform-user-1",
        email: "a@b.test",
        tenant_id: "pt-1",
        tenant_slug: "acme",
        roles: ["admin"],
      });
      await provisionFromPlatform(loginResult("a@b.test", "acme"));
      expect(prisma.membership.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ role: "ADMIN" }) }),
      );
    });

    // A platform account with no display name must not overwrite a local
    // one with null on every sign-in: the update omits the field instead.
    it("leaves an existing local name alone when the platform has none", async () => {
      verifyToken.mockResolvedValue({
        sub: "platform-user-1",
        email: "a@b.test",
        tenant_id: "pt-1",
        tenant_slug: "acme",
        roles: [],
      });
      await provisionFromPlatform({
        accessToken: "t",
        user: { name: null, tenant: { name: "Acme" } },
      } as never);
      const call = vi.mocked(prisma.user.upsert).mock.calls[0]![0];
      expect(call.update).toEqual({ email: "a@b.test", name: undefined });
      expect(call.create).toMatchObject({ name: null });
    });
  });
});

/**
 * An open session is only as current as the last thing the platform said.
 * These pin what is asked, that only an explicit "not active" can end a
 * session, and that the answer is remembered so auth() does not turn into a
 * platform call per request.
 */
describe("platformMemberStanding", () => {
  const FIVE_MINUTES = 5 * 60_000;
  const active = (roles: string[] = []) => ({ active: true, tenantAdmin: false, roles });
  const inactive = { active: false, tenantAdmin: false, roles: [] };

  // Answers are remembered per local (user, workspace) for the life of the
  // module, so every test asks about a pair no other test has touched.
  let n = 0;
  const pair = () => [`standing-user-${++n}`, `standing-tenant-${n}`] as const;

  beforeEach(() => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ platformUserId: "pu-1" } as never);
    vi.mocked(prisma.tenant.findUnique).mockResolvedValue({ platformTenantId: "pt-1" } as never);
    vi.mocked(prisma.membership.updateMany).mockResolvedValue({ count: 0 } as never);
    getMemberStanding.mockResolvedValue(active());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("asks about the platform's ids, which are not the local ones", async () => {
    const [userId, tenantId] = pair();

    expect(await platformMemberStanding(userId, tenantId)).toEqual(active());

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { id: userId },
      select: { platformUserId: true },
    });
    expect(prisma.tenant.findUnique).toHaveBeenCalledWith({
      where: { id: tenantId },
      select: { platformTenantId: true },
    });
    expect(getMemberStanding).toHaveBeenCalledWith({ tenantId: "pt-1", userId: "pu-1" });
  });

  it("passes on a 'not active' answer as it came", async () => {
    getMemberStanding.mockResolvedValue(inactive);
    expect(await platformMemberStanding(...pair())).toEqual(inactive);
  });

  it("has no answer, and asks nothing, when a local row carries no platform id", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({ platformUserId: null } as never);
    expect(await platformMemberStanding(...pair())).toBeNull();

    vi.mocked(prisma.tenant.findUnique).mockResolvedValueOnce({
      platformTenantId: null,
    } as never);
    expect(await platformMemberStanding(...pair())).toBeNull();

    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null as never);
    vi.mocked(prisma.tenant.findUnique).mockResolvedValueOnce(null as never);
    expect(await platformMemberStanding(...pair())).toBeNull();

    expect(getMemberStanding).not.toHaveBeenCalled();
  });

  it("has no answer when the platform errors, such as one too old to have the route", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    getMemberStanding.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));

    expect(await platformMemberStanding(...pair())).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(prisma.membership.updateMany).not.toHaveBeenCalled();
  });

  it("gives up on a platform that does not answer in time", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    getMemberStanding.mockReturnValue(new Promise(() => {}));

    const pending = platformMemberStanding(...pair());
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(await pending).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("leaves no timer behind once the platform has answered", async () => {
    vi.useFakeTimers();
    await platformMemberStanding(...pair());
    expect(vi.getTimerCount()).toBe(0);
  });

  it("remembers an answer for five minutes, then asks again", async () => {
    vi.useFakeTimers();
    const [userId, tenantId] = pair();

    await platformMemberStanding(userId, tenantId);
    vi.advanceTimersByTime(FIVE_MINUTES);
    expect(await platformMemberStanding(userId, tenantId)).toEqual(active());
    expect(getMemberStanding).toHaveBeenCalledTimes(1);
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    getMemberStanding.mockResolvedValue(inactive);
    expect(await platformMemberStanding(userId, tenantId)).toEqual(inactive);
    expect(getMemberStanding).toHaveBeenCalledTimes(2);
  });

  // Otherwise a session the platform has ended could be kept alive by asking
  // again until one request happened to fail.
  it("holds a 'not active' answer through a later outage", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const [userId, tenantId] = pair();
    getMemberStanding.mockResolvedValue(inactive);
    await platformMemberStanding(userId, tenantId);

    getMemberStanding.mockRejectedValue(new Error("down"));
    expect(await platformMemberStanding(userId, tenantId)).toEqual(inactive);
    expect(getMemberStanding).toHaveBeenCalledTimes(1);
  });

  it("remembers 'no answer' too, so an outage is not retried on every request", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const [userId, tenantId] = pair();
    getMemberStanding.mockRejectedValue(new Error("down"));

    expect(await platformMemberStanding(userId, tenantId)).toBeNull();
    expect(await platformMemberStanding(userId, tenantId)).toBeNull();
    expect(getMemberStanding).toHaveBeenCalledTimes(1);
  });

  it("keeps remembered answers apart per user and per workspace", async () => {
    const [userId, tenantId] = pair();
    const [otherUser, otherTenant] = pair();
    getMemberStanding.mockResolvedValueOnce(inactive);
    await platformMemberStanding(userId, tenantId);

    expect(await platformMemberStanding(otherUser, tenantId)).toEqual(active());
    expect(await platformMemberStanding(userId, otherTenant)).toEqual(active());
    expect(await platformMemberStanding(userId, tenantId)).toEqual(inactive);
  });

  it("keeps fresh answers when old ones are swept", async () => {
    vi.useFakeTimers();
    vi.mocked(prisma.user.findUnique).mockResolvedValue(null as never);
    for (let i = 0; i < 5_000; i++) await platformMemberStanding(...pair());
    vi.advanceTimersByTime(FIVE_MINUTES + 1);

    vi.mocked(prisma.user.findUnique).mockResolvedValue({ platformUserId: "pu-1" } as never);
    const [userId, tenantId] = pair();
    await platformMemberStanding(userId, tenantId);
    await platformMemberStanding(...pair());

    expect(await platformMemberStanding(userId, tenantId)).toEqual(active());
    expect(getMemberStanding).toHaveBeenCalledTimes(2);
  });

  // The platform owns ADMIN and MEMBER between sign-ins as well as at them.
  describe("role", () => {
    it("lowers a local ADMIN when the platform no longer grants admin", async () => {
      const [userId, tenantId] = pair();
      await platformMemberStanding(userId, tenantId);
      expect(prisma.membership.updateMany).toHaveBeenCalledWith({
        where: { userId, tenantId, role: { notIn: ["OWNER", "MEMBER"] } },
        data: { role: "MEMBER" },
      });
    });

    it("raises a local MEMBER when the platform grants admin, and leaves OWNER alone", async () => {
      getMemberStanding.mockResolvedValue(active(["admin"]));
      const [userId, tenantId] = pair();
      await platformMemberStanding(userId, tenantId);
      expect(prisma.membership.updateMany).toHaveBeenCalledWith({
        where: { userId, tenantId, role: { notIn: ["OWNER", "ADMIN"] } },
        data: { role: "ADMIN" },
      });
    });

    it("writes once per answer, not once per request", async () => {
      const [userId, tenantId] = pair();
      await platformMemberStanding(userId, tenantId);
      await platformMemberStanding(userId, tenantId);
      expect(prisma.membership.updateMany).toHaveBeenCalledTimes(1);
    });

    it("writes nothing for a member who is not active", async () => {
      getMemberStanding.mockResolvedValue({ ...inactive, roles: ["admin"] });
      await platformMemberStanding(...pair());
      expect(prisma.membership.updateMany).not.toHaveBeenCalled();
    });
  });

  // A sign-in is the platform admitting the member, a moment ago.
  describe("after a sign-in", () => {
    const signIn = async (localUserId: string) => {
      vi.mocked(prisma.user.upsert).mockResolvedValue({ id: localUserId } as never);
      tenantRows({ byPlatformId: { "pt-1": { id: "tenant-b", platformTenantId: "pt-1" } } });
      verifyToken.mockResolvedValue({
        sub: "platform-user-1",
        email: "a@b.test",
        tenant_id: "pt-1",
        tenant_slug: "acme",
        tenant_admin: true,
        roles: ["admin"],
      });
      await provisionFromPlatform(loginResult("a@b.test", "acme"));
    };

    it("does not ask again about a member the platform has just admitted", async () => {
      const [userId] = pair();
      await signIn(userId);

      expect(await platformMemberStanding(userId, "tenant-b")).toEqual({
        active: true,
        tenantAdmin: true,
        roles: ["admin"],
        billingOnly: false,
      });
      expect(getMemberStanding).not.toHaveBeenCalled();
    });

    it("asks again soon about a lapsed workspace, so paying lets its admin back in", async () => {
      const [userId, tenantId] = pair();
      vi.useFakeTimers({ now: Date.now() });
      try {
        getMemberStanding.mockResolvedValue({ active: true, tenantAdmin: true, roles: ["admin"], billingOnly: true });
        expect((await platformMemberStanding(userId, tenantId))?.billingOnly).toBe(true);
        await platformMemberStanding(userId, tenantId);
        expect(getMemberStanding).toHaveBeenCalledTimes(1);

        getMemberStanding.mockResolvedValue({ active: true, tenantAdmin: true, roles: ["admin"], billingOnly: false });
        vi.setSystemTime(Date.now() + 15_000);
        expect((await platformMemberStanding(userId, tenantId))?.billingOnly).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("replaces a remembered 'not active', so a reactivated member can get back in", async () => {
      const [userId] = pair();
      getMemberStanding.mockResolvedValue(inactive);
      expect(await platformMemberStanding(userId, "tenant-b")).toEqual(inactive);

      await signIn(userId);

      expect(await platformMemberStanding(userId, "tenant-b")).toMatchObject({ active: true });
      expect(getMemberStanding).toHaveBeenCalledTimes(1);
    });
  });
});
