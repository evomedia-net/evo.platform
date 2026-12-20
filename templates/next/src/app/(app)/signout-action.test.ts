// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => ({ delete: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/auth", () => ({ signOut: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(async () => jar) }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/platform", () => ({ getPlatform: vi.fn() }));

import { signOut } from "@/auth";
import { signOutAction } from "./signout-action";

describe("signOutAction", () => {
  it("ends the session and lands on the sign-in page", async () => {
    await signOutAction();
    expect(signOut).toHaveBeenCalledWith({ redirectTo: "/login" });
  });

  it("deletes both sudo cookies first, each on the path it was set on", async () => {
    const order: string[] = [];
    jar.delete.mockImplementation(() => void order.push("cookie"));
    vi.mocked(signOut).mockImplementation((async () => void order.push("signOut")) as never);

    await signOutAction();

    expect(jar.delete).toHaveBeenCalledWith({ name: "evo_member_sudo", path: "/api/platform/members" });
    expect(jar.delete).toHaveBeenCalledWith({ name: "evo_sudo", path: "/api/platform/passkeys" });
    expect(order).toEqual(["cookie", "cookie", "signOut"]);
  });
});
