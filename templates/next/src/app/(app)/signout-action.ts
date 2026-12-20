// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

"use server";

import { cookies } from "next/headers";
import { signOut } from "@/auth";
import { SUDO_COOKIES } from "@/lib/sudo";

/** Ends the session and lands on the sign-in page. The client clears the
 *  tenant's browser database first (#167); this only runs afterwards. */
export async function signOutAction(): Promise<void> {
  // The sudo cookies hold this member's platform token for up to 15 minutes.
  // Left behind, the next person to sign in at this browser would carry it.
  const jar = await cookies();
  for (const { name, path } of SUDO_COOKIES) jar.delete({ name, path });
  await signOut({ redirectTo: "/login" });
}
