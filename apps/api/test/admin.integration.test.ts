import { createAuth, upsertOwner } from '@reb/auth';
import {
  auditLog,
  cities,
  duplicateCandidates,
  firms,
  mediaFiles,
  messages,
  projects,
  reviewCorrections,
  unitPrices,
  units,
  unitSources,
  waGroups,
  users,
} from '@reb/db';
import { seed } from '@reb/db/seed-runner';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '@reb/db/testing';
import { startQueue, type PgBoss } from '@reb/queue';
import { createLogger } from '@reb/runtime';
import { eq } from 'drizzle-orm';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { failedJobs } from '@reb/admin';
import { sweepDuplicates } from '@reb/pipeline';
import { buildApp } from '../src/app.ts';

const PUBLIC_URL = 'http://localhost:4173';

describe.skipIf(!testDatabaseUrl)('admin API (real Postgres, real Better Auth)', () => {
  let testDb: TestDatabase;
  let app: ReturnType<typeof buildApp>;
  let mediaDir: string;
  let cookie = '';
  const retried: string[] = [];
  const sent: { queue: string; data: unknown }[] = [];

  const as = (c: string) => ({ cookie: c, origin: PUBLIC_URL });
  const signIn = (email: string, password: string, ip = '10.1.1.1') =>
    app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: { 'content-type': 'application/json', origin: PUBLIC_URL, 'x-forwarded-for': ip },
      payload: { email, password },
    });

  beforeAll(async () => {
    testDb = await createTestDatabase(testDatabaseUrl ?? '');
    await seed(testDb.database.db);
    mediaDir = await mkdtemp(join(tmpdir(), 'reb-media-'));
    await upsertOwner(testDb.database.db, {
      name: 'Hassan',
      email: 'owner@example.com',
      password: 'correct horse battery',
    });
    app = buildApp({
      logger: createLogger('api', 'silent'),
      database: testDb.database,
      admin: {
        auth: createAuth(testDb.database.db, {
          secret: 'y'.repeat(32),
          baseUrl: PUBLIC_URL,
          firmDashboard: true,
        }),
        boss: {
          retry: (queue: string, id: string) => retried.push(`${queue}/${id}`),
          send: (queue: string, data: unknown) => {
            sent.push({ queue, data });
            return Promise.resolve('job-id');
          },
        } as unknown as PgBoss,
        mediaDir,
        publicUrl: PUBLIC_URL,
        usdEgpRateFallback: undefined,
        firmDashboard: true,
      },
    });
    await app.ready();
    const response = await signIn('owner@example.com', 'correct horse battery');
    expect(response.statusCode).toBe(200);
    cookie = String(response.headers['set-cookie']).split(';')[0] ?? '';
  });
  afterAll(async () => {
    await app.close();
    await testDb.drop();
    await rm(mediaDir, { recursive: true, force: true });
  });

  it('refuses every admin route without a signed-in owner', async () => {
    for (const url of [
      '/api/admin/me',
      '/api/admin/review',
      '/api/admin/groups',
      '/api/admin/media/1',
      '/api/admin/export.xlsx',
      '/api/admin/export.csv',
      '/api/admin/export-plans.csv',
      '/api/admin/export.json',
      '/api/admin/english-names',
      '/api/admin/test-messages',
      '/api/admin/duplicates',
    ]) {
      expect((await app.inject({ url })).statusCode, url).toBe(401);
    }
    expect(
      (
        await app.inject({
          url: '/api/admin/me',
          headers: { cookie: 'better-auth.session_token=forged' },
        })
      ).statusCode,
    ).toBe(401);
  });

  it('refuses a signed-in user who is not the owner', async () => {
    const { id } = await upsertOwner(testDb.database.db, {
      name: 'Agent',
      email: 'agent@example.com',
      password: 'agent password 1',
    });
    const [firm] = await testDb.database.db.insert(firms).values({ name: 'Some Firm' }).returning();
    await testDb.database.db
      .update(users)
      .set({ role: 'agent', firmId: firm?.id ?? null })
      .where(eq(users.id, id));
    const response = await signIn('agent@example.com', 'agent password 1', '10.1.1.2');
    const agentCookie = String(response.headers['set-cookie']).split(';')[0] ?? '';
    expect(
      (await app.inject({ url: '/api/admin/me', headers: { cookie: agentCookie } })).statusCode,
    ).toBe(403);
  });

  it('records sign-ins, failed ones included, in the audit log', async () => {
    expect((await signIn('owner@example.com', 'not the password', '10.1.1.3')).statusCode).toBe(
      401,
    );
    const rows = await testDb.database.db.select().from(auditLog);
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['login', 'login_failed']));
    const failed = rows.find((r) => r.action === 'login_failed');
    expect(failed?.details).toMatchObject({ email: 'owner@example.com' });
    expect(JSON.stringify(rows)).not.toContain('not the password');
  });

  it('limits password guessing', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++)
      statuses.push(
        (await signIn('owner@example.com', `guess number ${i}`, '10.9.9.9')).statusCode,
      );
    expect(statuses).toContain(429);
  });

  it('a forged X-Forwarded-For does not get around the limit', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      statuses.push(
        (await signIn('owner@example.com', `guess ${i}`, `1.2.3.${i}, 10.8.8.8`)).statusCode,
      );
    }
    expect(statuses).toContain(429);
  });

  it('returns the signed-in owner', async () => {
    const response = await app.inject({ url: '/api/admin/me', headers: as(cookie) });
    expect(response.json()).toMatchObject({ email: 'owner@example.com', role: 'owner' });
  });

  it('refuses changes sent from another site', async () => {
    const response = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings/usd-egp-rate',
      headers: { cookie, origin: 'https://evil.example' },
      payload: { value: 1 },
    });
    expect(response.statusCode).toBe(403);
  });

  it('acceptance: choose groups to watch from the browser', async () => {
    const [group] = await testDb.database.db
      .insert(waGroups)
      .values({ jid: 'x@g.us', name: 'New Cairo Brokers' })
      .returning();
    const list = await app.inject({ url: '/api/admin/groups', headers: as(cookie) });
    expect(list.json()).toEqual([
      expect.objectContaining({ id: group?.id, watched: false, messages: 0 }),
    ]);
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/admin/groups/${String(group?.id)}`,
      headers: as(cookie),
      payload: { watched: true, sourceType: 'broker' },
    });
    expect(patched.json()).toMatchObject({ watched: true, sourceType: 'broker' });
    const bad = await app.inject({
      method: 'PATCH',
      url: '/api/admin/groups/1',
      headers: as(cookie),
      payload: { jid: 'other' },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('acceptance: review a flagged unit, see its flyer, correct and approve it', async () => {
    const { db } = testDb.database;
    const [group] = await db.select().from(waGroups);
    const [message] = await db
      .insert(messages)
      .values({
        groupId: group?.id ?? 0,
        waMessageId: 'M1',
        senderHash: 'h',
        sentAt: new Date(),
        text: 'Mivida flyer',
        status: 'processed',
        mediaType: 'image',
      })
      .returning();
    await mkdir(join(mediaDir, 'ab'), { recursive: true });
    await writeFile(join(mediaDir, 'ab', 'flyer.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    const [media] = await db
      .insert(mediaFiles)
      .values({
        messageId: message?.id ?? 0,
        kind: 'image',
        mimeType: 'image/jpeg',
        path: 'ab/flyer.jpg',
        status: 'downloaded',
        mediaRef: {},
      })
      .returning();
    const [unit] = await db
      .insert(units)
      .values({
        unitType: 'Apartment',
        bedrooms: 2,
        confidence: 0.5,
        needsReview: true,
        reviewReasons: ['project name unclear'],
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
      })
      .returning();
    await db
      .insert(unitSources)
      .values({ unitId: unit?.id ?? 0, messageId: message?.id ?? 0, role: 'listing' });

    const queue = (await app.inject({ url: '/api/admin/review', headers: as(cookie) })).json<{
      items: { unit: { id: number }; sources: { media: { id: number } }[] }[];
      remaining: number;
    }>();
    expect(queue.remaining).toBe(1);
    expect(queue.items[0]?.sources[0]?.media.id).toBe(media?.id);

    const image = await app.inject({
      url: `/api/admin/media/${String(media?.id)}`,
      headers: as(cookie),
    });
    expect(image.statusCode).toBe(200);
    expect(image.headers['content-type']).toBe('image/jpeg');
    expect(image.rawPayload).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));

    const invalid = await app.inject({
      method: 'POST',
      url: `/api/admin/units/${String(unit?.id)}/review`,
      headers: as(cookie),
      payload: { action: 'save', changes: { bedrooms: -3 } },
    });
    expect(invalid.statusCode).toBe(400);

    const approved = await app.inject({
      method: 'POST',
      url: `/api/admin/units/${String(unit?.id)}/review`,
      headers: as(cookie),
      payload: { action: 'approve', changes: { bedrooms: 3 } },
    });
    expect(approved.json()).toMatchObject({ bedrooms: 3, needsReview: false });
    const audits = await db.select().from(auditLog).where(eq(auditLog.action, 'unit.approve'));
    expect(audits[0]?.target).toBe(`unit:${String(unit?.id)}`);
    expect(
      (await app.inject({ url: '/api/admin/units/999999', headers: as(cookie) })).statusCode,
    ).toBe(404);
  });

  it('review can approve the other listings from the same message too', async () => {
    const { db } = testDb.database;
    const [group] = await db.select().from(waGroups);
    const [message] = await db
      .insert(messages)
      .values({
        groupId: group?.id ?? 0,
        waMessageId: 'M-list',
        senderHash: 'h',
        sentAt: new Date(),
        text: 'Price list',
        status: 'processed',
      })
      .returning();
    const made = await db
      .insert(units)
      .values(
        [150, 175].map((minArea) => ({
          unitType: 'Apartment' as const,
          minArea,
          confidence: 0.5,
          needsReview: true,
          reviewReasons: ['No price'],
          firstSeenAt: new Date(),
          lastSeenAt: new Date(),
        })),
      )
      .returning();
    for (const unit of made) {
      await db
        .insert(unitSources)
        .values({ unitId: unit.id, messageId: message?.id ?? 0, role: 'listing' });
    }
    const url = `/api/admin/units/${String(made[0]?.id)}/review`;
    const view = await app.inject({
      url: `/api/admin/units/${String(made[0]?.id)}`,
      headers: as(cookie),
    });
    expect(view.json()).toMatchObject({ siblings: { count: 1 } });

    const invalid = await app.inject({
      method: 'POST',
      url,
      headers: as(cookie),
      payload: { action: 'approve', siblings: { apply: 'yes' } },
    });
    expect(invalid.statusCode).toBe(400);

    const approved = await app.inject({
      method: 'POST',
      url,
      headers: as(cookie),
      payload: { action: 'approve', siblings: { apply: true, approve: true } },
    });
    expect(approved.json()).toMatchObject({ needsReview: false, siblings: 1 });
    const [other] = await db
      .select()
      .from(units)
      .where(eq(units.id, made[1]?.id ?? 0));
    expect(other?.needsReview).toBe(false);
  });

  it('never serves files outside the media folder', async () => {
    const { db } = testDb.database;
    const [message] = await db.select().from(messages);
    await db.delete(mediaFiles);
    const [evil] = await db
      .insert(mediaFiles)
      .values({
        messageId: message?.id ?? 0,
        kind: 'document',
        path: '../../etc/passwd',
        status: 'downloaded',
        mediaRef: {},
      })
      .returning();
    expect(
      (await app.inject({ url: `/api/admin/media/${String(evil?.id)}`, headers: as(cookie) }))
        .statusCode,
    ).toBe(404);
  });

  it('manages spellings and refuses a project without developer and city', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/entities/developer',
      headers: as(cookie),
      payload: { nameEn: 'Acme Developments', nameAr: 'أكمي' },
    });
    expect(created.statusCode).toBe(201);
    const { id, recheck } = created.json<{ id: number; recheck: unknown }>();
    // Every change to names re-checks the waiting units and says how many it fixed.
    expect(recheck).toMatchObject({ cleared: 0 });
    const alias = await app.inject({
      method: 'POST',
      url: `/api/admin/entities/developer/${String(id)}/aliases`,
      headers: as(cookie),
      payload: { alias: 'Akmi' },
    });
    expect(alias.json()).toMatchObject({ added: true, recheck: { cleared: 0 } });
    const list = (
      await app.inject({ url: '/api/admin/entities/developer?search=Acme', headers: as(cookie) })
    ).json<{ aliases: { alias: string }[] }[]>();
    expect(list[0]?.aliases.map((a) => a.alias)).toContain('Akmi');
    const project = await app.inject({
      method: 'POST',
      url: '/api/admin/entities/project',
      headers: as(cookie),
      payload: { nameEn: 'P', nameAr: 'ب' },
    });
    expect(project.statusCode).toBe(400);
    const self = await app.inject({
      method: 'POST',
      url: `/api/admin/entities/developer/${String(id)}/merge`,
      headers: as(cookie),
      payload: { intoId: id },
    });
    expect(self.statusCode).toBe(400);
  });

  it('sets the USD rate, and exports need it only when a unit is in USD', async () => {
    const rate = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings/usd-egp-rate',
      headers: as(cookie),
      payload: { value: 49.5 },
    });
    expect(rate.statusCode).toBe(200);
    expect((await app.inject({ url: '/api/admin/settings', headers: as(cookie) })).json()).toEqual({
      usdEgpRate: 49.5,
      usdEgpRateFallback: null,
    });
    const file = await app.inject({ url: '/api/admin/export.xlsx?all=true', headers: as(cookie) });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-disposition']).toMatch(/attachment; filename="primary-units-/);
    expect(file.rawPayload.subarray(0, 2).toString()).toBe('PK'); // a zip, i.e. an .xlsx
  });

  it('downloads CSV and JSON exports, English only', async () => {
    const csv = await app.inject({ url: '/api/admin/export.csv?all=true', headers: as(cookie) });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/filename="primary-units-.*\.csv"/);
    const plans = await app.inject({
      url: '/api/admin/export-plans.csv?all=true',
      headers: as(cookie),
    });
    expect(plans.statusCode).toBe(200);
    expect(plans.headers['content-disposition']).toMatch(/filename="payment-plans-.*\.csv"/);
    const json = await app.inject({ url: '/api/admin/export.json?all=true', headers: as(cookie) });
    expect(json.statusCode).toBe(200);
    expect(json.headers['content-type']).toMatch(/application\/json/);
    expect(json.headers['content-disposition']).toMatch(/filename="primary-units-.*\.json"/);
    expect(json.json()).toHaveProperty('listings');
    for (const response of [csv, plans, json])
      expect(response.body).not.toMatch(/[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-ﻼ]/);
  });

  it('manages English names: list, search, suggestion, Use, and refuses Arabic', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/entities/city',
      headers: as(cookie),
      payload: { nameEn: 'العاصمة', nameAr: 'العاصمة' },
    });
    expect(created.statusCode).toBe(400);
    expect(created.json<{ error: string }>().error).toContain('Arabic');

    // An older entity whose English name is Arabic.
    const [old] = await testDb.database.db
      .insert(cities)
      .values({ nameEn: 'منطقة قديمة', nameAr: 'منطقة قديمة' })
      .returning({ id: cities.id });
    const id = old?.id ?? 0;
    const list = await app.inject({ url: '/api/admin/english-names', headers: as(cookie) });
    expect(list.json()).toContainEqual(
      expect.objectContaining({ kind: 'city', id, arabicName: 'منطقة قديمة', suggestion: null }),
    );

    // The search queue check reads pg-boss's tables: let pg-boss create them.
    const schema = await startQueue(testDb.url, { supervise: false, onError: () => undefined });
    await schema.stop({ graceful: false });
    sent.length = 0;
    const search = await app.inject({
      method: 'POST',
      url: '/api/admin/english-names/search',
      headers: as(cookie),
      payload: { kind: 'city', name: 'منطقة قديمة' },
    });
    expect(search.statusCode).toBe(200);
    expect(sent).toEqual([{ queue: 'name-english', data: { kind: 'city', name: 'منطقة قديمة' } }]);
    const none = await app.inject({
      url: `/api/admin/english-names/suggestion?kind=city&name=${encodeURIComponent('منطقة قديمة')}`,
      headers: as(cookie),
    });
    expect(none.json()).toEqual({ suggestion: null, searchAvailable: true });

    const arabic = await app.inject({
      method: 'POST',
      url: `/api/admin/entities/city/${String(id)}/english-name`,
      headers: as(cookie),
      payload: { nameEn: 'منطقة' },
    });
    expect(arabic.statusCode).toBe(400);
    // A name another city already has is a clear 409, not a server error.
    const taken = await app.inject({
      method: 'POST',
      url: `/api/admin/entities/city/${String(id)}/english-name`,
      headers: as(cookie),
      payload: { nameEn: 'New Cairo' },
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json<{ error: string }>().error).toMatch(
      /already exists as city #\d+: merge them/,
    );
    const used = await app.inject({
      method: 'POST',
      url: `/api/admin/entities/city/${String(id)}/english-name`,
      headers: as(cookie),
      payload: { nameEn: 'Old Area' },
    });
    expect(used.statusCode).toBe(200);
    const [row] = await testDb.database.db.select().from(cities).where(eq(cities.id, id));
    expect(row).toMatchObject({ nameEn: 'Old Area', nameAr: 'منطقة قديمة' });
  });

  it('shows stats and retries failed jobs', async () => {
    expect(
      (await app.inject({ url: '/api/admin/stats?days=7', headers: as(cookie) })).json(),
    ).toHaveProperty('days');
    expect(
      (await app.inject({ url: '/api/admin/jobs/failed', headers: as(cookie) })).statusCode,
    ).toBe(200);
    const id = '00000000-0000-4000-8000-000000000001';
    const retry = await app.inject({
      method: 'POST',
      url: `/api/admin/jobs/extract/${id}/retry`,
      headers: as(cookie),
    });
    expect(retry.statusCode).toBe(200);
    expect(retried).toEqual([`extract/${id}`]);
  });

  it('lists a real failed pg-boss job with its error, and retrying puts it back in the queue', async () => {
    const boss = await startQueue(testDb.url, { supervise: false, onError: () => undefined });
    try {
      const id = await boss.send('extract', { messageId: 1 }, { retryLimit: 0 });
      const [job] = await boss.fetch('extract');
      expect(job?.id).toBe(id);
      await boss.fail('extract', job?.id ?? '', { message: 'model returned nothing' });
      const failed = await failedJobs(testDb.database);
      expect(failed).toEqual([
        expect.objectContaining({ id, queue: 'extract', error: 'model returned nothing' }),
      ]);
      await boss.retry('extract', id ?? '');
      expect(await failedJobs(testDb.database)).toEqual([]);
    } finally {
      await boss.stop({ graceful: false });
    }
  });

  it('test a message: paste text, see its status and listings, read it again', async () => {
    const post = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/admin/test-messages',
        headers: { ...as(cookie), 'content-type': 'application/json' },
        payload,
      });
    expect((await post({ text: '   ' })).statusCode).toBe(400);
    expect((await post({ text: 'x'.repeat(20_001) })).statusCode).toBe(400);
    expect((await post({ text: 'a', posterType: 'agent' })).statusCode).toBe(400);

    sent.length = 0;
    const created = await post({ text: 'شقة 3 غرف ميفيدا 9.8 مليون', posterType: 'developer' });
    expect(created.statusCode).toBe(201);
    const { messageId, again } = created.json<{ messageId: number; again: boolean }>();
    expect(again).toBe(false);
    expect(sent).toEqual([{ queue: 'preprocess', data: { messageId } }]);

    const one = await app.inject({
      url: `/api/admin/test-messages/${messageId}`,
      headers: as(cookie),
    });
    expect(one.json()).toMatchObject({
      id: messageId,
      status: 'pending',
      posterType: 'developer',
      units: [],
    });
    const list = await app.inject({ url: '/api/admin/test-messages', headers: as(cookie) });
    expect(list.json<{ id: number }[]>().map((m) => m.id)).toContain(messageId);

    const again2 = await app.inject({
      method: 'POST',
      url: `/api/admin/test-messages/${messageId}/read-again`,
      headers: as(cookie),
    });
    expect(again2.statusCode).toBe(200);
    expect(sent).toHaveLength(2);
    const missing = await app.inject({
      method: 'POST',
      url: '/api/admin/test-messages/999999/read-again',
      headers: as(cookie),
    });
    expect(missing.statusCode).toBe(404);

    // An uploaded Excel sheet (any bytes here; the worker is not running).
    const upload = (payload: object, headers: Record<string, string> = as(cookie)) =>
      app.inject({ method: 'POST', url: '/api/admin/test-messages/file', headers, payload });
    const sheet = {
      fileName: 'prices.xlsx',
      data: Buffer.from('sheet bytes').toString('base64'),
      caption: 'New prices',
    };
    expect((await upload(sheet, {})).statusCode).toBe(401);
    const uploaded = await upload(sheet);
    expect(uploaded.statusCode).toBe(201);
    expect(uploaded.json()).toMatchObject({ again: false });
    const wrong = await upload({ ...sheet, fileName: 'notes.docx' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json<{ error: string }>().error).toMatch(/Only pictures/);
    // Bigger than the app-wide 1 MB limit is fine on this route.
    const big = await upload({
      ...sheet,
      caption: 'big',
      data: Buffer.alloc(2 * 1024 * 1024, 1).toString('base64'),
    });
    expect(big.statusCode).toBe(201);

    const logged = await testDb.database.db.select().from(auditLog);
    expect(logged.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'test_message.paste',
        'test_message.read_again',
        'test_message.file',
      ]),
    );
  });

  it('possible duplicates: list, merge keeping the chosen unit, dismiss; sure ones merged by the sweep', async () => {
    const { db } = testDb.database;
    const [group] = await db.select().from(waGroups);
    const [mivida] = await db.select().from(projects).where(eq(projects.nameEn, 'Mivida'));
    let n = 0;
    // Townhouses so no unit from the other tests is compared with these.
    const villa = async (day: number, values: Partial<typeof units.$inferInsert> = {}) => {
      n += 1;
      const sentAt = new Date(`2026-10-${10 + day}T10:00:00Z`);
      const [message] = await db
        .insert(messages)
        .values({
          groupId: group?.id ?? 0,
          waMessageId: `DUP${n}`,
          senderHash: 'h',
          sentAt,
          text: 'x',
          status: 'processed',
        })
        .returning();
      const [unit] = await db
        .insert(units)
        .values({
          projectId: mivida?.id ?? null,
          developerId: mivida?.developerId ?? null,
          unitType: 'Townhouse',
          minArea: 400,
          maxArea: 400,
          minPrice: 2_000_000_000,
          maxPrice: 2_000_000_000,
          confidence: 1,
          needsReview: false,
          firstSeenAt: sentAt,
          lastSeenAt: sentAt,
          ...values,
        })
        .returning();
      await db
        .insert(unitSources)
        .values({ unitId: unit?.id ?? 0, messageId: message?.id ?? 0, role: 'listing' });
      return unit?.id ?? 0;
    };
    // a and b: sure (merged by the sweep). c: no price, possible with a.
    const a = await villa(1);
    const b = await villa(2, { minArea: 405, maxArea: 405 });
    const c = await villa(3, { minPrice: null, maxPrice: null });
    // d and e: another possible pair, dismissed below.
    const d = await villa(4, { unitType: 'Twin House' });
    const e = await villa(5, { unitType: 'Twin House', minArea: 430, maxArea: 430 });
    const sweep = () =>
      sweepDuplicates(testDb.database, {
        tolerances: { areaFraction: 0.05, areaMinimumM2: 3, priceFraction: 0.1 },
      });
    expect(await sweep()).toMatchObject({ merged: 1, added: 2 });

    const list = await app.inject({ url: '/api/admin/duplicates', headers: as(cookie) });
    expect(list.statusCode).toBe(200);
    const body = list.json<{
      total: number;
      items: { id: number; suggestedKeepId: number; units: { id: number }[]; reason: string }[];
      recent: { keepId: number; dropId: number }[];
    }>();
    expect(body.total).toBe(2);
    expect(body.recent).toEqual([expect.objectContaining({ keepId: a, dropId: b })]);
    const first = body.items.find((i) => i.units.some((u) => u.id === c));
    const second = body.items.find((i) => i.units.some((u) => u.id === d));
    expect(first?.units.map((u) => u.id)).toEqual([a, c]);
    expect(first?.suggestedKeepId).toBe(a);
    expect(first?.reason).toContain('one has no price');
    expect(
      (await app.inject({ url: '/api/admin/stats?days=7', headers: as(cookie) })).json(),
    ).toMatchObject({ duplicatesPending: 2 });

    const post = (url: string, payload?: unknown) =>
      app.inject({ method: 'POST', url, headers: as(cookie), payload: payload as object });
    // Keep must be one of the two.
    expect((await post(`/api/admin/duplicates/${first?.id}/merge`, { keepId: e })).statusCode).toBe(
      409,
    );
    // Hassan keeps the newer unit this time.
    const merged = await post(`/api/admin/duplicates/${first?.id}/merge`, { keepId: c });
    expect(merged.statusCode).toBe(200);
    expect(merged.json()).toEqual({ keepId: c, dropId: a });
    const [dropped] = await db.select().from(units).where(eq(units.id, a));
    expect(dropped).toMatchObject({ status: 'merged', mergedIntoId: c });
    // Pressing it twice changes nothing.
    expect((await post(`/api/admin/duplicates/${first?.id}/merge`, { keepId: c })).statusCode).toBe(
      200,
    );

    expect((await post(`/api/admin/duplicates/${second?.id}/dismiss`)).statusCode).toBe(200);
    expect(await sweep()).toMatchObject({ added: 0 });
    const rows = await db.select().from(duplicateCandidates);
    expect(rows.map((r) => r.status).sort()).toEqual(['dismissed', 'merged']);
    const after = (await app.inject({ url: '/api/admin/duplicates', headers: as(cookie) })).json<{
      total: number;
    }>();
    expect(after.total).toBe(0);

    const audits = await db.select().from(auditLog);
    const manual = audits.find(
      (r) => r.action === 'dedup.merge' && !(r.details as { automatic: boolean }).automatic,
    );
    expect(manual?.target).toBe(`unit:${c}`);
    expect(manual?.ipAddress).toBeTruthy();
    expect(manual?.userId).not.toBeNull();
    expect(audits.map((r) => r.action)).toContain('dedup.dismiss');
    expect((await post(`/api/admin/duplicates/999999/dismiss`)).statusCode).toBe(404);
  });

  it('deletes listings for good, with the copies merged into them; messages and Review corrections stay', async () => {
    const { db } = testDb.database;
    const [group] = await db.select().from(waGroups);
    const sentAt = new Date('2026-10-20T10:00:00Z');
    const [message] = await db
      .insert(messages)
      .values({
        groupId: group?.id ?? 0,
        waMessageId: 'DEL1',
        senderHash: 'h',
        sentAt,
        text: 'x',
        status: 'processed',
      })
      .returning();
    const unit = async (values: Partial<typeof units.$inferInsert> = {}) => {
      const [row] = await db
        .insert(units)
        .values({
          unitType: 'Chalet',
          confidence: 1,
          needsReview: false,
          firstSeenAt: sentAt,
          lastSeenAt: sentAt,
          ...values,
        })
        .returning();
      await db
        .insert(unitSources)
        .values({ unitId: row?.id ?? 0, messageId: message?.id ?? 0, role: 'listing' });
      return row?.id ?? 0;
    };
    const x = await unit();
    const y = await unit({ status: 'merged', mergedIntoId: x });
    const w = await unit({ status: 'merged', mergedIntoId: y });
    const z = await unit();
    const [low, high] = x < z ? [x, z] : [z, x];
    await db.insert(duplicateCandidates).values({ unitLowId: low, unitHighId: high, reason: 'r' });
    await db.insert(unitPrices).values({
      unitId: x,
      minPrice: 1,
      maxPrice: 1,
      priceCurrency: 'EGP',
      observedAt: sentAt,
      sourceMessageId: message?.id ?? 0,
    });
    const [correction] = await db
      .insert(reviewCorrections)
      .values({ unitId: x, messageId: message?.id ?? 0, action: 'approve' })
      .returning();

    const del = (payload: unknown, headers: Record<string, string> = as(cookie)) =>
      app.inject({
        method: 'POST',
        url: '/api/admin/units/delete',
        headers,
        payload: payload as object,
      });
    expect((await del({ ids: [x] }, {})).statusCode).toBe(401);
    expect((await del({ ids: [] })).statusCode).toBe(400);

    const res = await del({ ids: [x] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ deleted: [x] });
    const left = (await db.select({ id: units.id }).from(units)).map((r) => r.id);
    expect(left).toContain(z);
    for (const gone of [x, y, w]) expect(left).not.toContain(gone);
    expect(await db.select().from(unitPrices).where(eq(unitPrices.unitId, x))).toEqual([]);
    expect(
      await db.select().from(duplicateCandidates).where(eq(duplicateCandidates.unitLowId, low)),
    ).toEqual([]);
    const [kept] = await db
      .select()
      .from(reviewCorrections)
      .where(eq(reviewCorrections.id, correction?.id ?? 0));
    expect(kept?.unitId).toBeNull();
    expect(
      await db
        .select()
        .from(messages)
        .where(eq(messages.id, message?.id ?? 0)),
    ).toHaveLength(1);
    const [row] = (await db.select().from(auditLog)).filter((r) => r.action === 'units.delete');
    expect(row?.target).toBe(`unit:${x}`);
    expect(row?.details).toMatchObject({ deleted: [x] });
    expect(row?.userId).not.toBeNull();

    // Pressing Delete again changes nothing; several at once works.
    expect((await del({ ids: [x] })).json()).toEqual({ deleted: [] });
    expect((await del({ ids: [z, x] })).json()).toEqual({ deleted: [z] });
  });

  it('signs out', async () => {
    const out = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-out',
      headers: { ...as(cookie), 'content-type': 'application/json' },
      payload: {},
    });
    expect(out.statusCode).toBe(200);
    expect((await app.inject({ url: '/api/admin/me', headers: as(cookie) })).statusCode).toBe(401);
  });
});
