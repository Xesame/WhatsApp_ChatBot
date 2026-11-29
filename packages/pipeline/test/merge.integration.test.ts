import {
  auditLog,
  duplicateCandidates,
  entityAliases,
  firmNotes,
  firms,
  messages,
  projects,
  reviewCorrections,
  unitPrices,
  units,
  unitSources,
  waGroups,
} from '@reb/db';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '@reb/db/testing';
import { seed } from '@reb/db/seed-runner';
import { DEFAULT_TOLERANCES } from '@reb/dedup';
import type { PaymentPlan, Unit } from '@reb/schema';
import { and, asc, eq, ne } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  applyExtraction,
  currentPlans,
  exportUnits,
  mergeUnits,
  MergeRefused,
  sweepDuplicates,
  type ApplyInput,
} from '../src/index.ts';

/**
 * Merging duplicates on a real database: `mergeUnits` moves everything a
 * unit owns to the kept one, and the daily sweep merges sure pairs and lists
 * possible ones once.
 */
describe.skipIf(!testDatabaseUrl)('merging duplicate units (real Postgres)', () => {
  let testDb: TestDatabase;
  let mivida: { id: number; developerId: number; cityId: number };
  let otherProject: number;
  let group: number;

  const plan = (overrides: Partial<PaymentPlan> = {}): PaymentPlan => ({
    position: 0,
    label: null,
    downPaymentPercent: 10,
    downPaymentAmount: null,
    installmentAmount: null,
    installmentFrequency: 'monthly',
    installmentsCount: null,
    installmentYears: 8,
    planPrice: null,
    cash: false,
    notes: null,
    currency: 'EGP',
    ...overrides,
  });

  const unit = (overrides: Partial<Unit> = {}): Unit => ({
    category: 'Residential',
    developerId: mivida.developerId,
    projectId: mivida.id,
    cityId: mivida.cityId,
    unitType: 'Apartment',
    unitCode: null,
    floor: null,
    building: null,
    finishingSpecs: null,
    minArea: 150,
    maxArea: 150,
    landArea: null,
    gardenArea: null,
    outdoorArea: null,
    minPrice: 950_000_000,
    maxPrice: 950_000_000,
    deliveryYear: null,
    maintenance: null,
    maintenanceCurrency: null,
    cashDiscount: null,
    cashDiscountCurrency: null,
    cashDiscountType: null,
    downPayment: null,
    installmentsCount: null,
    bedrooms: 3,
    bathrooms: null,
    notes: null,
    priceCurrency: 'EGP',
    downPaymentAmount: null,
    installmentYears: null,
    installmentFrequency: null,
    paymentPlans: [],
    readyToMove: false,
    confidence: 1,
    needsReview: false,
    reviewReasons: [],
    extras: {},
    ...overrides,
  });

  let counter = 0;
  const post = async (sentAt: string) => {
    counter += 1;
    const [row] = await testDb.database.db
      .insert(messages)
      .values({
        groupId: group,
        waMessageId: `M${counter}`,
        senderHash: 'h'.repeat(64),
        sentAt: new Date(sentAt),
        text: 'x',
      })
      .returning();
    if (!row) throw new Error('insert failed');
    return row;
  };
  const apply = (
    message: typeof messages.$inferSelect,
    found: Unit[],
    intent: ApplyInput['intent'] = 'listing',
  ) =>
    testDb.database.transaction((tx) =>
      applyExtraction(tx, {
        message,
        intent,
        units: found,
        extractionRunId: null,
        tolerances: DEFAULT_TOLERANCES,
      }),
    );
  /**
   * A unit that slipped past matching: stored under another project, then
   * moved to Mivida (as when a name is fixed in Review).
   */
  const slipped = async (sentAt: string, overrides: Partial<Unit> = {}) => {
    const message = await post(sentAt);
    const [id] = (await apply(message, [unit({ ...overrides, projectId: otherProject })])).created;
    if (!id) throw new Error('not created');
    await testDb.database.db.update(units).set({ projectId: mivida.id }).where(eq(units.id, id));
    return { id, message };
  };
  const merge = (keepId: number, dropId: number, reason = 'test') =>
    testDb.database.transaction((tx) => mergeUnits(tx, keepId, dropId, reason));
  const unitRow = async (id: number) => {
    const [row] = await testDb.database.db.select().from(units).where(eq(units.id, id));
    if (!row) throw new Error(`no unit ${id}`);
    return row;
  };
  const sweep = (dryRun = false) =>
    sweepDuplicates(testDb.database, { tolerances: DEFAULT_TOLERANCES, dryRun });
  const candidates = () =>
    testDb.database.db.select().from(duplicateCandidates).orderBy(asc(duplicateCandidates.id));

  beforeAll(async () => {
    testDb = await createTestDatabase(testDatabaseUrl ?? '');
    await seed(testDb.database.db);
    const [project] = await testDb.database.db
      .select({ id: projects.id, developerId: projects.developerId, cityId: projects.cityId })
      .from(projects)
      .where(eq(projects.nameEn, 'Mivida'));
    if (!project) throw new Error('seed missing Mivida');
    mivida = project;
    const [other] = await testDb.database.db
      .select({ id: projects.id })
      .from(projects)
      .where(ne(projects.id, project.id))
      .limit(1);
    otherProject = other?.id ?? 0;
    const [g] = await testDb.database.db
      .insert(waGroups)
      .values({ jid: 'merge@g.us', watched: true })
      .returning({ id: waGroups.id });
    group = g?.id ?? 0;
  });
  afterAll(async () => {
    await testDb.drop();
  });
  beforeEach(async () => {
    await testDb.database.pool.query(
      'truncate duplicate_candidates, review_corrections, firm_notes, firms cascade',
    );
    await testDb.database.pool.query(
      'truncate unit_payment_plans, unit_prices, unit_sources, units, messages, audit_log restart identity cascade',
    );
    await testDb.database.pool.query("delete from entity_aliases where source = 'review'");
  });

  it('moves sources, price history, plans, corrections, notes and spellings to the kept unit', async () => {
    const m1 = await post('2026-10-20T10:00:00Z');
    const [keepId] = (await apply(m1, [unit({ paymentPlans: [plan({ downPaymentPercent: 5 })] })]))
      .created;
    const drop = await slipped('2026-10-21T10:00:00Z', {
      minPrice: 960_000_000,
      maxPrice: 960_000_000,
      floor: '4',
      paymentPlans: [plan({ downPaymentPercent: 20 })],
    });
    if (!keepId) throw new Error('not created');
    // A later price update on the dropped unit: its history is the newest.
    const m3 = await post('2026-10-25T10:00:00Z');
    await testDb.database.db
      .insert(unitSources)
      .values({ unitId: drop.id, messageId: m3.id, role: 'price_update' });
    await testDb.database.db.insert(unitPrices).values({
      unitId: drop.id,
      minPrice: 980_000_000,
      maxPrice: 980_000_000,
      priceCurrency: 'EGP',
      observedAt: m3.sentAt,
      sourceMessageId: m3.id,
    });
    // Both units have message m1 (the same message listed both).
    await testDb.database.db
      .insert(unitSources)
      .values({ unitId: drop.id, messageId: m1.id, role: 'listing' });
    const [firm] = await testDb.database.db
      .insert(firms)
      .values({ name: 'Alpha' })
      .returning({ id: firms.id });
    await testDb.database.db
      .insert(firmNotes)
      .values({ firmId: firm?.id ?? 0, unitId: drop.id, body: 'Call the developer' });
    await testDb.database.db
      .insert(reviewCorrections)
      .values({ unitId: drop.id, action: 'edit', field: 'floor', before: null, after: '4' });
    await testDb.database.db.insert(entityAliases).values({
      projectId: mivida.id,
      alias: 'Mivida Merge Test',
      aliasNormalized: 'mivida merge test',
      source: 'review',
      reviewUnitId: drop.id,
    });

    expect(await merge(keepId, drop.id, 'Same project and type; size and price match')).toBe(true);

    const sources = await testDb.database.db
      .select()
      .from(unitSources)
      .where(eq(unitSources.unitId, keepId))
      .orderBy(asc(unitSources.messageId));
    expect(sources.map((s) => [s.messageId, s.role])).toEqual([
      [m1.id, 'listing'],
      [drop.message.id, 'listing'],
      [m3.id, 'price_update'],
    ]);
    const prices = await testDb.database.db
      .select()
      .from(unitPrices)
      .where(eq(unitPrices.unitId, keepId))
      .orderBy(asc(unitPrices.observedAt));
    expect(prices.map((p) => p.minPrice)).toEqual([950_000_000, 960_000_000, 980_000_000]);

    const kept = await unitRow(keepId);
    expect(kept.minPrice).toBe(980_000_000);
    expect(kept.floor).toBe('4');
    expect(kept.firstSeenAt.toISOString()).toBe('2026-10-20T10:00:00.000Z');
    expect(kept.lastSeenAt.toISOString()).toBe('2026-10-21T10:00:00.000Z');
    // The newest message that stated plans wins: the dropped unit's.
    expect(
      (await currentPlans(testDb.database.db, keepId)).map((p) => p.downPaymentPercent),
    ).toEqual([20]);

    const dropped = await unitRow(drop.id);
    expect(dropped.status).toBe('merged');
    expect(dropped.mergedIntoId).toBe(keepId);
    expect(
      await testDb.database.db.select().from(unitSources).where(eq(unitSources.unitId, drop.id)),
    ).toEqual([]);
    const [note] = await testDb.database.db.select().from(firmNotes);
    expect(note?.unitId).toBe(keepId);
    const [correction] = await testDb.database.db.select().from(reviewCorrections);
    expect(correction?.unitId).toBe(keepId);
    const [alias] = await testDb.database.db
      .select()
      .from(entityAliases)
      .where(eq(entityAliases.source, 'review'));
    expect(alias?.reviewUnitId).toBe(keepId);

    const audits = await testDb.database.db.select().from(auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'dedup.merge',
      target: `unit:${keepId}`,
      details: {
        keepId,
        dropId: drop.id,
        reason: 'Same project and type; size and price match',
        automatic: false,
      },
    });
  });

  it('is idempotent: merging the same pair again changes nothing', async () => {
    const a = await slipped('2026-10-20T10:00:00Z');
    const b = await slipped('2026-10-21T10:00:00Z');
    expect(await merge(a.id, b.id)).toBe(true);
    expect(await merge(a.id, b.id)).toBe(false);
    expect(await testDb.database.db.select().from(auditLog)).toHaveLength(1);
    await expect(merge(b.id, a.id)).rejects.toBeInstanceOf(MergeRefused);
  });

  it('refuses sold units and a unit merged elsewhere', async () => {
    const a = await slipped('2026-10-20T10:00:00Z');
    const b = await slipped('2026-10-21T10:00:00Z');
    const c = await slipped('2026-10-22T10:00:00Z');
    await testDb.database.db.update(units).set({ status: 'sold' }).where(eq(units.id, c.id));
    await expect(merge(a.id, c.id)).rejects.toThrow('only units on offer are merged');
    await merge(a.id, b.id);
    const d = await slipped('2026-10-23T10:00:00Z');
    await expect(merge(d.id, b.id)).rejects.toThrow('already merged');
  });

  it('keeps an approved unit approved, otherwise waits when either waited', async () => {
    const a = await slipped('2026-10-20T10:00:00Z');
    const b = await slipped('2026-10-21T10:00:00Z');
    await testDb.database.db
      .update(units)
      .set({ needsReview: true, reviewReasons: ['Check the price'] })
      .where(eq(units.id, b.id));
    await testDb.database.db.insert(reviewCorrections).values({ unitId: a.id, action: 'approve' });
    await merge(a.id, b.id);
    expect(await unitRow(a.id)).toMatchObject({ needsReview: false, reviewReasons: [] });

    const c = await slipped('2026-10-22T10:00:00Z');
    const d = await slipped('2026-10-23T10:00:00Z');
    await testDb.database.db
      .update(units)
      .set({ needsReview: true, reviewReasons: ['Unknown developer'] })
      .where(eq(units.id, d.id));
    await merge(c.id, d.id);
    expect(await unitRow(c.id)).toMatchObject({
      needsReview: true,
      reviewReasons: ['Unknown developer'],
    });
  });

  it('sends an approved unit back to Review when the merge gives it a floor, building or code', async () => {
    const a = await slipped('2026-10-20T10:00:00Z');
    const b = await slipped('2026-10-21T10:00:00Z', {
      floor: '4',
      finishingSpecs: 'Semi-finished',
    });
    await testDb.database.db.insert(reviewCorrections).values({ unitId: a.id, action: 'approve' });
    await merge(a.id, b.id);
    expect(await unitRow(a.id)).toMatchObject({
      floor: '4',
      finishingSpecs: 'Semi-finished',
      needsReview: true,
      reviewReasons: [`Details added from merged unit ${b.id}; please check`],
    });
  });

  it('fills other empty details of an approved unit silently', async () => {
    const a = await slipped('2026-10-20T10:00:00Z');
    const b = await slipped('2026-10-21T10:00:00Z', { deliveryYear: 2028 });
    await testDb.database.db.insert(reviewCorrections).values({ unitId: a.id, action: 'approve' });
    await merge(a.id, b.id);
    expect(await unitRow(a.id)).toMatchObject({ deliveryYear: 2028, needsReview: false });
  });

  it('keeps plans a message gave both units only once', async () => {
    const m = await post('2026-10-20T10:00:00Z');
    const [a, b] = (
      await apply(m, [
        unit({ unitCode: 'B-7', paymentPlans: [plan()] }),
        unit({ unitCode: 'B-7', floor: '2', paymentPlans: [plan()] }),
      ])
    ).created;
    if (!a || !b) throw new Error('expected two units');
    await merge(a, b);
    expect(await currentPlans(testDb.database.db, a)).toHaveLength(1);
  });

  describe('the daily sweep', () => {
    it('merges sure duplicates into the older unit', async () => {
      const a = await slipped('2026-10-20T10:00:00Z');
      const b = await slipped('2026-10-21T10:00:00Z', { minArea: 152, maxArea: 152 });
      const c = await slipped('2026-10-22T10:00:00Z', { minPrice: 970_000_000, maxPrice: null });
      const result = await sweep();
      expect(result).toMatchObject({ scanned: 3, merged: 2, possible: 0, added: 0 });
      expect((await unitRow(b.id)).mergedIntoId).toBe(a.id);
      expect((await unitRow(c.id)).mergedIntoId).toBe(a.id);
      const [entry] = await testDb.database.db.select().from(auditLog);
      expect(entry?.details).toMatchObject({ automatic: true });
      // Merged units are never exported, not even with every status.
      const all = { usdToEgp: 50, includeInactive: true, format: 'csv' as const };
      expect((await exportUnits(testDb.database, all)).count).toBe(1);
      // Again: nothing left to do.
      expect(await sweep()).toMatchObject({ scanned: 1, merged: 0 });
    });

    it('stores a possible pair once, and never adds a dismissed pair again', async () => {
      const a = await slipped('2026-10-20T10:00:00Z');
      const b = await slipped('2026-10-21T10:00:00Z', { minPrice: null, maxPrice: null });
      expect(await sweep()).toMatchObject({ merged: 0, possible: 1, added: 1 });
      expect(await sweep()).toMatchObject({ possible: 1, added: 0 });
      const rows = await candidates();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        unitLowId: a.id,
        unitHighId: b.id,
        status: 'pending',
        reason: 'Same project and type; size matches, one has no price',
      });
      await testDb.database.db
        .update(duplicateCandidates)
        .set({ status: 'dismissed' })
        .where(eq(duplicateCandidates.id, rows[0]?.id ?? 0));
      expect(await sweep()).toMatchObject({ added: 0 });
      expect((await candidates()).map((r) => r.status)).toEqual(['dismissed']);
    });

    it('never merges a dismissed pair, even once it becomes sure', async () => {
      const a = await slipped('2026-10-20T10:00:00Z');
      const b = await slipped('2026-10-21T10:00:00Z', { minPrice: null, maxPrice: null });
      await sweep();
      await testDb.database.db.update(duplicateCandidates).set({ status: 'dismissed' });
      // Later the price of b becomes known and equal: the pair is now "sure".
      await testDb.database.db
        .update(units)
        .set({ minPrice: 950_000_000, maxPrice: 950_000_000 })
        .where(eq(units.id, b.id));
      expect(await sweep()).toMatchObject({ merged: 0, added: 0 });
      expect((await unitRow(a.id)).status).toBe('active');
      expect((await unitRow(b.id)).status).toBe('active');
      expect((await candidates()).map((r) => r.status)).toEqual(['dismissed']);
    });

    it('a dismissed pair keeps a chain apart (A = C, C = B, A and B dismissed)', async () => {
      const a = await slipped('2026-10-20T10:00:00Z');
      const b = await slipped('2026-10-21T10:00:00Z');
      const c = await slipped('2026-10-22T10:00:00Z');
      await testDb.database.db
        .insert(duplicateCandidates)
        .values({ unitLowId: a.id, unitHighId: b.id, status: 'dismissed', reason: 'x' });
      expect(await sweep()).toMatchObject({ merged: 1 });
      expect((await unitRow(c.id)).mergedIntoId).toBe(a.id);
      expect((await unitRow(b.id)).status).toBe('active');
    });

    it('merges a chain only where every pair is sure, and lists the rest', async () => {
      const m = (area: number, million: number) => ({
        minArea: area,
        maxArea: area,
        minPrice: Math.round(million * 100_000_000),
        maxPrice: Math.round(million * 100_000_000),
      });
      const a = await slipped('2026-10-20T10:00:00Z', m(100, 5));
      const b = await slipped('2026-10-21T10:00:00Z', m(104, 5.4));
      const c = await slipped('2026-10-22T10:00:00Z', m(108, 5.9));
      const result = await sweep();
      expect(result.merges.map((x) => [x.keepId, x.dropId])).toEqual([[a.id, b.id]]);
      expect((await unitRow(c.id)).status).toBe('active');
      expect((await candidates()).map((r) => [r.unitLowId, r.unitHighId])).toEqual([[a.id, c.id]]);
    });

    it('never pairs two units from the same message', async () => {
      const m = await post('2026-10-20T10:00:00Z');
      // A price list: the same size and price on two floors... and one without a floor.
      const created = (
        await apply(m, [unit({ floor: '2' }), unit({ floor: '3' }), unit({ floor: null })])
      ).created;
      expect(created).toHaveLength(3);
      expect(await sweep()).toMatchObject({ merged: 0, possible: 0 });
      expect(await candidates()).toEqual([]);
    });

    it('a dry run writes nothing', async () => {
      const a = await slipped('2026-10-20T10:00:00Z');
      const b = await slipped('2026-10-21T10:00:00Z');
      await slipped('2026-10-22T10:00:00Z', { minPrice: null, maxPrice: null });
      const result = await sweep(true);
      expect(result.merges.map((m) => [m.keepId, m.dropId])).toEqual([[a.id, b.id]]);
      expect(result).toMatchObject({ merged: 1, added: 0 });
      expect((await unitRow(b.id)).status).toBe('active');
      expect(await candidates()).toEqual([]);
    });

    it('a merge moves a dismissed pair over to the kept unit', async () => {
      const a = await slipped('2026-10-20T10:00:00Z');
      const b = await slipped('2026-10-21T10:00:00Z');
      const c = await slipped('2026-10-22T10:00:00Z', { minPrice: null, maxPrice: null });
      await testDb.database.db.insert(duplicateCandidates).values({
        unitLowId: b.id,
        unitHighId: c.id,
        status: 'dismissed',
        reason: 'x',
      });
      await merge(a.id, b.id);
      const rows = await testDb.database.db
        .select()
        .from(duplicateCandidates)
        .where(
          and(eq(duplicateCandidates.unitLowId, a.id), eq(duplicateCandidates.unitHighId, c.id)),
        );
      expect(rows.map((r) => r.status)).toEqual(['dismissed']);
      expect(await sweep()).toMatchObject({ added: 0 });
    });
  });
});
