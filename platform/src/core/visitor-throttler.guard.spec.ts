// Evomedia.net EvoPlatform — https://github.com/evomedia-net/evo.platform
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

import { Controller, Ip, Module, Post } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import type { INestApplication } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { PrismaService } from './prisma.service';
import { VisitorThrottlerGuard } from './visitor-throttler.guard';

const LIMIT = 3;
const app = { clientId: 'app_demo', clientSecretHash: bcrypt.hashSync('right', 4) };
const findFirst = jest.fn(async ({ where }: { where: { clientId: string } }) =>
  where.clientId === app.clientId ? app : null,
);

@Controller()
class LoginController {
  @Post('login')
  login(@Ip() ip: string) {
    return { ip };
  }
}

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: LIMIT }])],
  controllers: [LoginController],
  providers: [
    { provide: PrismaService, useValue: { app: { findFirst } } },
    { provide: APP_GUARD, useClass: VisitorThrottlerGuard },
  ],
})
class TestModule {}

let server: INestApplication;
let base: string;

async function login(headers: Record<string, string> = {}, email = 'a@x.co') {
  const res = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ tenantSlug: 'acme', email }),
  });
  return { status: res.status, body: (await res.json()) as { ip?: string } };
}
const from = (ip: string, secret = 'right') => ({
  'x-client-id': app.clientId,
  'x-client-secret': secret,
  'x-visitor-ip': ip,
});

beforeEach(async () => {
  const module = await Test.createTestingModule({ imports: [TestModule] }).compile();
  server = module.createNestApplication({ logger: false });
  await server.listen(0, '127.0.0.1');
  base = await server.getUrl();
});
afterEach(() => server.close());

describe('VisitorThrottlerGuard', () => {
  it('gives each visitor of an app their own budget, and passes their address on', async () => {
    for (let i = 0; i < LIMIT; i++) await login(from('203.0.113.7'), `bad${i}@x.co`);
    expect((await login(from('203.0.113.7'), 'another@x.co')).status).toBe(429);
    const other = await login(from('203.0.113.8'), 'good@x.co');
    expect(other).toEqual({ status: 201, body: { ip: '203.0.113.8' } });
  });

  it('still bounds guesses at one account, whatever address the app names', async () => {
    for (let i = 0; i < LIMIT; i++) await login(from(`203.0.113.${i}`), 'victim@x.co');
    expect((await login(from('203.0.113.99'), 'Victim@x.co')).status).toBe(429);
  });

  it('ignores the header from a caller who is not a registered app', async () => {
    const forged = [
      { 'x-visitor-ip': '203.0.113.1' },
      from('203.0.113.2', 'wrong'),
      { ...from('203.0.113.3'), 'x-client-id': 'app_nobody' },
    ];
    for (const headers of forged) {
      const { body } = await login(headers);
      expect(body.ip).toContain('127.0.0.1');
    }
    // All three counted against the one real address.
    expect((await login(from('203.0.113.4', 'wrong'))).status).toBe(429);
  });

  it('ignores a value that is not an address', async () => {
    expect((await login(from('not-an-ip'))).body.ip).toContain('127.0.0.1');
  });

  it('stops checking secrets for an address that keeps getting them wrong', async () => {
    for (let i = 0; i < 12; i++) await login(from('203.0.113.5', `wrong${i}`));
    findFirst.mockClear();
    await login(from('203.0.113.5'));
    expect(findFirst).not.toHaveBeenCalled();
  });
});
