import { createAuth, upsertOwner } from '@reb/auth';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '@reb/db/testing';
import { seed } from '@reb/db/seed-runner';
import { createFirm, inviteUser, redeemAccessLink } from '@reb/firms';
import type { PgBoss } from '@reb/queue';
import { createLogger } from '@reb/runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';

const PUBLIC_URL = 'http://localhost:4173';
const PASSWORD = 'a long enough password';

// FIRM_DASHBOARD=off hides the firm side without touching its data: a firm and
// its user are created first (while the switch is irrelevant, straight in the
// database), then the same database is served with the switch off and on.
describe.skipIf(!testDatabaseUrl)('FIRM_DASHBOARD switch (real Postgres, real Better Auth)', () => {
  let testDb: TestDatabase;
  let ip = 0;
  const build = (firmDashboard: boolean, copy: { staging?: boolean; version?: string } = {}) =>
    buildApp({
      logger: createLogger('api', 'silent'),
      database: testDb.database,
      admin: {
        auth: createAuth(testDb.database.db, {
          secret: 'w'.repeat(32),
          baseUrl: PUBLIC_URL,
          firmDashboard,
          staging: copy.staging ?? false,
        }),
        boss: {} as PgBoss,
        mediaDir: '.',
        publicUrl: PUBLIC_URL,
        usdEgpRateFallback: 50,
        firmDashboard,
        ...copy,
      },
    });
  const call = (
    app: ReturnType<typeof build>,
    cookie: string | null,
    method: string,
    url: string,
    payload?: unknown,
  ) =>
    app.inject({
      method: method as 'GET',
      url,
      headers: {
        origin: PUBLIC_URL,
        'x-forwarded-for': `10.7.${ip++ % 250}.1`,
        ...(cookie ? { cookie } : {}),
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      payload: payload === undefined ? undefined : JSON.stringify(payload),
    });
  const signIn = async (app: ReturnType<typeof build>, email: string) => {
    const r = await call(app, null, 'POST', '/api/auth/sign-in/email', {
      email,
      password: PASSWORD,
    });
    return {
      status: r.statusCode,
      body: r.body,
      cookie: String(r.headers['set-cookie']).split(';')[0] ?? '',
    };
  };

  beforeAll(async () => {
    testDb = await createTestDatabase(testDatabaseUrl ?? '');
    const { db } = testDb.database;
    await seed(db);
    const owner = await upsertOwner(db, {
      name: 'Hassan',
      email: 'owner@example.com',
      password: PASSWORD,
    });
    // A second owner-level account (the friend) works the same as the first.
    await upsertOwner(db, { name: 'Friend', email: 'friend@example.com', password: PASSWORD });
    const actor = { userId: owner.id, role: 'owner' as const, firmId: null };
    const firmId = await createFirm(db, actor, { name: 'Alpha Realty' });
    const invited = await inviteUser(db, actor, firmId, {
      name: 'Alpha Admin',
      email: 'admin@alpha.example',
      role: 'firm_admin',
    });
    await redeemAccessLink(db, invited.token, PASSWORD);
  });
  afterAll(async () => {
    await testDb.drop();
  });

  it('off: firm routes answer 404, owner routes keep working, /me still works', async () => {
    const app = build(false);
    await app.ready();
    const owner = await signIn(app, 'owner@example.com');
    expect(owner.status).toBe(200);
    expect((await call(app, null, 'GET', '/api/config')).json()).toEqual({
      firmDashboard: false,
      staging: false,
      version: null,
    });
    for (const [method, url] of [
      ['GET', '/api/app/saved-searches'],
      ['GET', '/api/app/team'],
      ['GET', '/api/app/usage'],
      ['POST', '/api/app/listings/1/notes'],
      ['GET', '/api/admin/firms'],
      ['POST', '/api/admin/firms'],
      ['POST', '/api/admin/firms/1/invitations'],
      ['PATCH', '/api/admin/users/00000000-0000-4000-8000-000000000000'],
      ['POST', '/api/links/info'],
    ] as const)
      expect((await call(app, owner.cookie, method, url, {})).statusCode, `${method} ${url}`).toBe(
        404,
      );
    expect((await call(app, owner.cookie, 'GET', '/api/app/me')).json()).toMatchObject({
      role: 'owner',
    });
    // The owner keeps the listing browser (search, options, detail) with the switch off.
    expect((await call(app, owner.cookie, 'GET', '/api/app/options')).statusCode).toBe(200);
    const search = await call(app, owner.cookie, 'GET', '/api/app/listings?page=1&pageSize=5');
    expect(search.statusCode, search.body).toBe(200);
    expect((await call(app, owner.cookie, 'GET', '/api/app/listings/999999')).statusCode).toBe(404);
    expect((await call(app, owner.cookie, 'GET', '/api/admin/stats?days=14')).statusCode).toBe(200);
    expect((await call(app, owner.cookie, 'GET', '/api/admin/settings')).statusCode).toBe(200);
    // The second admin signs in exactly like the first.
    expect((await signIn(app, 'friend@example.com')).status).toBe(200);
    await app.close();
  });

  it('off: a firm user cannot sign in, and a session from before is refused', async () => {
    const on = build(true);
    await on.ready();
    const before = await signIn(on, 'admin@alpha.example');
    expect(before.status).toBe(200);
    expect((await call(on, before.cookie, 'GET', '/api/app/me')).statusCode).toBe(200);
    await on.close();

    const off = build(false);
    await off.ready();
    const refused = await signIn(off, 'admin@alpha.example');
    expect(refused.status).toBe(403);
    expect(refused.body).toContain('firm_dashboard_off');
    // The old session is refused, and ended: the next try has no session at all.
    expect((await call(off, before.cookie, 'GET', '/api/app/listings')).statusCode).toBe(403);
    expect((await call(off, before.cookie, 'GET', '/api/app/me')).statusCode).toBe(401);
    await off.close();
    // Even with the switch back on, the revoked session does not work.
    const on2 = build(true);
    await on2.ready();
    expect((await call(on2, before.cookie, 'GET', '/api/app/me')).statusCode).toBe(401);
    await on2.close();
  });

  it('staging: says so, shows its version, and has its own login cookie', async () => {
    const live = build(false);
    const staging = build(false, { staging: true, version: 'abc1234' });
    await Promise.all([live.ready(), staging.ready()]);
    expect((await call(staging, null, 'GET', '/api/config')).json()).toEqual({
      firmDashboard: false,
      staging: true,
      version: 'abc1234',
    });
    // Browsers send the cookies of one port to every port of the same address,
    // so each copy must keep to its own.
    const onLive = await signIn(live, 'owner@example.com');
    const onStaging = await signIn(staging, 'owner@example.com');
    const name = (cookie: string) => cookie.split('=')[0];
    expect(name(onStaging.cookie)).not.toBe(name(onLive.cookie));
    const both = `${onLive.cookie}; ${onStaging.cookie}`;
    expect((await call(live, both, 'GET', '/api/admin/me')).statusCode).toBe(200);
    expect((await call(staging, both, 'GET', '/api/admin/me')).statusCode).toBe(200);
    expect((await call(staging, onLive.cookie, 'GET', '/api/admin/me')).statusCode).toBe(401);
    await Promise.all([live.close(), staging.close()]);
  });

  it('on: the firm routes are there, and the firm data was never touched', async () => {
    const app = build(true);
    await app.ready();
    expect((await call(app, null, 'GET', '/api/config')).json()).toEqual({
      firmDashboard: true,
      staging: false,
      version: null,
    });
    const owner = await signIn(app, 'owner@example.com');
    const firms = await call(app, owner.cookie, 'GET', '/api/admin/firms');
    expect(firms.statusCode).toBe(200);
    expect(JSON.stringify(firms.json())).toContain('Alpha Realty');
    expect((await call(app, owner.cookie, 'GET', '/api/app/options')).statusCode).toBe(200);
    expect((await signIn(app, 'admin@alpha.example')).status).toBe(200);
    await app.close();
  });
});
