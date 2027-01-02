// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

"use client";

/**
 * Subscription controls for tenant admins (platform mode). Uses the same sudo
 * window as member management, and asks for the password itself when that
 * window is closed: a lapsed workspace shows this card and nothing else. Checkout subscribes this
 * workspace to THIS app; the platform webhook then drives access (paid →
 * active, payment failed → grace → billing only). The portal manages the payment
 * method, invoices, and cancellation.
 */
import { useState } from "react";
import { CreditCard } from "lucide-react";
import { PasswordInput } from "@/components/auth/PasswordInput";

export function BillingCard() {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  /** The button to carry on with once the password is confirmed. */
  const [locked, setLocked] = useState<{ path: string; which: string } | null>(null);

  async function go(path: string, which: string) {
    setError(null);
    setPending(which);
    try {
      const res = await fetch(path, { method: "POST" });
      const body = await res.json().catch(() => null);
      if (res.status === 401) {
        setLocked({ path, which });
        return;
      }
      if (!res.ok) {
        setError(
          (body && (body.error as string)) ||
            "Billing is not available right now — try again later.",
        );
        return;
      }
      if (body?.url) window.location.href = body.url as string;
      else setError("Billing did not return a checkout link.");
    } finally {
      setPending(null);
    }
  }

  async function unlock(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!locked) return;
    const password = String(new FormData(e.currentTarget).get("billing-password") ?? "");
    setError(null);
    setPending("unlock");
    let res: Response;
    try {
      res = await fetch("/api/platform/members/sudo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
    } finally {
      setPending(null);
    }
    if (!res.ok) {
      setError(res.status === 429 ? "Too many attempts. Try again later." : "Invalid password");
      return;
    }
    setLocked(null);
    await go(locked.path, locked.which);
  }

  return (
    <div className="bg-white rounded-2xl border border-zinc-200 shadow-sm p-5 space-y-3 max-w-md">
      <p className="font-semibold text-zinc-900 flex items-center gap-2">
        <CreditCard size={16} /> Billing
      </p>
      <p className="text-sm text-zinc-500">
        Subscribe this workspace to the app, or manage the payment method, invoices, and
        cancellation. Handled securely by Stripe.
      </p>
      <div className="flex gap-2">
        <button
          onClick={() => void go("/api/platform/members/billing/checkout", "checkout")}
          disabled={pending !== null}
          className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white px-4 py-2 rounded-lg text-sm font-medium"
        >
          {pending === "checkout" ? "Opening…" : "Subscribe / upgrade"}
        </button>
        <button
          onClick={() => void go("/api/platform/members/billing/portal", "portal")}
          disabled={pending !== null}
          className="border border-zinc-300 hover:bg-zinc-50 disabled:opacity-50 text-zinc-700 px-4 py-2 rounded-lg text-sm font-medium"
        >
          {pending === "portal" ? "Opening…" : "Manage billing"}
        </button>
      </div>
      {locked && (
        <form onSubmit={unlock} className="space-y-2">
          <label htmlFor="billing-password" className="text-sm text-zinc-700">
            Confirm your password to continue
          </label>
          <PasswordInput
            id="billing-password"
            name="billing-password"
            autoComplete="current-password"
            required
          />
          <button
            type="submit"
            disabled={pending !== null}
            className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white px-4 py-2 rounded-lg text-sm font-medium"
          >
            Continue
          </button>
        </form>
      )}
      {error && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}
