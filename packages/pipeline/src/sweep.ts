import { duplicateCandidates, type Database, type Db } from '@reb/db';
import {
  findDuplicates,
  mayAutoMerge,
  pairKey,
  planMerges,
  type PlannedMerge,
  type SweepUnit,
  type Tolerances,
} from '@reb/dedup';
import { sql, type SQL } from 'drizzle-orm';
import { UNITS_LOCK } from './apply.ts';
import { mergeUnits, MergeRefused } from './merge.ts';

/**
 * The daily duplicate sweep (job `dedup-sweep`, CLI `dedup --now`).
 *
 * 1. Loads every active or stale unit.
 * 2. Pairs that are surely the same unit (`findDuplicates` in @reb/dedup)
 *    are merged, groups into one kept unit (`planMerges`). Each merge runs
 *    in its own short transaction and checks the pair again under the lock,
 *    so a unit changed in Review a moment ago is not merged on old facts.
 * 3. The units are loaded again and every pair still found (the "possible"
 *    ones, and sure ones a merge chain could not join) is stored in
 *    `duplicate_candidates` for Hassan. One row per pair: a pair already
 *    listed, merged or dismissed is never added again.
 *
 * Safe to run twice: merged units are no longer active, and stored pairs
 * are skipped. With `dryRun` nothing is written; the counts say what would
 * happen.
 */
export interface SweepResult {
  /** Active and stale units compared. */
  scanned: number;
  /** Sure pairs found, and merges planned from them. */
  sure: number;
  /** Units merged into another (with `dryRun`: that would be). */
  merged: number;
  /** Pairs left for Hassan (with `dryRun`: found before merging). */
  possible: number;
  /** Of those, pairs not listed before. */
  added: number;
  /** The merges, kept ← dropped, for the CLI report. */
  merges: PlannedMerge[];
}

/** Units the sweep compares, with what it needs beyond the unit's own fields. */
async function loadUnits(
  db: Db,
  ids?: readonly number[],
  statuses: readonly string[] = ['active', 'stale'],
): Promise<SweepUnit[]> {
  const only: SQL = ids
    ? sql`and u.id in (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})`
    : sql``;
  const rows = await db.execute<{
    id: string;
    status: string;
    project_id: number | null;
    developer_id: number | null;
    unit_type: SweepUnit['unitType'];
    unit_code: string | null;
    floor: string | null;
    building: string | null;
    bedrooms: number | null;
    min_area: string | null;
    max_area: string | null;
    min_price: string | null;
    max_price: string | null;
    price_currency: SweepUnit['priceCurrency'];
    first_seen_at: Date | string;
    approved: boolean;
    message_ids: string[] | null;
  }>(sql`
    select u.id, u.status, u.project_id, u.developer_id, u.unit_type, u.unit_code, u.floor,
      u.building, u.bedrooms, u.min_area, u.max_area, u.min_price, u.max_price,
      u.price_currency, u.first_seen_at,
      (not u.needs_review and exists (select 1 from review_corrections r
        where r.unit_id = u.id and r.action = 'approve')) as approved,
      array(select s.message_id from unit_sources s where s.unit_id = u.id) as message_ids
    from units u
    where u.status in (${sql.join(
      statuses.map((status) => sql`${status}`),
      sql`, `,
    )}) ${only}
    order by u.id`);
  const num = (v: string | null) => (v === null ? null : Number(v));
  return rows.rows.map((r) => ({
    id: Number(r.id),
    status: r.status,
    projectId: r.project_id,
    developerId: r.developer_id,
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
    firstSeenAt: new Date(r.first_seen_at),
    approved: r.approved,
    messageIds: (r.message_ids ?? []).map(Number),
  }));
}

/** Pairs Hassan marked "Not duplicates" (`pairKey`), optionally only those touching `ids`. */
async function dismissedPairs(db: Db, ids?: readonly number[]): Promise<Set<string>> {
  const list = ids
    ? sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )
    : null;
  const rows = await db.execute<{ low: string; high: string }>(sql`
    select unit_low_id as low, unit_high_id as high from duplicate_candidates
    where status = 'dismissed'
    ${list ? sql`and (unit_low_id in (${list}) or unit_high_id in (${list}))` : sql``}`);
  return new Set(rows.rows.map((r) => pairKey(Number(r.low), Number(r.high))));
}

export async function sweepDuplicates(
  database: Database,
  options: { tolerances: Tolerances; dryRun?: boolean },
): Promise<SweepResult> {
  const { tolerances } = options;
  const before = await loadUnits(database.db);
  const firstPairs = findDuplicates(before, tolerances);
  const planned = planMerges(before, firstPairs, {
    tolerances,
    dismissed: await dismissedPairs(database.db),
  });
  const sure = firstPairs.filter((p) => p.verdict === 'sure').length;

  if (options.dryRun) {
    const dropped = new Set(planned.map((m) => m.dropId));
    const left = firstPairs.filter(
      (p) =>
        !planned.some((m) => m.keepId === p.keepId && m.dropId === p.dropId) &&
        !dropped.has(p.keepId) &&
        !dropped.has(p.dropId),
    );
    return {
      scanned: before.length,
      sure,
      merged: planned.length,
      possible: left.length,
      added: 0,
      merges: planned,
    };
  }

  const merges: PlannedMerge[] = [];
  // Per kept unit: the units already merged into it in this run.
  const mergedInto = new Map<number, number[]>();
  for (const merge of planned) {
    const earlier = mergedInto.get(merge.keepId) ?? [];
    const done = await database.transaction(async (tx) => {
      // Check again under the lock, against the kept unit as it is NOW
      // (earlier merges of the group may have filled details or moved its
      // price) and against every unit already merged into it: each pair
      // must still be sure and never dismissed. Otherwise the pair is left
      // for Hassan (listed below as a possible duplicate).
      await tx.execute(UNITS_LOCK);
      const now = await loadUnits(tx, [merge.keepId, merge.dropId]);
      const keep = now.find((u) => u.id === merge.keepId);
      const drop = now.find((u) => u.id === merge.dropId);
      if (!keep || !drop) return false;
      // Units merged earlier keep their own fields; their messages now
      // belong to the kept unit, whose own list covers the sibling rule.
      const folded = (earlier.length > 0 ? await loadUnits(tx, earlier, ['merged']) : []).map(
        (u) => ({ ...u, status: 'active', messageIds: [] }),
      );
      const dismissed = await dismissedPairs(tx, [drop.id]);
      const check = { tolerances, dismissed };
      if (![keep, ...folded].every((other) => mayAutoMerge(other, drop, check))) return false;
      try {
        return await mergeUnits(tx, keep.id, drop.id, merge.reason, { automatic: true });
      } catch (error) {
        if (error instanceof MergeRefused) return false;
        throw error;
      }
    });
    if (done) {
      merges.push(merge);
      mergedInto.set(merge.keepId, [...earlier, merge.dropId]);
    }
  }

  const after = await loadUnits(database.db);
  const pairs = findDuplicates(after, tolerances);
  let added = 0;
  if (pairs.length > 0) {
    // Postgres takes at most 65,535 values per statement: 1,000 pairs at a time.
    for (let i = 0; i < pairs.length; i += 1000) {
      const rows = await database.db
        .insert(duplicateCandidates)
        .values(
          pairs.slice(i, i + 1000).map((p) => ({
            unitLowId: Math.min(p.keepId, p.dropId),
            unitHighId: Math.max(p.keepId, p.dropId),
            reason: p.reason,
          })),
        )
        .onConflictDoNothing({
          target: [duplicateCandidates.unitLowId, duplicateCandidates.unitHighId],
        })
        .returning({ id: duplicateCandidates.id });
      added += rows.length;
    }
  }
  return {
    scanned: before.length,
    sure,
    merged: merges.length,
    possible: pairs.length,
    added,
    merges,
  };
}
