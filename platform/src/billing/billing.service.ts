// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import Stripe from 'stripe';
import { AppTenant, Prisma } from '@prisma/client';
import { PrismaService } from '../core/prisma.service';
import { AuditService } from '../audit/audit.service';
import { config } from '../config';
import { CheckoutDto, PortalDto } from './dto';

/** The fields of a Stripe Price that are immutable, and so safe to store. */
export interface PriceFacts {
  stripeProductId: string;
  productName: string;
  unitAmount: number;
  currency: string;
  /** once | day | week | month | year */
  interval: string;
  intervalCount: number;
  /** Stripe's own flag for the key that minted this price, not our guess. */
  livemode: boolean;
}

/** A one-time price bills in Stripe's payment mode and never renews. */
export const ONCE = 'once';

/** The calling app, as attached to the request by ClientGuard. */
/** What one app's billing portal offers, built from the prices it sells. */
export function portalConfigurationParams(input: {
  appId: string;
  productName: string;
  prices: { stripePriceId: string; stripeProductId: string; interval: string }[];
  termsUrl?: string;
  privacyUrl?: string;
}): Stripe.BillingPortal.ConfigurationCreateParams {
  // A customer may switch to any recurring price this app sells - another
  // tier, or the same tier on a longer term - and to nothing else: a product
  // missing from this list cannot be chosen from this app's portal. One-time
  // prices have no subscription to switch.
  const byProduct = new Map<string, string[]>();
  for (const p of input.prices) {
    if (p.interval === ONCE) continue;
    byProduct.set(p.stripeProductId, [...(byProduct.get(p.stripeProductId) ?? []), p.stripePriceId]);
  }
  const products = [...byProduct].map(([product, prices]) => ({ product, prices }));
  // Stripe caps the headline at 60 characters.
  const headline = `${input.productName}: plans, payment methods and invoices.`;
  return {
    name: `${input.productName} (evo.platform)`,
    metadata: { evo_platform_app: input.appId },
    business_profile: {
      headline: headline.length <= 60 ? headline : `${input.productName} billing`.slice(0, 60),
      ...(input.termsUrl ? { terms_of_service_url: input.termsUrl } : {}),
      ...(input.privacyUrl ? { privacy_policy_url: input.privacyUrl } : {}),
    },
    features: {
      customer_update: { enabled: true, allowed_updates: ['name', 'email', 'address', 'tax_id'] },
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      // At period end: the customer keeps what they already paid for.
      subscription_cancel: { enabled: true, mode: 'at_period_end' },
      subscription_update: products.length
        ? {
            enabled: true,
            default_allowed_updates: ['price'],
            products,
            proration_behavior: 'create_prorations',
          }
        : { enabled: false },
    },
  };
}

export interface CallingApp {
  id: string;
  clientId: string;
  callbackUrls: string[];
}

/**
 * Stripe subscription billing, scoped **per app**: each (tenant, app) pair
 * carries its own subscription, and webhook events drive that pair's
 * AppTenant row — one app's lapse never touches the tenant's other apps.
 * The tenant keeps a single Stripe customer; subscriptions hang off it.
 *
 * Status mapping (sync writes AppTenant.status directly — cancel
 * subscriptions in Stripe, don't fight the webhook):
 *   active/trialing            → ACTIVE
 *   past_due                   → PAST_DUE (+ grace window if not already set)
 *   canceled/unpaid/paused     → PAST_DUE with the window already closed, so
 *                                an admin can still sign in to pay
 *   incomplete(_expired)       → no change: nothing was ever bought
 * SUSPENDED is never written here; it is an operator's decision. invoice.*
 * events never lift it. Paying for an app that was never enabled creates the
 * row — a completed checkout IS enablement.
 *
 * Stripe does not deliver events in order, so an event only says WHICH
 * subscription to look at. What it says is read from Stripe at that moment,
 * under a lock on the pair, which makes the result independent of the order
 * and of redelivery.
 */
@Injectable()
export class BillingService {
  private stripe: Stripe | null;

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    @Optional() stripeClient?: Stripe,
  ) {
    this.stripe =
      stripeClient ?? (config.stripe.secretKey ? new Stripe(config.stripe.secretKey) : null);
  }

  private requireStripe(): Stripe {
    if (!this.stripe) {
      throw new ServiceUnavailableException('Billing is not configured (STRIPE_SECRET_KEY unset)');
    }
    return this.stripe;
  }

  /**
   * Confirm a Price exists and is active before it is saved on an app, and
   * return the facts worth storing alongside it. Without this a mistyped id is
   * stored happily and only fails at checkout — in front of a paying customer,
   * which is the worst place to discover it.
   *
   * The returned amount/currency/interval are safe to persist because Stripe
   * Prices are immutable in exactly those fields: changing what something
   * costs means archiving the price and creating a new one, so a stored copy
   * cannot drift from Stripe.
   *
   * Refuses outright when Stripe is unconfigured, rather than returning a
   * placeholder. This used to be tolerant, so that a deployment without keys
   * could record the id it intended to sell on — and the placeholder it
   * returned ($0.00, usd, monthly) was then persisted as fact with nothing to
   * mark it unverified and no path that ever re-read it. Three products
   * shipped a pricing table reading "$0.00 per month" for a $10 plan (#322).
   * Recording an id you cannot verify is worth much less than a catalogue that
   * is true.
   */
  async describePrice(priceId: string): Promise<PriceFacts> {
    if (!this.stripe) {
      throw new ServiceUnavailableException(
        'Cannot read a price while STRIPE_SECRET_KEY is unset. A price’s amount and ' +
          'cadence are read from Stripe, never typed in, so saving one now would publish ' +
          'a figure nobody checked. Set the key, then register the price.',
      );
    }
    let price: Stripe.Price;
    try {
      price = await this.stripe.prices.retrieve(priceId, { expand: ['product'] });
    } catch {
      throw new BadRequestException(`Stripe has no price "${priceId}"`);
    }
    if (!price.active) {
      throw new BadRequestException(`Stripe price "${priceId}" is archived, so checkout would fail`);
    }
    // A price with no `recurring` block is a one-time charge. Supported, but it
    // is a different product shape: payment mode at checkout, and no renewal,
    // grace or cancellation lifecycle to drive access afterwards.
    const product = price.product as Stripe.Product | Stripe.DeletedProduct | string;
    const productId = typeof product === 'string' ? product : product.id;
    const productName =
      typeof product === 'string' || product.deleted ? '' : (product.name ?? '');
    return {
      stripeProductId: productId,
      productName,
      unitAmount: price.unit_amount ?? 0,
      currency: price.currency,
      interval: price.recurring?.interval ?? ONCE,
      intervalCount: price.recurring?.interval_count ?? 1,
      livemode: price.livemode,
    };
  }

  /** What an app sells, cheapest first — enough for an app to render its own
   *  pricing table without holding any Stripe ids in its own code.
   *
   *  Only prices from the mode this deployment is running in. A deployment
   *  that has registered both a test and a live price for the same tier is the
   *  normal state during a go-live, and showing both would put two identical
   *  rows in a customer's pricing table, one of which fails at checkout.
   *
   *  When no key is configured the mode is unknowable, so nothing is filtered
   *  — billing already refuses separately, and an operator setting prices up
   *  before the key arrives should still see what they registered. */
  listPrices(appId: string) {
    const mode = config.stripe.mode;
    return this.prisma.appPrice.findMany({
      where: {
        appId,
        sellable: true,
        ...(mode === 'unset' ? {} : { livemode: mode === 'live' }),
      },
      orderBy: [{ sortOrder: 'asc' }, { unitAmount: 'asc' }],
      select: {
        stripePriceId: true,
        stripeProductId: true,
        productName: true,
        tier: true,
        unitAmount: true,
        currency: true,
        interval: true,
        intervalCount: true,
        trialDays: true,
      },
    });
  }

  /**
   * The calling app may only transact for tenants it already has a
   * relationship with. Rows are created by signup, auto-enroll, or a console
   * grant — never by a billing call — so requiring one here keeps an app from
   * enabling itself onto a workspace that never asked for it, and keeps one
   * app's credentials from reaching another app's customers.
   */
  private async requireRelationship(tenantId: string, app: CallingApp): Promise<AppTenant> {
    const access = await this.prisma.appTenant.findUnique({
      where: { tenantId_appId: { tenantId, appId: app.id } },
    });
    if (!access) throw new ForbiddenException('App is not enabled for this workspace');
    return access;
  }

  /**
   * A redirect target must share an origin with one of the app's registered
   * callback URLs — otherwise checkout/portal are an open redirect wearing
   * Stripe's (or the platform's) domain: "stripe.com sent me here" is exactly
   * the trust a phishing page wants to borrow.
   */
  private assertRedirectAllowed(url: string, app: CallingApp): void {
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      throw new BadRequestException(`Invalid redirect URL "${url}"`);
    }
    const allowed = (app.callbackUrls ?? []).some((cb) => {
      try {
        return new URL(cb).origin === origin;
      } catch {
        return false;
      }
    });
    if (!allowed) {
      throw new BadRequestException(
        `Redirect origin ${origin} is not registered as a callback URL for this app`,
      );
    }
  }

  /**
   * The tenant's standing on the CALLING app: status, plan, deadlines, and
   * whether a login would be admitted right now. A pure DB read — no Stripe
   * round-trip — so apps can call it per page load to render trial countdowns
   * and past-due banners, and it answers even when Stripe is unconfigured.
   *
   * `enabled` mirrors AuthService.assertTenantUsable and assertAppEnabled —
   * keep them in lockstep, or the banner will disagree with the door.
   */
  async entitlement(tenantId: string, app: CallingApp) {
    const [access, tenant] = await Promise.all([
      this.prisma.appTenant.findUnique({
        where: { tenantId_appId: { tenantId, appId: app.id } },
      }),
      this.prisma.tenant.findUnique({ where: { id: tenantId } }),
    ]);
    if (!access || !tenant) {
      // No relationship. Answered softly (not 403/404) so an app can render
      // "not enabled" without treating the platform's answer as an error.
      return {
        enabled: false,
        status: null,
        plan: null,
        trialEndsAt: null,
        graceUntil: null,
        daysLeft: null,
      };
    }
    const now = new Date();
    const trialExpired =
      access.status === 'TRIAL' && access.trialEndsAt != null && access.trialEndsAt < now;
    const graceExpired =
      access.status === 'PAST_DUE' && access.graceUntil != null && access.graceUntil < now;
    // The workspace's own standing closes the door before the app's does.
    const tenantClosed =
      tenant.deletedAt != null ||
      tenant.status === 'SUSPENDED' ||
      (tenant.status === 'PAST_DUE' && tenant.graceUntil != null && tenant.graceUntil < now);
    const enabled =
      !tenantClosed && access.status !== 'SUSPENDED' && !trialExpired && !graceExpired;
    // The one deadline that currently threatens access, as a countdown.
    const deadline =
      access.status === 'TRIAL'
        ? access.trialEndsAt
        : access.status === 'PAST_DUE'
          ? access.graceUntil
          : null;
    const daysLeft = deadline
      ? Math.max(0, Math.ceil((deadline.getTime() - now.getTime()) / 86_400_000))
      : null;
    return {
      enabled,
      status: access.status,
      plan: access.plan,
      trialEndsAt: access.trialEndsAt,
      graceUntil: access.graceUntil,
      daysLeft,
    };
  }

  async ensureCustomer(tenantId: string): Promise<string> {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt) throw new NotFoundException('Tenant not found');
    if (tenant.stripeCustomerId) return tenant.stripeCustomerId;

    // Two requests can arrive here together. The key makes Stripe answer both
    // with the same customer, and the first to store it wins. The details are
    // part of the key because Stripe refuses a key reused with other details.
    const details = createHash('sha256').update(`${tenant.name}\n${tenant.slug}`).digest('hex');
    const customer = await this.requireStripe().customers.create(
      { name: tenant.name, metadata: { tenantId: tenant.id, slug: tenant.slug } },
      { idempotencyKey: `tenant-customer-${tenant.id}-${details.slice(0, 16)}` },
    );
    const { count } = await this.prisma.tenant.updateMany({
      where: { id: tenant.id, stripeCustomerId: null },
      data: { stripeCustomerId: customer.id },
    });
    if (count > 0) return customer.id;
    const stored = await this.prisma.tenant.findUnique({ where: { id: tenant.id } });
    return stored?.stripeCustomerId ?? customer.id;
  }

  /**
   * Resolve which of the app's prices a checkout is for. Either a priceId the
   * app already registered, or a (tier, interval) pair — the latter lets an
   * app say "pro, yearly" and never hold a Stripe id in its own code, so
   * repricing is a console edit rather than a redeploy of every app.
   *
   * Whichever route, the answer must be a row belonging to THIS app: that is
   * what stops a compromised app selling another product, or selling at a
   * price nobody vetted.
   */
  /**
   * Refuse a price minted by the other Stripe mode.
   *
   * Stripe would refuse it too, but only after the customer has been sent to a
   * checkout that then fails — and the error it returns names an id, not a
   * cause. Catching it here turns "checkout is broken" into a sentence that
   * says which way round the mismatch is, which is the whole difficulty of a
   * go-live: the keys move first and the prices are re-registered afterwards.
   */
  private assertPriceMode(price: { stripePriceId: string; livemode: boolean }) {
    const mode = config.stripe.mode;
    if (mode === 'unset') return;
    const wantLive = mode === 'live';
    if (price.livemode !== wantLive) {
      throw new BadRequestException(
        `Price "${price.stripePriceId}" is a ${price.livemode ? 'live' : 'test'} price, ` +
          `but this deployment is running ${mode} keys. Register the ${mode} price for this tier.`,
      );
    }
  }

  private async resolvePrice(dto: CheckoutDto, app: CallingApp) {
    const registered = await this.prisma.appPrice.findMany({ where: { appId: app.id } });
    if (!registered.length) {
      throw new BadRequestException('This app has no Stripe prices configured');
    }
    // What a customer can buy now: this mode's prices that are still offered.
    // During a go-live the same tier is registered in both modes. The rest are
    // kept only to say why one of them was refused.
    const mode = config.stripe.mode;
    const offered = registered.filter(
      (p) => p.sellable !== false && (mode === 'unset' || p.livemode === (mode === 'live')),
    );
    const refuse = (price: (typeof registered)[number]): never => {
      this.assertPriceMode(price);
      throw new BadRequestException(`Price "${price.stripePriceId}" is no longer offered`);
    };
    if (dto.priceId) {
      const match = registered.find((p) => p.stripePriceId === dto.priceId);
      if (!match) {
        throw new BadRequestException("priceId is not one of this app's registered prices");
      }
      return offered.includes(match) ? match : refuse(match);
    }
    if (dto.tier) {
      const interval = dto.interval ?? 'month';
      const count = dto.intervalCount ?? 1;
      const wanted = (p: (typeof registered)[number]) =>
        p.tier === dto.tier && p.interval === interval && p.intervalCount === count;
      const match = offered.find(wanted);
      if (match) return match;
      const other = registered.find(wanted);
      if (!other) {
        throw new BadRequestException(
          `This app has no "${dto.tier}" price billed every ${count} ${interval}`,
        );
      }
      return refuse(other);
    }
    // One price and no selector is unambiguous; more than one is a real
    // choice, and guessing it would silently bill someone the wrong amount.
    if (offered.length > 1) {
      throw new BadRequestException('Specify tier (or priceId): this app sells more than one price');
    }
    return offered[0] ?? refuse(registered[0]);
  }

  /**
   * A second subscription to the same app would bill the workspace twice, and
   * a subscription bought over a lasting purchase would bill it for nothing.
   * Switching plan or replacing a card belongs in the portal. Stripe is asked
   * rather than the row, which an operator may have edited.
   */
  private async assertCanBuy(access: AppTenant, price: { tier: string; interval: string }) {
    if (access.purchasedAt) {
      if (price.interval === ONCE && price.tier !== access.plan) return;
      throw new ConflictException('This workspace has already bought this app outright');
    }
    if (price.interval === ONCE || !access.stripeSubscriptionId) return;
    const current = await this.currentSubscription(access.stripeSubscriptionId);
    if (current && ['active', 'trialing', 'past_due'].includes(current.status)) {
      throw new ConflictException(
        'This workspace already has a subscription to this app. Use the billing portal to ' +
          'change the plan or the payment method.',
      );
    }
  }

  /** Checkout for the CALLING app's subscription: the price comes from the app
   *  registry, and the subscription is tagged with tenant + app + tier so the
   *  webhook can route it to the right AppTenant row and stamp the plan. */
  async checkout(dto: CheckoutDto, app: CallingApp) {
    const price = await this.resolvePrice(dto, app);
    const priceId = price.stripePriceId;
    const access = await this.requireRelationship(dto.tenantId, app);
    this.assertRedirectAllowed(dto.successUrl, app);
    this.assertRedirectAllowed(dto.cancelUrl, app);
    await this.assertCanBuy(access, price);
    // One trial per workspace and app, whether it came from signup or from an
    // earlier subscription.
    const trialDays =
      access.trialEndsAt || access.stripeSubscriptionId ? 0 : (price.trialDays ?? 0);
    const customer = await this.ensureCustomer(dto.tenantId);
    const metadata = {
      tenantId: dto.tenantId,
      appId: app.id,
      appClientId: app.clientId,
      tier: price.tier,
    };
    const once = price.interval === ONCE;
    const session = await this.requireStripe().checkout.sessions.create({
      // A one-time price has no subscription to create, so payment mode is not
      // a preference here - subscription mode rejects it outright.
      mode: once ? 'payment' : 'subscription',
      customer,
      line_items: [{ price: priceId, quantity: dto.quantity ?? 1 }],
      success_url: dto.successUrl,
      cancel_url: dto.cancelUrl,
      // Payment mode has no subscription_data, so the routing metadata rides on
      // the session itself; checkout.session.completed is what grants access.
      ...(once
        ? { metadata }
        : {
            subscription_data: {
              metadata,
              ...(trialDays > 0 ? { trial_period_days: trialDays } : {}),
            },
          }),
    });
    return { url: session.url };
  }

  /** A portal session opens the tenant's whole Stripe customer — invoices,
   *  payment method, every subscription, a cancel button. Only an app with an
   *  existing relationship to the tenant gets to mint one. */
  async portal(dto: PortalDto, app: CallingApp) {
    await this.requireRelationship(dto.tenantId, app);
    this.assertRedirectAllowed(dto.returnUrl, app);
    const customer = await this.ensureCustomer(dto.tenantId);
    const configuration = await this.portalConfiguration(app);
    const session = await this.requireStripe().billingPortal.sessions.create({
      customer,
      return_url: dto.returnUrl,
      configuration,
    });
    return { url: session.url };
  }

  /**
   * The calling app's own portal configuration (#366).
   *
   * A session that names no configuration gets the account default, and on a
   * Stripe account shared by several products the default belongs to one of
   * the others: DocketMail's "Manage billing" opened the donations page, with
   * plan switching and address changes both switched off. So every app gets a
   * configuration of its own, made the first time one of its customers opens
   * the portal and rewritten from its registered prices on every open after
   * that. Rewriting costs one Stripe call on a rare click, and means a price
   * added or retired in the console reaches the portal without anyone
   * remembering to sync it.
   *
   * A stored id Stripe no longer knows - the deployment moved from test keys
   * to live, whose objects are separate - is replaced rather than surfaced as
   * an error the customer can do nothing about.
   */
  private async portalConfiguration(app: CallingApp): Promise<string> {
    const row = await this.prisma.app.findUnique({
      where: { id: app.id },
      select: { name: true, displayName: true, stripePortalConfigId: true },
    });
    if (!row) throw new NotFoundException('App not found');
    const params = portalConfigurationParams({
      appId: app.id,
      productName: row.displayName || row.name,
      prices: await this.listPrices(app.id),
      termsUrl: config.stripe.termsUrl,
      privacyUrl: config.stripe.privacyUrl,
    });
    const stripe = this.requireStripe();
    if (row.stripePortalConfigId) {
      try {
        await stripe.billingPortal.configurations.update(row.stripePortalConfigId, params);
        return row.stripePortalConfigId;
      } catch (err) {
        if ((err as { code?: string }).code !== 'resource_missing') throw err;
      }
    }
    const created = await stripe.billingPortal.configurations.create(params);
    await this.prisma.app.update({
      where: { id: app.id },
      data: { stripePortalConfigId: created.id },
    });
    return created.id;
  }

  // ---- webhook ----

  verifyAndParseEvent(
    rawBody: Buffer | undefined,
    signature: string | undefined,
    secret: string | undefined = config.stripe.webhookSecret,
  ): Stripe.Event {
    if (!secret) {
      throw new ServiceUnavailableException('Billing webhook is not configured');
    }
    if (!rawBody || !signature) throw new BadRequestException('Invalid webhook signature');
    try {
      return this.requireStripe().webhooks.constructEvent(rawBody, signature, secret);
    } catch {
      throw new BadRequestException('Invalid webhook signature');
    }
  }

  async handleEvent(event: Stripe.Event): Promise<{ handled: boolean }> {
    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        return this.syncSubscription(event.data.object as Stripe.Subscription);
      case 'invoice.paid':
      case 'invoice.payment_failed':
        return this.onInvoice(event.type, event.data.object as Stripe.Invoice);
      // A bank debit completes the checkout first and is paid days later.
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        return this.onCheckoutCompleted(event.data.object as Stripe.Checkout.Session);
      default:
        return { handled: false };
    }
  }

  /** Invoice → subscription id across Stripe API shapes (pre/post "basil":
   *  `invoice.subscription` vs `invoice.parent.subscription_details`). */
  private invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
    const inv = invoice as unknown as {
      subscription?: string | { id: string } | null;
      parent?: {
        subscription_details?: { subscription?: string | { id: string } | null } | null;
      } | null;
    };
    const ref = inv.subscription ?? inv.parent?.subscription_details?.subscription ?? null;
    return typeof ref === 'string' ? ref : (ref?.id ?? null);
  }

  private async accessBySubscriptionId(subId: string | null) {
    if (!subId) return null;
    return this.prisma.appTenant.findFirst({ where: { stripeSubscriptionId: subId } });
  }

  /**
   * Which tier a subscription is on, read from the price it actually bills.
   * The price is authoritative rather than the checkout metadata: an upgrade
   * done in the Stripe portal changes the price and never revisits our
   * metadata, so trusting the stamp would leave `plan` describing what the
   * customer bought once rather than what they pay for now.
   */
  private async tierOf(sub: Stripe.Subscription): Promise<string | null> {
    const priceId = sub.items?.data?.[0]?.price?.id;
    if (!priceId) return null;
    const price = await this.prisma.appPrice.findUnique({ where: { stripePriceId: priceId } });
    return price?.tier ?? null;
  }

  /**
   * A subscription naming a tenant or app this platform does not know (a
   * tenant purged after subscribing, or foreign metadata) is the webhook's
   * problem to absorb, not Stripe's to retry: answering 500 makes Stripe
   * redeliver the event for days and, kept up, disable the endpoint — which
   * would silently stop billing sync for EVERYONE over one orphan. So it is
   * acknowledged like any other unroutable event, and recorded in the audit
   * log so the money-without-access situation is not invisible.
   */
  private async acknowledgeOrphan(
    subId: string,
    meta: { tenantId?: string; appId?: string },
    stripeStatus: string,
  ): Promise<{ handled: boolean }> {
    await this.audit.record('billing.orphan_subscription', {
      detail: {
        stripeSubscriptionId: subId,
        tenantId: meta.tenantId ?? null,
        appId: meta.appId ?? null,
        stripeStatus,
      },
    });
    return { handled: false };
  }

  /** The subscription as Stripe has it now, or null when Stripe does not know
   *  it. Any other failure is thrown, so that Stripe delivers the event again. */
  private async currentSubscription(id: string): Promise<Stripe.Subscription | null> {
    try {
      return await this.requireStripe().subscriptions.retrieve(id);
    } catch (err) {
      if ((err as { code?: string }).code === 'resource_missing') return null;
      throw err;
    }
  }

  /** Run `fn` with this (tenant, app) pair locked against every other billing
   *  event, so that reading Stripe and writing the row are one step. */
  private locked<T>(
    pair: { tenantId: string; appId: string },
    fn: (db: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    const key = `billing:${pair.tenantId}:${pair.appId}`;
    return this.prisma.$transaction(
      async (db) => {
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
        return fn(db);
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  }

  /**
   * What a subscription's current state does to the pair's row, or null for
   * nothing. Only the subscription that owns the row can take access away; a
   * different one can only take over, by being paid for.
   */
  private async nextAccess(
    sub: Stripe.Subscription,
    access: AppTenant | null,
    via: 'subscription' | 'invoice',
  ) {
    // Bought outright: no subscription has a say any more.
    if (access?.purchasedAt) return null;
    const owner = access?.stripeSubscriptionId ?? null;
    const suspended = access?.status === 'SUSPENDED';

    if (sub.status === 'active' || sub.status === 'trialing') {
      if (suspended && via === 'invoice') return null;
      if (owner && owner !== sub.id) {
        const other = await this.currentSubscription(owner);
        const live = other?.status === 'active' || other?.status === 'trialing';
        if (live && (other?.created ?? 0) >= (sub.created ?? 0)) return null;
      }
      return {
        status: 'ACTIVE' as const,
        graceUntil: null,
        trialEndsAt: null,
        stripeSubscriptionId: sub.id,
      };
    }
    if (sub.status === 'incomplete' || sub.status === 'incomplete_expired') return null;
    if (access && (owner !== sub.id || suspended)) return null;

    const running = access?.status === 'PAST_DUE' ? access.graceUntil : null;
    if (sub.status === 'past_due') {
      return {
        status: 'PAST_DUE' as const,
        graceUntil: running ?? this.graceDeadline(),
        trialEndsAt: null,
        stripeSubscriptionId: sub.id,
      };
    }
    if (!access) return null;
    // Ended. Closed from now, but lapsed rather than suspended: an admin can
    // sign in to subscribe again.
    const now = new Date();
    return {
      status: 'PAST_DUE' as const,
      graceUntil: running && running < now ? running : now,
      trialEndsAt: null,
      stripeSubscriptionId: sub.id,
    };
  }

  /** Bring one pair's row into line with one subscription. */
  private async applySubscription(
    id: string,
    pair: { tenantId: string; appId: string },
    via: 'subscription' | 'invoice',
  ) {
    return this.locked(pair, async (db) => {
      const sub = await this.currentSubscription(id);
      if (!sub) return { sub, before: null, access: null };
      const where = { tenantId_appId: { tenantId: pair.tenantId, appId: pair.appId } };
      const before = await db.appTenant.findUnique({ where });
      const next = await this.nextAccess(sub, before, via);
      if (!next) return { sub, before, access: null };
      // Only when the price resolves: an unknown price means the tier is
      // unknown, and blanking a known plan would be worse than keeping it.
      const tier = await this.tierOf(sub);
      const data = { ...next, ...(tier ? { plan: tier } : {}) };
      const access = before
        ? await db.appTenant.update({ where, data })
        : await db.appTenant.create({ data: { ...pair, ...data } });
      return { sub, before, access };
    });
  }

  private async syncSubscription(event: Stripe.Subscription) {
    // Prefer the metadata stamped at checkout; fall back to the stored sub id.
    const meta = (event.metadata ?? {}) as { tenantId?: string; appId?: string };
    const pair =
      meta.tenantId && meta.appId
        ? { tenantId: meta.tenantId, appId: meta.appId }
        : await this.accessBySubscriptionId(event.id);
    if (!pair) return { handled: false };

    let result: Awaited<ReturnType<BillingService['applySubscription']>>;
    try {
      result = await this.applySubscription(
        event.id,
        { tenantId: pair.tenantId, appId: pair.appId },
        'subscription',
      );
    } catch (e) {
      if ((e as { code?: string })?.code !== 'P2003') throw e;
      return this.acknowledgeOrphan(event.id, meta, event.status);
    }
    // Signed by Stripe but unknown to this key: the other mode, or another account.
    if (!result.sub) return this.acknowledgeOrphan(event.id, meta, 'not_found');
    const { sub, before, access } = result;
    if (access) {
      const replaced = before?.stripeSubscriptionId;
      await this.audit.record('billing.subscription_synced', {
        tenantId: access.tenantId,
        detail: {
          appId: access.appId,
          stripeStatus: sub.status,
          status: access.status,
          plan: access.plan,
          ...(replaced && replaced !== sub.id ? { replaced } : {}),
        },
      });
    }
    return { handled: true };
  }

  /** An invoice says a payment landed or failed. Whether that changes access is
   *  the subscription's state to say, and only for the one that owns the row. */
  private async onInvoice(type: string, invoice: Stripe.Invoice) {
    const owned = await this.accessBySubscriptionId(this.invoiceSubscriptionId(invoice));
    if (!owned?.stripeSubscriptionId) return { handled: false };
    const { before, access } = await this.applySubscription(
      owned.stripeSubscriptionId,
      { tenantId: owned.tenantId, appId: owned.appId },
      'invoice',
    );
    if (access?.status === 'ACTIVE' && before?.status === 'PAST_DUE') {
      await this.audit.record('billing.payment_recovered', {
        tenantId: access.tenantId,
        detail: { appId: access.appId },
      });
    } else if (access?.status === 'PAST_DUE' && type === 'invoice.payment_failed') {
      await this.audit.record('billing.payment_failed', {
        tenantId: access.tenantId,
        detail: { appId: access.appId, graceDays: config.stripe.graceDays },
      });
    }
    return { handled: true };
  }

  /**
   * A completed one-time purchase. Subscription checkouts are ignored here —
   * customer.subscription.created already handled those, and acting twice
   * would race it. A perpetual purchase has no renewal to watch, so the row is
   * simply ACTIVE with no subscription id, grace or trial hanging off it, and
   * `purchasedAt` keeps an older subscription's events from touching it.
   */
  private async onCheckoutCompleted(session: Stripe.Checkout.Session) {
    if (session.mode !== 'payment' || session.payment_status === 'unpaid') {
      return { handled: false };
    }
    const meta = (session.metadata ?? {}) as { tenantId?: string; appId?: string; tier?: string };
    if (!meta.tenantId || !meta.appId) return { handled: false };

    try {
      const recorded = await this.recordPurchase(
        { tenantId: meta.tenantId, appId: meta.appId, tier: meta.tier },
        new Date((session.created ?? Math.floor(Date.now() / 1000)) * 1000),
      );
      if (!recorded) return { handled: true };
    } catch (e) {
      // Same absorption as syncSubscription: an unknown tenant/app must not
      // become a 500 that Stripe retries for days.
      if ((e as { code?: string })?.code !== 'P2003') throw e;
      return this.acknowledgeOrphan(session.id, meta, 'checkout_paid');
    }
    await this.audit.record('billing.purchase_completed', {
      tenantId: meta.tenantId,
      detail: { appId: meta.appId, plan: meta.tier ?? null, mode: 'payment' },
    });
    return { handled: true };
  }

  /** False when this purchase, or a later one, is already on the row: the same
   *  event delivered twice must not undo what an operator did in between. */
  private recordPurchase(
    meta: { tenantId: string; appId: string; tier?: string },
    purchasedAt: Date,
  ): Promise<boolean> {
    return this.locked(meta, async (db) => {
      const where = { tenantId_appId: { tenantId: meta.tenantId, appId: meta.appId } };
      const before = await db.appTenant.findUnique({ where });
      if (before?.purchasedAt && before.purchasedAt >= purchasedAt) return false;
      const bought = {
        status: 'ACTIVE' as const,
        purchasedAt,
        ...(meta.tier ? { plan: meta.tier } : {}),
      };
      await db.appTenant.upsert({
        where,
        create: { tenantId: meta.tenantId, appId: meta.appId, ...bought },
        update: { ...bought, graceUntil: null, trialEndsAt: null, stripeSubscriptionId: null },
      });
      return true;
    });
  }

  private graceDeadline(): Date {
    return new Date(Date.now() + config.stripe.graceDays * 86_400_000);
  }
}
