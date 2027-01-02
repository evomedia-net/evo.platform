// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import Stripe from 'stripe';
import { BillingService, portalConfigurationParams } from './billing.service';
import { config, stripeMode } from '../config';

const WEBHOOK_SECRET = 'whsec_test_secret';
// Real Stripe client (no network calls in these tests) so signature
// verification runs against Stripe's actual constructEvent implementation.
const realStripe = new Stripe('sk_test_dummy');

function signedEvent(event: object): { rawBody: Buffer; signature: string } {
  const payload = JSON.stringify(event);
  const signature = realStripe.webhooks.generateTestHeaderString({
    payload,
    secret: WEBHOOK_SECRET,
  });
  return { rawBody: Buffer.from(payload), signature };
}

const baseTenant = {
  id: 't1',
  slug: 'acme',
  name: 'Acme',
  stripeCustomerId: 'cus_1',
  deletedAt: null,
};

const baseAccess = {
  tenantId: 't1',
  appId: 'a1',
  status: 'ACTIVE',
  plan: 'free',
  trialEndsAt: null as Date | null,
  graceUntil: null as Date | null,
  stripeSubscriptionId: 'sub_1',
};

function makePrisma(access: Record<string, unknown> | null = { ...baseAccess }, prices = PRICES) {
  const prisma = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    $transaction: jest.fn(),
    appPrice: {
      findMany: jest.fn().mockResolvedValue(prices),
      findUnique: jest.fn(async ({ where }: { where: { stripePriceId: string } }) =>
        prices.find((p) => p.stripePriceId === where.stripePriceId) ?? null,
      ),
    },
    tenant: {
      findUnique: jest.fn().mockResolvedValue(baseTenant),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    appTenant: {
      findUnique: jest.fn().mockResolvedValue(access),
      findFirst: jest.fn().mockResolvedValue(access),
      create: jest.fn().mockResolvedValue({ ...baseAccess }),
      update: jest.fn(async (args: any) => ({ ...baseAccess, ...args.data })), // eslint-disable-line @typescript-eslint/no-explicit-any
      upsert: jest.fn().mockResolvedValue({ ...baseAccess }),
    },
  };
  prisma.$transaction.mockImplementation((fn: (db: unknown) => unknown) => fn(prisma));
  return prisma;
}

/** Stripe holding these subscriptions right now, whatever an event claims. */
const stripeWith = (...subs: { id: string; [k: string]: unknown }[]) => ({
  subscriptions: {
    retrieve: jest.fn(async (id: string) => {
      const found = subs.find((s) => s.id === id);
      if (!found) throw Object.assign(new Error('No such subscription'), { code: 'resource_missing' });
      return found;
    }),
  },
});
const PAIR = { tenantId: 't1', appId: 'a1' };

const audit = { record: jest.fn().mockResolvedValue(undefined) };
const app = { id: 'a1', clientId: 'app_demo', callbackUrls: ['https://app.test/cb'] };

// What the app sells. Rows, not a column: two tiers x two billing periods.
const PRICES = [
  { id: 'ap1', appId: 'a1', stripePriceId: 'price_app', tier: 'starter', unitAmount: 1000, currency: 'usd', interval: 'month', intervalCount: 1, livemode: false },
  { id: 'ap2', appId: 'a1', stripePriceId: 'price_pro_m', tier: 'pro', unitAmount: 5000, currency: 'usd', interval: 'month', intervalCount: 1, livemode: false },
  { id: 'ap3', appId: 'a1', stripePriceId: 'price_pro_y', tier: 'pro', unitAmount: 50000, currency: 'usd', interval: 'year', intervalCount: 1, livemode: false },
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const makeSvc = (prisma: any, stripe: any = realStripe) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  new BillingService(prisma, audit as any, stripe);

const asEvent = (type: string, object: object) => ({ type, data: { object } }) as unknown as Stripe.Event;

beforeEach(() => jest.clearAllMocks());

describe('webhook signature verification', () => {
  it('accepts a validly signed event', () => {
    const svc = makeSvc(makePrisma());
    const { rawBody, signature } = signedEvent({ id: 'evt_1', type: 'invoice.paid', data: { object: {} } });
    expect(svc.verifyAndParseEvent(rawBody, signature, WEBHOOK_SECRET).type).toBe('invoice.paid');
  });

  it('rejects a tampered payload', () => {
    const svc = makeSvc(makePrisma());
    const { signature } = signedEvent({ id: 'evt_1', type: 'invoice.paid', data: { object: {} } });
    expect(() =>
      svc.verifyAndParseEvent(Buffer.from('{"tampered":true}'), signature, WEBHOOK_SECRET),
    ).toThrow(BadRequestException);
  });

  it('rejects when the webhook secret is not configured', () => {
    const svc = makeSvc(makePrisma());
    const { rawBody, signature } = signedEvent({ id: 'evt_1', type: 'invoice.paid', data: { object: {} } });
    expect(() => svc.verifyAndParseEvent(rawBody, signature, undefined)).toThrow(
      ServiceUnavailableException,
    );
  });
});

describe('per-app event handling', () => {
  const DAY = 86_400_000;
  type Row = Record<string, unknown> | null;
  /** Deliver one event about sub_1 while Stripe holds `subs`. */
  async function deliver(type: string, row: Row, ...subs: { id: string; [k: string]: unknown }[]) {
    const prisma = makePrisma(row);
    const object = type.startsWith('invoice.')
      ? { subscription: 'sub_1' }
      : { id: 'sub_1', status: 'active', metadata: PAIR };
    const out = await makeSvc(prisma, stripeWith(...subs)).handleEvent(asEvent(type, object));
    const write = prisma.appTenant.update.mock.calls[0]?.[0] ?? prisma.appTenant.create.mock.calls[0]?.[0];
    return { out, prisma, data: write?.data };
  }
  const daysAway = (d: Date) => (d.getTime() - Date.now()) / DAY;

  it('a failed renewal marks the APP pair PAST_DUE with a ~7 day grace window', async () => {
    const { prisma, data } = await deliver('invoice.payment_failed', { ...baseAccess }, { id: 'sub_1', status: 'past_due' });
    expect(prisma.appTenant.update.mock.calls[0][0].where).toEqual({ tenantId_appId: PAIR });
    expect(data.status).toBe('PAST_DUE');
    expect(daysAway(data.graceUntil)).toBeCloseTo(7, 1);
    expect(audit.record).toHaveBeenCalledWith('billing.payment_failed', expect.anything());
  });

  it('resolves the subscription id from the newer invoice.parent shape too', async () => {
    const prisma = makePrisma();
    await makeSvc(prisma, stripeWith({ id: 'sub_1', status: 'past_due' })).handleEvent(
      asEvent('invoice.payment_failed', {
        parent: { subscription_details: { subscription: 'sub_1' } },
      }),
    );
    expect(prisma.appTenant.update).toHaveBeenCalled();
  });

  it('a repeat payment failure keeps the original grace deadline', async () => {
    const graceUntil = new Date('2026-07-25T00:00:00Z');
    const { data } = await deliver(
      'invoice.payment_failed',
      { ...baseAccess, status: 'PAST_DUE', graceUntil },
      { id: 'sub_1', status: 'past_due' },
    );
    expect(data.graceUntil).toBe(graceUntil);
  });

  it('a deadline left on a row in good standing is not reused', async () => {
    const { data } = await deliver(
      'invoice.payment_failed',
      { ...baseAccess, graceUntil: new Date(0) },
      { id: 'sub_1', status: 'past_due' },
    );
    expect(daysAway(data.graceUntil)).toBeCloseTo(7, 1);
  });

  it('invoice.paid lifts PAST_DUE back to ACTIVE', async () => {
    const { data } = await deliver(
      'invoice.paid',
      { ...baseAccess, status: 'PAST_DUE', graceUntil: new Date() },
      { id: 'sub_1', status: 'active' },
    );
    expect(data).toMatchObject({ status: 'ACTIVE', graceUntil: null });
    expect(audit.record).toHaveBeenCalledWith('billing.payment_recovered', expect.anything());
  });

  it.each([
    ['invoice.paid', 'active'],
    ['invoice.payment_failed', 'past_due'],
    ['customer.subscription.updated', 'past_due'],
    ['customer.subscription.deleted', 'canceled'],
  ])('%s leaves a suspended pair suspended', async (type, status) => {
    const { out, data } = await deliver(type, { ...baseAccess, status: 'SUSPENDED' }, { id: 'sub_1', status });
    expect(out.handled).toBe(true);
    expect(data).toBeUndefined();
  });

  it('maps the state Stripe holds onto the row, whatever the event said', async () => {
    for (const [stripeStatus, expected] of [
      ['active', 'ACTIVE'],
      ['trialing', 'ACTIVE'],
      ['past_due', 'PAST_DUE'],
      ['canceled', 'PAST_DUE'],
      ['unpaid', 'PAST_DUE'],
      ['paused', 'PAST_DUE'],
    ]) {
      // deliver() always sends an event that says "active".
      const { data } = await deliver('customer.subscription.updated', { ...baseAccess }, { id: 'sub_1', status: stripeStatus });
      expect(data).toMatchObject({ status: expected, stripeSubscriptionId: 'sub_1' });
    }
  });

  it('an ended subscription closes the window at once, and never reopens it', async () => {
    const ended = { id: 'sub_1', status: 'canceled' };
    const first = await deliver('customer.subscription.deleted', { ...baseAccess }, ended);
    expect(daysAway(first.data.graceUntil)).toBeCloseTo(0, 3);
    const open = { ...baseAccess, status: 'PAST_DUE', graceUntil: new Date(Date.now() + 5 * DAY) };
    expect(daysAway((await deliver('customer.subscription.deleted', open, ended)).data.graceUntil)).toBeCloseTo(0, 3);
    const closed = { ...open, graceUntil: new Date(5) };
    expect((await deliver('invoice.payment_failed', closed, ended)).data.graceUntil).toEqual(new Date(5));
  });

  it.each(['incomplete', 'incomplete_expired'])('%s leaves access alone', async (status) => {
    for (const row of [null, { ...baseAccess, status: 'TRIAL', stripeSubscriptionId: null }]) {
      const { data } = await deliver('customer.subscription.created', row, { id: 'sub_1', status });
      expect(data).toBeUndefined();
    }
  });

  it('a paid subscription for a pair with no row CREATES it — paying is enablement', async () => {
    const { data } = await deliver('customer.subscription.created', null, { id: 'sub_1', status: 'active' });
    expect(data).toMatchObject({ ...PAIR, status: 'ACTIVE', stripeSubscriptionId: 'sub_1' });
  });

  it('an ended subscription creates nothing where there is no row', async () => {
    const { data } = await deliver('customer.subscription.deleted', null, { id: 'sub_1', status: 'canceled' });
    expect(data).toBeUndefined();
  });

  it('a sync clears trialEndsAt — the subscription replaces the trial', async () => {
    const row = { ...baseAccess, status: 'TRIAL', trialEndsAt: new Date(), stripeSubscriptionId: null };
    const { data } = await deliver('customer.subscription.created', row, { id: 'sub_1', status: 'active' });
    expect(data.trialEndsAt).toBeNull();
  });

  it.each(['past_due', 'canceled', 'unpaid'])('%s from a replaced subscription is ignored', async (status) => {
    const row = { ...baseAccess, stripeSubscriptionId: 'sub_2' };
    const { out, data } = await deliver('customer.subscription.updated', row, { id: 'sub_1', status });
    expect(out.handled).toBe(true);
    expect(data).toBeUndefined();
  });

  it('a paid subscription takes over, unless a newer one is already paid for', async () => {
    const row = { ...baseAccess, stripeSubscriptionId: 'sub_2' };
    const mine = { id: 'sub_1', status: 'active', created: 20 };
    const type = 'customer.subscription.updated';
    expect((await deliver(type, row, mine, { id: 'sub_2', status: 'canceled', created: 30 })).data.stripeSubscriptionId).toBe('sub_1');
    expect((await deliver(type, row, mine, { id: 'sub_2', status: 'active', created: 10 })).data.stripeSubscriptionId).toBe('sub_1');
    expect((await deliver(type, row, mine, { id: 'sub_2', status: 'active', created: 30 })).data).toBeUndefined();
  });

  it('no subscription has a say once the app was bought outright', async () => {
    const row = { ...baseAccess, stripeSubscriptionId: null, purchasedAt: new Date() };
    for (const status of ['active', 'past_due', 'canceled']) {
      const { data } = await deliver('customer.subscription.updated', row, { id: 'sub_1', status });
      expect(data).toBeUndefined();
    }
  });

  it('reads Stripe only after the pair is locked', async () => {
    const prisma = makePrisma();
    const stripe = stripeWith({ id: 'sub_1', status: 'active' });
    await makeSvc(prisma, stripe).handleEvent(asEvent('customer.subscription.updated', { id: 'sub_1', metadata: PAIR }));
    expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      stripe.subscriptions.retrieve.mock.invocationCallOrder[0],
    );
  });

  it('a subscription this key cannot see is recorded, not applied', async () => {
    const { out, data } = await deliver('customer.subscription.updated', { ...baseAccess });
    expect(out.handled).toBe(false);
    expect(data).toBeUndefined();
    expect(audit.record).toHaveBeenCalledWith('billing.orphan_subscription', expect.anything());
  });

  it('a Stripe outage throws, so Stripe delivers the event again', async () => {
    const stripe = { subscriptions: { retrieve: jest.fn().mockRejectedValue(new Error('timeout')) } };
    await expect(
      makeSvc(makePrisma(), stripe).handleEvent(asEvent('customer.subscription.updated', { id: 'sub_1', metadata: PAIR })),
    ).rejects.toThrow('timeout');
  });

  it('acknowledges a subscription naming an unknown tenant instead of 500ing', async () => {
    // A 500 makes Stripe retry the same event for days and eventually disable
    // the endpoint - one orphan must never stop billing sync for everyone.
    const prisma = makePrisma(null);
    prisma.appTenant.create.mockRejectedValueOnce(Object.assign(new Error('FK violation'), { code: 'P2003' }));
    const meta = { tenantId: 'purged-tenant', appId: 'a1' };
    const out = await makeSvc(prisma, stripeWith({ id: 'sub_orphan', status: 'active' })).handleEvent(
      asEvent('customer.subscription.created', { id: 'sub_orphan', status: 'active', metadata: meta }),
    );
    expect(out.handled).toBe(false); // acknowledged (200), not applied
    expect(audit.record).toHaveBeenCalledWith('billing.orphan_subscription', {
      detail: { stripeSubscriptionId: 'sub_orphan', ...meta, stripeStatus: 'active' },
    });
  });

  it('a database failure that is NOT an orphan still throws - Stripe should retry those', async () => {
    const prisma = makePrisma(null);
    prisma.appTenant.create.mockRejectedValueOnce(new Error('connection reset'));
    await expect(
      makeSvc(prisma, stripeWith({ id: 'sub_1', status: 'active' })).handleEvent(
        asEvent('customer.subscription.created', { id: 'sub_1', metadata: PAIR }),
      ),
    ).rejects.toThrow('connection reset');
  });

  it('a paid one-time checkout activates the pair and stamps the tier', async () => {
    const prisma = makePrisma(null);
    const out = await makeSvc(prisma).handleEvent(
      asEvent('checkout.session.completed', {
        id: 'cs_1',
        mode: 'payment',
        payment_status: 'paid',
        metadata: { tenantId: 't1', appId: 'a1', tier: 'lifetime' },
      }),
    );
    expect(out.handled).toBe(true);
    const call = prisma.appTenant.upsert.mock.calls[0][0];
    expect(call.create).toMatchObject({ tenantId: 't1', appId: 'a1', status: 'ACTIVE', plan: 'lifetime' });
    // Re-purchase lifts grace/trial; it never leaves a paid pair suspended.
    expect(call.update).toMatchObject({
      status: 'ACTIVE',
      graceUntil: null,
      trialEndsAt: null,
      stripeSubscriptionId: null,
      purchasedAt: expect.any(Date),
    });
  });

  it.each([
    ['checkout.session.async_payment_succeeded', 'paid', true],
    ['checkout.session.completed', 'no_payment_required', true],
    ['checkout.session.completed', 'unpaid', false],
  ])('%s with payment_status %s grants: %s', async (type, payment_status, grants) => {
    const prisma = makePrisma(null);
    await makeSvc(prisma).handleEvent(asEvent(type, { id: 'cs_1', mode: 'payment', payment_status, metadata: PAIR }));
    expect(prisma.appTenant.upsert).toHaveBeenCalledTimes(grants ? 1 : 0);
  });

  it('the same purchase delivered twice does not undo a suspension', async () => {
    const prisma = makePrisma({ ...baseAccess, status: 'SUSPENDED', purchasedAt: new Date(50_000) });
    await makeSvc(prisma).handleEvent(
      asEvent('checkout.session.completed', { id: 'cs_1', created: 50, mode: 'payment', payment_status: 'paid', metadata: PAIR }),
    );
    expect(prisma.appTenant.upsert).not.toHaveBeenCalled();
  });

  it('an unpaid or subscription-mode checkout.session.completed is ignored', async () => {
    const prisma = makePrisma(null);
    const out = await makeSvc(prisma).handleEvent(
      asEvent('checkout.session.completed', {
        id: 'cs_2',
        mode: 'subscription',
        payment_status: 'paid',
        metadata: { tenantId: 't1', appId: 'a1' },
      }),
    );
    expect(out.handled).toBe(false);
    expect(prisma.appTenant.upsert).not.toHaveBeenCalled();
  });

  it('a one-time purchase for an unknown tenant is acknowledged, not 500ed', async () => {
    const prisma = makePrisma(null);
    prisma.appTenant.upsert.mockRejectedValueOnce(
      Object.assign(new Error('FK violation'), { code: 'P2003' }),
    );
    const out = await makeSvc(prisma).handleEvent(
      asEvent('checkout.session.completed', {
        id: 'cs_3',
        mode: 'payment',
        payment_status: 'paid',
        metadata: { tenantId: 'purged-tenant', appId: 'a1' },
      }),
    );
    expect(out.handled).toBe(false);
    expect(audit.record).toHaveBeenCalledWith(
      'billing.orphan_subscription',
      expect.objectContaining({ detail: expect.objectContaining({ tenantId: 'purged-tenant' }) }),
    );
  });

  it('ignores events that resolve to no known pair', async () => {
    const prisma = makePrisma(null);
    const out = await makeSvc(prisma).handleEvent(
      asEvent('customer.subscription.updated', { id: 'sub_ghost', status: 'active', metadata: {} }),
    );
    expect(out.handled).toBe(false);
    expect(prisma.appTenant.create).not.toHaveBeenCalled();
  });
});

describe('checkout', () => {
  const fakeStripe = () => ({
    // The workspace's earlier subscription has ended, so it may buy again.
    ...stripeWith({ id: 'sub_1', status: 'canceled' }),
    customers: { create: jest.fn().mockResolvedValue({ id: 'cus_new' }) },
    checkout: { sessions: { create: jest.fn().mockResolvedValue({ url: 'https://stripe.test/c' }) } },
    billingPortal: { sessions: { create: jest.fn().mockResolvedValue({ url: 'https://stripe.test/p' }) } },
  });

  const dto = {
    tenantId: 't1',
    successUrl: 'https://app.test/ok',
    cancelUrl: 'https://app.test/no',
  };

  it('selects a tier and billing period, and tags the subscription with both', async () => {
    const stripe = fakeStripe();
    const svc = makeSvc(makePrisma(), stripe);
    const out = await svc.checkout({ ...dto, tier: 'pro', interval: 'year' }, app);
    expect(out.url).toBe('https://stripe.test/c');
    const session = stripe.checkout.sessions.create.mock.calls[0][0];
    expect(session.mode).toBe('subscription');
    expect(session.line_items[0].price).toBe('price_pro_y');
    expect(session.subscription_data.metadata).toMatchObject({
      tenantId: 't1',
      appId: 'a1',
      tier: 'pro',
    });
  });

  it('the same tier at a different period is a different price', async () => {
    const stripe = fakeStripe();
    await makeSvc(makePrisma(), stripe).checkout({ ...dto, tier: 'pro' }, app);
    // No interval given → monthly, not the annual row.
    expect(stripe.checkout.sessions.create.mock.calls[0][0].line_items[0].price).toBe('price_pro_m');
  });

  it('refuses to guess when the app sells more than one price', async () => {
    const stripe = fakeStripe();
    await expect(makeSvc(makePrisma(), stripe).checkout(dto, app)).rejects.toThrow(/Specify tier/);
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('a single-price app needs no selector — there is nothing to choose', async () => {
    const stripe = fakeStripe();
    await makeSvc(makePrisma(undefined, [PRICES[0]]), stripe).checkout(dto, app);
    expect(stripe.checkout.sessions.create.mock.calls[0][0].line_items[0].price).toBe('price_app');
  });

  it('rejects a tier the app does not sell', async () => {
    const stripe = fakeStripe();
    await expect(
      makeSvc(makePrisma(), stripe).checkout({ ...dto, tier: 'enterprise' }, app),
    ).rejects.toThrow(/no "enterprise" price/);
  });

  it('a one-time price checks out in payment mode, with metadata on the session', async () => {
    const stripe = fakeStripe();
    const once = {
      ...PRICES[0],
      stripePriceId: 'price_lifetime',
      tier: 'lifetime',
      interval: 'once',
    };
    await makeSvc(makePrisma(undefined, [once]), stripe).checkout(dto, app);
    const session = stripe.checkout.sessions.create.mock.calls[0][0];
    // Subscription mode rejects a non-recurring price outright, so this is
    // not a preference — and payment mode has no subscription_data to carry
    // the routing metadata, hence it riding on the session.
    expect(session.mode).toBe('payment');
    expect(session.subscription_data).toBeUndefined();
    expect(session.metadata).toMatchObject({ tenantId: 't1', appId: 'a1', tier: 'lifetime' });
  });

  it('a tier with a trial passes it to Stripe', async () => {
    const stripe = fakeStripe();
    const trial = { ...PRICES[0], trialDays: 14 };
    await makeSvc(makePrisma({ ...baseAccess, stripeSubscriptionId: null }, [trial]), stripe).checkout(dto, app);
    expect(stripe.checkout.sessions.create.mock.calls[0][0].subscription_data.trial_period_days).toBe(14);
  });

  it("rejects a priceId that is not one of the app's registered prices", async () => {
    const stripe = fakeStripe();
    const svc = makeSvc(makePrisma(), stripe);
    await expect(svc.checkout({ ...dto, priceId: 'price_other_app' }, app)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('accepts any priceId the app does register', async () => {
    const stripe = fakeStripe();
    await makeSvc(makePrisma(), stripe).checkout({ ...dto, priceId: 'price_pro_y' }, app);
    expect(stripe.checkout.sessions.create.mock.calls[0][0].line_items[0].price).toBe('price_pro_y');
  });

  it('refuses checkout for a tenant the app has no relationship with', async () => {
    const stripe = fakeStripe();
    const svc = makeSvc(makePrisma(null), stripe);
    await expect(svc.checkout({ ...dto, tier: 'starter' }, app)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    // Refused before any Stripe call — no customer is created as a side effect.
    expect(stripe.customers.create).not.toHaveBeenCalled();
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('rejects redirect URLs whose origin is not a registered callback URL', async () => {
    const stripe = fakeStripe();
    const svc = makeSvc(makePrisma(), stripe);
    await expect(
      svc.checkout({ ...dto, tier: 'starter', successUrl: 'https://evil.test/ok' }, app),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.checkout({ ...dto, tier: 'starter', cancelUrl: 'https://evil.test/no' }, app),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it('an app with no registered callback URLs cannot mint redirects at all', async () => {
    const svc = makeSvc(makePrisma(), fakeStripe());
    await expect(
      svc.checkout({ ...dto, tier: 'starter' }, { ...app, callbackUrls: [] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('400s when the app sells nothing at all', async () => {
    const svc = makeSvc(makePrisma(undefined, []), fakeStripe());
    await expect(svc.checkout(dto, app)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('creates and stores a customer when the tenant has none', async () => {
    const stripe = fakeStripe();
    const prisma = makePrisma();
    prisma.tenant.findUnique.mockResolvedValue({ ...baseTenant, stripeCustomerId: null });
    await makeSvc(prisma, stripe).checkout({ ...dto, tier: 'starter' }, app);
    expect(stripe.customers.create).toHaveBeenCalled();
    expect(prisma.tenant.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 't1', stripeCustomerId: null },
      data: { stripeCustomerId: 'cus_new' },
    });
    expect(stripe.customers.create.mock.calls[0][1].idempotencyKey).toMatch(/^tenant-customer-t1-/);
  });

  it('two first checkouts at once share the customer that was stored', async () => {
    const stripe = fakeStripe();
    const prisma = makePrisma();
    prisma.tenant.findUnique
      .mockResolvedValueOnce({ ...baseTenant, stripeCustomerId: null })
      .mockResolvedValueOnce({ ...baseTenant, stripeCustomerId: 'cus_first' });
    prisma.tenant.updateMany.mockResolvedValue({ count: 0 });
    await makeSvc(prisma, stripe).checkout({ ...dto, tier: 'starter' }, app);
    expect(stripe.checkout.sessions.create.mock.calls[0][0].customer).toBe('cus_first');
  });

  describe('what a workspace may buy', () => {
    const buy = (access: Record<string, unknown>, price: Record<string, unknown>, status?: string) => {
      const stripe = { ...fakeStripe(), ...stripeWith(...(status ? [{ id: 'sub_1', status }] : [])) };
      const prisma = makePrisma({ ...baseAccess, ...access }, [{ ...PRICES[0], ...price }]);
      return { stripe, done: makeSvc(prisma, stripe).checkout(dto, app) };
    };

    it.each(['active', 'trialing', 'past_due'])('not a second subscription while one is %s', async (status) => {
      const { stripe, done } = buy({}, {}, status);
      await expect(done).rejects.toThrow(/billing portal/);
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('a new subscription once the old one has ended, without a second trial', async () => {
      const { stripe, done } = buy({}, { trialDays: 14 }, 'canceled');
      await done;
      expect(stripe.checkout.sessions.create.mock.calls[0][0].subscription_data).not.toHaveProperty('trial_period_days');
    });

    it('no second trial after the signup trial', async () => {
      const row = { status: 'TRIAL', trialEndsAt: new Date(), stripeSubscriptionId: null };
      const { stripe, done } = buy(row, { trialDays: 14 });
      await done;
      expect(stripe.checkout.sessions.create.mock.calls[0][0].subscription_data).not.toHaveProperty('trial_period_days');
    });

    it('nothing more once bought outright, except a different one-time tier', async () => {
      const row = { stripeSubscriptionId: null, purchasedAt: new Date(), plan: 'starter' };
      await expect(buy(row, {}).done).rejects.toThrow(/outright/);
      await expect(buy(row, { interval: 'once' }).done).rejects.toThrow(/outright/);
      await expect(buy(row, { interval: 'once', tier: 'plus' }).done).resolves.toBeDefined();
    });

    it('not a price that is no longer offered', async () => {
      await expect(buy({}, { sellable: false }, 'canceled').done).rejects.toThrow(/no longer offered/);
    });
  });

  it('reports billing unconfigured when no key and no client are present', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new BillingService(makePrisma() as any, audit as any);
    await expect(svc.checkout({ ...dto, tier: 'starter' }, app)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

// ── describePrice: the catalogue's only source of truth (#322) ──────────────
//
// It used to answer with a placeholder when Stripe was unconfigured — $0.00,
// usd, monthly, no product — so an operator could record an id ahead of the
// keys. AppsService persisted that as fact, nothing marked it, and nothing
// ever re-read it: three apps shipped a pricing table reading "$0.00 per
// month" for a $10 plan. Refusing is the whole fix.

describe('describePrice', () => {
  it('refuses rather than inventing facts when Stripe is unconfigured', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new BillingService(makePrisma() as any, audit as any);
    await expect(svc.describePrice('price_x')).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(svc.describePrice('price_x')).rejects.toThrow(/STRIPE_SECRET_KEY is unset/);
  });

  it('reports the amount, cadence and mode Stripe holds, product name included', async () => {
    const stripe = {
      prices: {
        retrieve: jest.fn().mockResolvedValue({
          id: 'price_x',
          active: true,
          unit_amount: 500,
          currency: 'usd',
          livemode: true,
          recurring: { interval: 'month', interval_count: 1 },
          product: { id: 'prod_x', name: 'EvoCivilCode' },
        }),
      },
    };
    const out = await makeSvc(makePrisma(), stripe).describePrice('price_x');
    expect(out).toEqual({
      stripeProductId: 'prod_x',
      productName: 'EvoCivilCode',
      unitAmount: 500,
      currency: 'usd',
      interval: 'month',
      intervalCount: 1,
      livemode: true,
    });
    expect(stripe.prices.retrieve).toHaveBeenCalledWith('price_x', { expand: ['product'] });
  });

  it('refuses an archived price, which would only fail at checkout', async () => {
    const stripe = {
      prices: { retrieve: jest.fn().mockResolvedValue({ id: 'price_x', active: false }) },
    };
    await expect(
      makeSvc(makePrisma(), stripe).describePrice('price_x'),
    ).rejects.toThrow(/archived/);
  });

  it('refuses an id Stripe does not know', async () => {
    const stripe = { prices: { retrieve: jest.fn().mockRejectedValue(new Error('no such price')) } };
    await expect(makeSvc(makePrisma(), stripe).describePrice('price_typo')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('portal', () => {
  const fakeStripe = () => ({
    customers: { create: jest.fn().mockResolvedValue({ id: 'cus_new' }) },
    billingPortal: {
      sessions: { create: jest.fn().mockResolvedValue({ url: 'https://stripe.test/p' }) },
      configurations: {
        create: jest.fn().mockResolvedValue({ id: 'bpc_new' }),
        update: jest.fn().mockResolvedValue({ id: 'bpc_stored' }),
      },
    },
  });
  // The app row the portal reads its stored configuration id from.
  const withApp = (stripePortalConfigId: string | null) => {
    const prisma = makePrisma();
    return Object.assign(prisma, {
      app: {
        findUnique: jest.fn().mockResolvedValue({ name: 'demo', displayName: 'Demo', stripePortalConfigId }),
        update: jest.fn().mockResolvedValue({}),
      },
    });
  };
  const open = (prisma: unknown, stripe: unknown) =>
    makeSvc(prisma, stripe).portal({ tenantId: 't1', returnUrl: 'https://app.test/billing' }, app);

  it('opens the portal for a tenant the app has a relationship with', async () => {
    const stripe = fakeStripe();
    const out = await open(withApp(null), stripe);
    expect(out.url).toBe('https://stripe.test/p');
  });

  // #366: with no configuration named, Stripe served the account default -
  // the donations page - to every app's customers.
  it("opens this app's own configuration, never the account default", async () => {
    const stripe = fakeStripe();
    await open(withApp(null), stripe);
    expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ configuration: 'bpc_new' }),
    );
  });

  it('creates the configuration the first time and stores its id on the app', async () => {
    const stripe = fakeStripe();
    const prisma = withApp(null);
    await open(prisma, stripe);
    expect(stripe.billingPortal.configurations.create).toHaveBeenCalledTimes(1);
    expect(prisma.app.update).toHaveBeenCalledWith({
      where: { id: 'a1' },
      data: { stripePortalConfigId: 'bpc_new' },
    });
  });

  it('rewrites the stored configuration from current prices instead of making another', async () => {
    const stripe = fakeStripe();
    const prisma = withApp('bpc_stored');
    await open(prisma, stripe);
    expect(stripe.billingPortal.configurations.update).toHaveBeenCalledWith(
      'bpc_stored',
      expect.objectContaining({ metadata: { evo_platform_app: 'a1' } }),
    );
    expect(stripe.billingPortal.configurations.create).not.toHaveBeenCalled();
    expect(prisma.app.update).not.toHaveBeenCalled();
    expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ configuration: 'bpc_stored' }),
    );
  });

  it('replaces a stored id Stripe no longer knows, as after moving from test keys to live', async () => {
    const stripe = fakeStripe();
    stripe.billingPortal.configurations.update.mockRejectedValue(
      Object.assign(new Error('No such configuration'), { code: 'resource_missing' }),
    );
    const prisma = withApp('bpc_test_mode');
    await open(prisma, stripe);
    expect(stripe.billingPortal.configurations.create).toHaveBeenCalledTimes(1);
    expect(prisma.app.update).toHaveBeenCalledWith({
      where: { id: 'a1' },
      data: { stripePortalConfigId: 'bpc_new' },
    });
  });

  it('surfaces any other Stripe failure rather than making a second configuration', async () => {
    const stripe = fakeStripe();
    stripe.billingPortal.configurations.update.mockRejectedValue(
      Object.assign(new Error('rate limited'), { code: 'rate_limit' }),
    );
    await expect(open(withApp('bpc_stored'), stripe)).rejects.toThrow('rate limited');
    expect(stripe.billingPortal.configurations.create).not.toHaveBeenCalled();
    expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
  });

  it("refuses the portal for another app's tenant — it exposes the whole customer", async () => {
    const stripe = fakeStripe();
    await expect(
      makeSvc(makePrisma(null), stripe).portal({ tenantId: 't1', returnUrl: 'https://app.test/b' }, app),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
  });

  it('rejects a returnUrl outside the registered callback origins', async () => {
    await expect(
      makeSvc(makePrisma(), fakeStripe()).portal(
        { tenantId: 't1', returnUrl: 'https://evil.test/b' },
        app,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('portalConfigurationParams', () => {
  const price = (stripePriceId: string, stripeProductId: string, interval = 'month') => ({
    stripePriceId,
    stripeProductId,
    interval,
  });
  const build = (prices: ReturnType<typeof price>[], extra: Record<string, string> = {}) =>
    portalConfigurationParams({ appId: 'a1', productName: 'DocketMail', prices, ...extra });

  it("offers every recurring price the app sells, grouped by product, and nothing else", () => {
    const out = build([
      price('p5m', 'prod_5'),
      price('p5h', 'prod_5'),
      price('p5y', 'prod_5', 'year'),
      price('p10m', 'prod_10'),
    ]);
    expect(out.features.subscription_update).toEqual({
      enabled: true,
      default_allowed_updates: ['price'],
      products: [
        { product: 'prod_5', prices: ['p5m', 'p5h', 'p5y'] },
        { product: 'prod_10', prices: ['p10m'] },
      ],
      proration_behavior: 'create_prorations',
    });
  });

  it('leaves one-time prices out: there is no subscription to switch', () => {
    const out = build([price('pm', 'prod_a'), price('ponce', 'prod_b', 'once')]);
    expect(out.features.subscription_update?.products).toEqual([{ product: 'prod_a', prices: ['pm'] }]);
  });

  it('switches plan changes off when the app sells nothing recurring', () => {
    expect(build([]).features.subscription_update).toEqual({ enabled: false });
  });

  // Exactly what the donations default had switched off (#366).
  it('lets the customer update their details and cancels at period end', () => {
    const f = build([price('pm', 'prod_a')]).features;
    expect(f.customer_update).toEqual({ enabled: true, allowed_updates: ['name', 'email', 'address', 'tax_id'] });
    expect(f.subscription_cancel).toEqual({ enabled: true, mode: 'at_period_end' });
    expect(f.invoice_history).toEqual({ enabled: true });
    expect(f.payment_method_update).toEqual({ enabled: true });
  });

  it('names the product in the headline, within the 60 characters Stripe allows', () => {
    expect(build([]).business_profile?.headline).toBe('DocketMail: plans, payment methods and invoices.');
    const long = portalConfigurationParams({ appId: 'a1', productName: 'A'.repeat(70), prices: [] });
    expect((long.business_profile?.headline ?? '').length).toBeLessThanOrEqual(60);
  });

  it('links the terms and privacy pages only when they are configured', () => {
    expect(build([]).business_profile).not.toHaveProperty('terms_of_service_url');
    expect(build([]).business_profile).not.toHaveProperty('privacy_policy_url');
    const linked = build([], { termsUrl: 'https://x.test/terms', privacyUrl: 'https://x.test/privacy' });
    expect(linked.business_profile).toMatchObject({
      terms_of_service_url: 'https://x.test/terms',
      privacy_policy_url: 'https://x.test/privacy',
    });
  });

  it('tags the configuration with the app it belongs to', () => {
    expect(build([]).metadata).toEqual({ evo_platform_app: 'a1' });
    expect(build([]).name).toBe('DocketMail (evo.platform)');
  });
});

describe('entitlement', () => {
  const DAY = 86_400_000;
  // No Stripe client on purpose: entitlement must answer before billing is
  // configured — apps render trial banners long before anyone can pay.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svcFor = (access: Record<string, unknown> | null) =>
    new BillingService(makePrisma(access) as any, audit as any, null as unknown as Stripe);

  it('answers enabled:false with all-null fields when there is no relationship', async () => {
    const out = await svcFor(null).entitlement('t1', app);
    expect(out).toEqual({
      enabled: false,
      status: null,
      plan: null,
      trialEndsAt: null,
      graceUntil: null,
      daysLeft: null,
    });
  });

  it('an ACTIVE pair is enabled with no countdown', async () => {
    const out = await svcFor({ ...baseAccess }).entitlement('t1', app);
    expect(out).toMatchObject({ enabled: true, status: 'ACTIVE', plan: 'free', daysLeft: null });
  });

  it('a live TRIAL counts down the days to trialEndsAt', async () => {
    const ends = new Date(Date.now() + 5 * DAY + 60_000);
    const out = await svcFor({ ...baseAccess, status: 'TRIAL', trialEndsAt: ends }).entitlement(
      't1',
      app,
    );
    expect(out.enabled).toBe(true);
    expect(out.daysLeft).toBe(6); // partial days round UP: "6 days left", not 5.001
  });

  it('an expired TRIAL is disabled — matching the login gate', async () => {
    const out = await svcFor({
      ...baseAccess,
      status: 'TRIAL',
      trialEndsAt: new Date(Date.now() - DAY),
    }).entitlement('t1', app);
    expect(out).toMatchObject({ enabled: false, status: 'TRIAL', daysLeft: 0 });
  });

  it('PAST_DUE inside the grace window stays enabled and counts down', async () => {
    const out = await svcFor({
      ...baseAccess,
      status: 'PAST_DUE',
      graceUntil: new Date(Date.now() + 3 * DAY + 60_000),
    }).entitlement('t1', app);
    expect(out.enabled).toBe(true);
    expect(out.daysLeft).toBe(4);
  });

  it('PAST_DUE past the grace window is disabled', async () => {
    const out = await svcFor({
      ...baseAccess,
      status: 'PAST_DUE',
      graceUntil: new Date(Date.now() - DAY),
    }).entitlement('t1', app);
    expect(out).toMatchObject({ enabled: false, daysLeft: 0 });
  });

  it('SUSPENDED is disabled regardless of any deadline', async () => {
    const out = await svcFor({ ...baseAccess, status: 'SUSPENDED' }).entitlement('t1', app);
    expect(out).toMatchObject({ enabled: false, status: 'SUSPENDED' });
  });

  it.each([
    ['suspended', { status: 'SUSPENDED' }],
    ['deleted', { deletedAt: new Date() }],
    ['past its own grace window', { status: 'PAST_DUE', graceUntil: new Date(0) }],
  ])('a workspace that is %s is disabled, as it is at sign-in', async (_name, tenant) => {
    const prisma = makePrisma();
    prisma.tenant.findUnique.mockResolvedValue({ ...baseTenant, ...tenant });
    const out = await makeSvc(prisma).entitlement('t1', app);
    expect(out).toMatchObject({ enabled: false, status: 'ACTIVE' });
  });
});


// ── Stripe test vs live ──────────────────────────────────────────────────
//
// Going live is not one switch: the keys move first, and every price has to be
// re-registered in the other mode because a test price and a live price are
// different objects with different ids. The window between those two steps is
// where a deployment holds prices from the mode it is no longer in — and the
// only thing worse than checkout failing there is checkout succeeding.

describe('stripeMode', () => {
  it('reads the mode from the key prefix, so the two cannot disagree', () => {
    expect(stripeMode('sk_test_abc')).toBe('test');
    expect(stripeMode('rk_test_abc')).toBe('test');
    expect(stripeMode('sk_live_abc')).toBe('live');
    expect(stripeMode('rk_live_abc')).toBe('live');
  });

  it('reports unset for a missing or unrecognised key rather than guessing', () => {
    expect(stripeMode(undefined)).toBe('unset');
    expect(stripeMode('')).toBe('unset');
    expect(stripeMode('   ')).toBe('unset');
    expect(stripeMode('pk_test_abc')).toBe('unset'); // publishable key, not a secret
  });
});

describe('price mode', () => {
  const original = config.stripe.mode;
  afterEach(() => {
    (config.stripe as { mode: string }).mode = original;
  });
  const setMode = (m: 'test' | 'live' | 'unset') => {
    (config.stripe as { mode: string }).mode = m;
  };

  it('refuses a test price while running live keys, and says which way round', async () => {
    setMode('live');
    const prisma = makePrisma();
    await expect(
      makeSvc(prisma).checkout(
        { priceId: 'price_app', successUrl: 'https://a.test/ok', cancelUrl: 'https://a.test/no' } as never,
        { id: 'a1', clientId: 'c1', name: 'App' } as never,
      ),
    ).rejects.toThrow(/is a test price.*running live keys/s);
  });

  it('refuses a live price while running test keys', async () => {
    setMode('test');
    const live = [{ ...PRICES[0], livemode: true }];
    const prisma = makePrisma({ ...baseAccess }, live);
    await expect(
      makeSvc(prisma).checkout(
        { priceId: 'price_app', successUrl: 'https://a.test/ok', cancelUrl: 'https://a.test/no' } as never,
        { id: 'a1', clientId: 'c1', name: 'App' } as never,
      ),
    ).rejects.toThrow(/is a live price.*running test keys/s);
  });

  // Selecting by tier must be gated too: an app that says "pro, yearly" and
  // never holds a Stripe id is the route this platform recommends.
  it('refuses a cross-mode price selected by tier, not just by id', async () => {
    setMode('live');
    const prisma = makePrisma();
    await expect(
      makeSvc(prisma).checkout(
        { tier: 'pro', interval: 'year', successUrl: 'https://a.test/ok', cancelUrl: 'https://a.test/no' } as never,
        { id: 'a1', clientId: 'c1', name: 'App' } as never,
      ),
    ).rejects.toThrow(/live keys/);
  });

  it('sells the price of the running mode when a tier is registered in both', async () => {
    setMode('live');
    const stripe = { checkout: { sessions: { create: jest.fn().mockResolvedValue({ url: 'u' }) } } };
    const both = [PRICES[0], { ...PRICES[0], stripePriceId: 'price_live', livemode: true }];
    const prisma = makePrisma({ ...baseAccess, stripeSubscriptionId: null }, both);
    for (const pick of [{ tier: 'starter' }, {}]) {
      await makeSvc(prisma, stripe).checkout(
        { tenantId: 't1', ...pick, successUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/no' } as never,
        app,
      );
      expect(stripe.checkout.sessions.create.mock.lastCall[0].line_items[0].price).toBe('price_live');
    }
  });

  it('lists only the prices sellable in the current mode', async () => {
    setMode('live');
    const prisma = makePrisma();
    await makeSvc(prisma).listPrices('a1');
    expect(prisma.appPrice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ livemode: true }) }),
    );
  });

  // An operator registering prices before the key arrives should still see
  // them, and billing already refuses separately when there is no key.
  it('filters nothing when no key is configured', async () => {
    setMode('unset');
    const prisma = makePrisma();
    await makeSvc(prisma).listPrices('a1');
    const where = prisma.appPrice.findMany.mock.calls[0][0].where;
    expect(where).not.toHaveProperty('livemode');
  });
});
