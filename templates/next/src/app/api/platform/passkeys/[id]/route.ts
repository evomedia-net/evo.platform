// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { NextRequest, NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth/dal";
import { getPlatform, isPlatformMode } from "@/lib/platform";
import { PASSKEY_SUDO_COOKIE, sudoTokenFor } from "@/lib/sudo";

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!isPlatformMode()) {
    return NextResponse.json({ error: "Not available" }, { status: 404 });
  }
  let session;
  try {
    session = await requireApiSession();
  } catch (res) {
    if (res instanceof Response) return res;
    throw res;
  }
  // Only a token minted for this session's member; see lib/sudo.ts.
  const token = await sudoTokenFor(req, PASSKEY_SUDO_COOKIE, session);
  if (!token) return NextResponse.json({ error: "sudo-required" }, { status: 401 });
  const { id } = await params;
  try {
    return NextResponse.json(await getPlatform().deletePasskey(token, id));
  } catch {
    return NextResponse.json({ error: "Could not remove passkey" }, { status: 400 });
  }
}
