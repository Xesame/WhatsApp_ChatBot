import { duplicateCandidates, type Database, type Db } from '@reb/db';
import { chooseKept } from '@reb/dedup';
import { mergeUnits, MergeRefused, UNITS_LOCK } from '@reb/pipeline';
import { and, eq, sql } from 'drizzle-orm';
import { audit } from './audit.ts';
import { NotFoundError } from './review.ts';

/**
 * The "Possible duplicates" page: pairs the daily sweep was not sure about,
 * for Hassan to merge or dismiss, and what the sweep merged by itself.
 * The sweep itself is `sweepDuplicates` in @reb/pipeline.
 */

/** One unit of a pair, as shown side by side. Owner console only (has group names). */
export interface DuplicateSide {
  id: number;
  status: string;
  project: string | null;
  developer: string | null;
  unitType: string | null;
  unitCode: string | null;
  floor: string | null;
  building: string | null;
  bedrooms: number | null;
  minArea: number | null;
  maxArea: number | null;
  minPrice: number | null;
  maxPrice: number | null;
  priceCurrency: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** WhatsApp groups its messages came from. */
  groups: string[];
  approved: boolean;
  needsReview: boolean;
}

export interface DuplicatePairView {
  id: number;
  reason: string;
  foundAt: string;
  /** The unit a merge keeps unless Hassan picks the other: the approved one, else the older. */
  suggestedKeepId: number;
  units: [DuplicateSide, DuplicateSide];
}

/** Both units still on offer: a pair whose unit was sold or merged since is not shown. */
const BOTH_ON_OFFER = sql`
  exists (select 1 from units a where a.id = ${duplicateCandidates.unitLowId} and a.status in ('active', 'stale'))
  and exists (select 1 from units b where b.id = ${duplicateCandidates.unitHighId} and b.status in ('active', 'stale'))`;

const pending = and(eq(duplicateCandidates.status, 'pending'), BOTH_ON_OFFER);

/** How many pairs wait for Hassan (the lime count in the sidebar). */
export async function pendingDuplicateCount(db: Db): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(duplicateCandidates)
    .where(pending);
  return row?.count ?? 0;
}

async function sides(db: Db, ids: number[]): Promise<Map<number, DuplicateSide>> {
  if (ids.length === 0) return new Map();
  const rows = await db.execute<{
    id: string;
    status: string;
    project: string | null;
    developer: string | null;
    unit_type: string | null;
    unit_code: string | null;
    floor: string | null;
    building: string | null;
    bedrooms: number | null;
    min_area: string | null;
    max_area: string | null;
    min_price: string | null;
    max_price: string | null;
    price_currency: string;
    first_seen_at: Date | string;
    last_seen_at: Date | string;
    groups: string[] | null;
    approved: boolean;
    needs_review: boolean;
  }>(sql`
    select u.id, u.status, p.name_en as project, d.name_en as developer, u.unit_type, u.unit_code,
      u.floor, u.building, u.bedrooms, u.min_area, u.max_area, u.min_price, u.max_price,
      u.price_currency, u.first_seen_at, u.last_seen_at, u.needs_review,
      (not u.needs_review and exists (select 1 from review_corrections r
        where r.unit_id = u.id and r.action = 'approve')) as approved,
      array(select distinct g.name from unit_sources s
        join messages m on m.id = s.message_id
        join wa_groups g on g.id = m.group_id
        where s.unit_id = u.id and g.name is not null order by g.name) as groups
    from units u
    left join projects p on p.id = u.project_id
    left join developers d on d.id = u.developer_id
    where u.id in (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )})`);
  const num = (v: string | null) => (v === null ? null : Number(v));
  const iso = (v: Date | string) => new Date(v).toISOString();
  return new Map(
    rows.rows.map((r) => [
      Number(r.id),
      {
        id: Number(r.id),
        status: r.status,
        project: r.project,
        developer: r.developer,
        unitType: r.unit_type,
        unitCode: r.unit_code,
        floor: r.floor,
        building: r.building,
        bedrooms: r.bedrooms,
        minArea: num(r.min_area),
        maxArea: num(r.max_area),
        minPrice: num(r.min_price),
        maxPrice: num(r.max_price),
        priceCurrency: r.price_currency,
        firstSeenAt: iso(r.first_seen_at),
        lastSeenAt: iso(r.last_seen_at),
        groups: r.groups ?? [],
        approved: r.approved,
        needsReview: r.needs_review,
      },
    ]),
  );
}

/** Pairs waiting for Hassan, oldest found first, `limit` at a time. */
export async function pendingDuplicates(
  db: Db,
  options: { limit: number },
): Promise<{ items: DuplicatePairView[]; total: number }> {
  const rows = await db
    .select()
    .from(duplicateCandidates)
    .where(pending)
    .orderBy(duplicateCandidates.foundAt, duplicateCandidates.id)
    .limit(options.limit);
  const found = await sides(
    db,
    rows.flatMap((r) => [r.unitLowId, r.unitHighId]),
  );
  const items: DuplicatePairView[] = [];
  for (const row of rows) {
    const a = found.get(row.unitLowId);
    const b = found.get(row.unitHighId);
    if (!a || !b) continue;
    const at = (s: DuplicateSide) => ({ ...s, firstSeenAt: new Date(s.firstSeenAt) });
    items.push({
      id: row.id,
      reason: row.reason,
      foundAt: row.foundAt.toISOString(),
      suggestedKeepId: chooseKept(at(a), at(b)).keep.id,
      units: [a, b],
    });
  }
  return { items, total: await pendingDuplicateCount(db) };
}

export interface RecentMerge {
  keepId: number;
  dropId: number;
  reason: string;
  mergedAt: string;
}

/** What the daily sweep merged by itself in the last `days` days, newest first (from the audit log). */
export async function recentAutoMerges(db: Db, days = 7, limit = 100): Promise<RecentMerge[]> {
  const rows = await db.execute<{
    details: Record<string, unknown>;
    created_at: Date | string;
  }>(sql`
    select details, created_at from audit_log
    where action = 'dedup.merge' and (details ->> 'automatic')::boolean
      and created_at >= now() - make_interval(days => ${days})
    order by created_at desc, id desc
    limit ${limit}`);
  return rows.rows.map((r) => ({
    keepId: Number(r.details.keepId),
    dropId: Number(r.details.dropId),
    reason: typeof r.details.reason === 'string' ? r.details.reason : '',
    mergedAt: new Date(r.created_at).toISOString(),
  }));
}

async function candidate(db: Db, id: number) {
  const [row] = await db
    .select()
    .from(duplicateCandidates)
    .where(eq(duplicateCandidates.id, id))
    .for('update');
  if (!row) throw new NotFoundError('That pair is no longer listed');
  return row;
}

/**
 * "Merge": the pair becomes one unit, keeping `keepId` (one of the two). The
 * audit row (`dedup.merge`) is written by `mergeUnits`. Pressing it twice
 * changes nothing the second time.
 */
export async function mergeDuplicate(
  database: Database,
  candidateId: number,
  keepId: number,
  who: { userId: string | null; ipAddress?: string | null },
): Promise<{ keepId: number; dropId: number }> {
  return database.transaction(async (tx) => {
    // The units lock first, then the pair's row: the same order as the
    // nightly sweep (whose merges also touch this row), so the two never
    // wait for each other in a circle.
    await tx.execute(UNITS_LOCK);
    const row = await candidate(tx, candidateId);
    const pair = [row.unitLowId, row.unitHighId];
    if (!pair.includes(keepId)) throw new MergeRefused('Keep one of the two units of this pair');
    const dropId = keepId === row.unitLowId ? row.unitHighId : row.unitLowId;
    if (row.status === 'dismissed') throw new MergeRefused('This pair was marked not duplicates');
    await mergeUnits(tx, keepId, dropId, row.reason, {
      userId: who.userId,
      ipAddress: who.ipAddress ?? null,
    });
    return { keepId, dropId };
  });
}

/** "Not duplicates": the pair is never listed again. */
export async function dismissDuplicate(
  database: Database,
  candidateId: number,
  who: { userId: string | null; ipAddress?: string | null },
): Promise<void> {
  await database.transaction(async (tx) => {
    const row = await candidate(tx, candidateId);
    if (row.status === 'merged') throw new MergeRefused('This pair was already merged');
    if (row.status === 'dismissed') return;
    await tx
      .update(duplicateCandidates)
      .set({ status: 'dismissed', decidedAt: new Date() })
      .where(eq(duplicateCandidates.id, candidateId));
    await audit(tx, {
      userId: who.userId,
      action: 'dedup.dismiss',
      target: `unit:${row.unitLowId}`,
      details: { unitIds: [row.unitLowId, row.unitHighId], reason: row.reason },
      ipAddress: who.ipAddress ?? null,
    });
  });
}
