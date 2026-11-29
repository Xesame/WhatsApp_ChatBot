import {
  auditLog,
  duplicateCandidates,
  entityAliases,
  firmNotes,
  reviewCorrections,
  unitPaymentPlans,
  unitPrices,
  units,
  type Db,
} from '@reb/db';
import { snapshotOf } from '@reb/dedup';
import type { WrittenNames } from '@reb/normalize';
import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { DESCRIPTIVE_FIELDS, UNITS_LOCK } from './apply.ts';

type UnitRow = typeof units.$inferSelect;

/** Details that say which unit it is: filling one on an approved unit sends it back to Review. */
const IDENTITY_FIELDS = ['floor', 'building', 'unitCode'] as const;

/** A merge that cannot be done (a unit gone, sold, already merged elsewhere). */
export class MergeRefused extends Error {
  // The API answers 409 for this name.
  override name = 'ConflictError';
}

export interface MergeOptions {
  /** Who merged: a person in the console, or null for the daily sweep. */
  userId?: string | null;
  /** True when the daily sweep merged it without asking (shown under "Merged automatically"). */
  automatic?: boolean;
  /** For the audit row, when a person merged from the console. */
  ipAddress?: string | null;
}

/** True when Hassan approved the unit in Review and it has not been flagged since. */
async function isApproved(tx: Db, unit: UnitRow): Promise<boolean> {
  if (unit.needsReview) return false;
  const [row] = await tx
    .select({ id: reviewCorrections.id })
    .from(reviewCorrections)
    .where(and(eq(reviewCorrections.unitId, unit.id), eq(reviewCorrections.action, 'approve')))
    .limit(1);
  return row !== undefined;
}

/**
 * Folds unit `dropId` into unit `keepId`, inside the caller's transaction,
 * under the same lock as `applyExtraction` (so no message is matched against
 * a half-merged unit). Nothing is lost:
 *
 * - every source message, price row, payment plan, review correction, firm
 *   note and remembered spelling of the dropped unit now belongs to the kept
 *   one (a message both had is kept once);
 * - the kept unit's price is the latest observed across both histories, and
 *   its first / last seen dates span both;
 * - details the kept unit lacks (floor, size, bedrooms...) are filled in from
 *   the dropped one; what the kept unit already says wins;
 * - the dropped unit stays in the table with status `merged` and
 *   `merged_into_id`, so an old link or note still finds its way. It is never
 *   shown to firms or exported.
 *
 * Waiting for review: when Hassan approved the kept unit, it stays approved
 * (its checked values are the ones kept; the dropped unit only adds history
 * and fills empty details), unless the merge gave it a floor, building or
 * unit code it did not have: those say WHICH unit it is, so it goes back to
 * Review ("Details added from merged unit N; please check"). Other empty
 * fields (finishing, delivery year...) are filled silently. A kept unit
 * Hassan never approved waits if either of the two waited, with both
 * units' reasons.
 *
 * Idempotent: merging a pair that is already merged does nothing and
 * returns false. Writes a `dedup.merge` audit row with both ids and the reason.
 */
export async function mergeUnits(
  tx: Db,
  keepId: number,
  dropId: number,
  reason: string,
  options: MergeOptions = {},
): Promise<boolean> {
  if (keepId === dropId) throw new MergeRefused('A unit cannot be merged into itself');
  await tx.execute(UNITS_LOCK);
  const rows = await tx
    .select()
    .from(units)
    .where(inArray(units.id, [keepId, dropId]))
    .for('update');
  const keep = rows.find((r) => r.id === keepId);
  const drop = rows.find((r) => r.id === dropId);
  if (!keep || !drop) throw new MergeRefused('One of the two units no longer exists');
  if (drop.status === 'merged' && drop.mergedIntoId === keepId) return false;
  for (const unit of [keep, drop]) {
    if (unit.status === 'merged')
      throw new MergeRefused(`Unit ${unit.id} was already merged into unit ${unit.mergedIntoId}`);
    if (unit.status !== 'active' && unit.status !== 'stale')
      throw new MergeRefused(`Unit ${unit.id} is ${unit.status}; only units on offer are merged`);
  }
  const keptApproved = await isApproved(tx, keep);

  // Sources: the key of unit_sources is (unit, message), with one role. A
  // message both units had is kept once, with the KEPT unit's role (say
  // `listing`, when the dropped unit had it only as a `price_update`):
  // "on conflict do nothing" keeps the existing row.
  await tx.execute(sql`
    insert into unit_sources (unit_id, message_id, role, created_at)
    select ${keepId}, message_id, role, created_at from unit_sources where unit_id = ${dropId}
    on conflict do nothing`);
  await tx.execute(sql`delete from unit_sources where unit_id = ${dropId}`);

  // Price history: every row moves; the order is by observed time, so the
  // histories interleave by themselves.
  await tx.update(unitPrices).set({ unitId: keepId }).where(eq(unitPrices.unitId, dropId));

  // Payment plans: the newest source wins (plans.ts), so moving the rows is
  // enough. A message whose plans both units stored would show twice, so the
  // dropped unit's copy of it goes.
  const keptPlanMessages = tx
    .selectDistinct({ id: unitPaymentPlans.sourceMessageId })
    .from(unitPaymentPlans)
    .where(and(eq(unitPaymentPlans.unitId, keepId), isNotNull(unitPaymentPlans.sourceMessageId)));
  await tx
    .delete(unitPaymentPlans)
    .where(
      and(
        eq(unitPaymentPlans.unitId, dropId),
        inArray(unitPaymentPlans.sourceMessageId, keptPlanMessages),
      ),
    );
  await tx
    .update(unitPaymentPlans)
    .set({ unitId: keepId })
    .where(eq(unitPaymentPlans.unitId, dropId));

  await tx
    .update(reviewCorrections)
    .set({ unitId: keepId })
    .where(eq(reviewCorrections.unitId, dropId));
  await tx.update(firmNotes).set({ unitId: keepId }).where(eq(firmNotes.unitId, dropId));
  await tx
    .update(entityAliases)
    .set({ reviewUnitId: keepId })
    .where(eq(entityAliases.reviewUnitId, dropId));
  await moveCandidates(tx, keepId, dropId);

  // The kept unit after the merge.
  const [latest] = await tx
    .select()
    .from(unitPrices)
    .where(eq(unitPrices.unitId, keepId))
    .orderBy(desc(unitPrices.observedAt), desc(unitPrices.id))
    .limit(1);
  const fill: Record<string, unknown> = {};
  for (const field of [...DESCRIPTIVE_FIELDS, 'unitCode'] as const) {
    if (keep[field] === null && drop[field] !== null) fill[field] = drop[field];
  }
  const identityFilled = IDENTITY_FIELDS.some((field) => field in fill);
  const recheck = keptApproved && identityFilled;
  const waits = recheck || (!keptApproved && (keep.needsReview || drop.needsReview));
  const reasons = recheck
    ? [
        ...new Set([
          ...keep.reviewReasons,
          `Details added from merged unit ${dropId}; please check`,
        ]),
      ]
    : [
        ...new Set([
          ...(keep.needsReview ? keep.reviewReasons : []),
          ...(drop.needsReview ? drop.reviewReasons : []),
        ]),
      ];
  await tx
    .update(units)
    .set({
      ...fill,
      ...(latest ? snapshotOf(latest) : {}),
      status: keep.status === 'active' || drop.status === 'active' ? 'active' : 'stale',
      firstSeenAt: keep.firstSeenAt < drop.firstSeenAt ? keep.firstSeenAt : drop.firstSeenAt,
      lastSeenAt: keep.lastSeenAt > drop.lastSeenAt ? keep.lastSeenAt : drop.lastSeenAt,
      readyToMove: keep.readyToMove || drop.readyToMove,
      needsReview: waits,
      reviewReasons: waits ? reasons : keep.reviewReasons,
      confidence: keptApproved ? keep.confidence : Math.max(keep.confidence, drop.confidence),
      flaggedOnArrival: keep.flaggedOnArrival || drop.flaggedOnArrival,
      extras: mergeExtras(keep.extras, drop.extras),
    })
    .where(eq(units.id, keepId));
  await tx
    .update(units)
    .set({ status: 'merged', mergedIntoId: keepId, needsReview: false, soldByMessageId: null })
    .where(eq(units.id, dropId));

  await tx.insert(auditLog).values({
    userId: options.userId ?? null,
    action: 'dedup.merge',
    target: `unit:${keepId}`,
    details: { keepId, dropId, reason, automatic: options.automatic ?? false },
    ipAddress: options.ipAddress ?? null,
  });
  return true;
}

/**
 * Duplicate candidates that name the dropped unit: the pair with the kept
 * unit is settled ("merged"); a pair Hassan dismissed is carried over to the
 * kept unit, so the sweep does not ask again; other waiting pairs go (the
 * next sweep compares the kept unit afresh).
 */
async function moveCandidates(tx: Db, keepId: number, dropId: number): Promise<void> {
  const [low, high] = keepId < dropId ? [keepId, dropId] : [dropId, keepId];
  await tx
    .update(duplicateCandidates)
    .set({ status: 'merged', decidedAt: new Date() })
    .where(and(eq(duplicateCandidates.unitLowId, low), eq(duplicateCandidates.unitHighId, high)));
  await tx.execute(sql`
    insert into duplicate_candidates (unit_low_id, unit_high_id, status, reason, found_at, decided_at)
    select least(${keepId}::bigint, other), greatest(${keepId}::bigint, other), 'dismissed', reason, found_at, decided_at
    from (
      select case when unit_low_id = ${dropId} then unit_high_id else unit_low_id end as other,
        reason, found_at, decided_at
      from duplicate_candidates
      where status = 'dismissed' and (unit_low_id = ${dropId} or unit_high_id = ${dropId})
    ) d
    where other <> ${keepId}
    on conflict (unit_low_id, unit_high_id) do update set status = 'dismissed'`);
  await tx
    .delete(duplicateCandidates)
    .where(
      and(
        eq(duplicateCandidates.status, 'pending'),
        or(eq(duplicateCandidates.unitLowId, dropId), eq(duplicateCandidates.unitHighId, dropId)),
      ),
    );
}

/** The kept unit's extras, with every spelling of the names seen on either unit. */
function mergeExtras(keep: unknown, drop: unknown): Record<string, unknown> {
  const a = (keep ?? {}) as Record<string, unknown> & { written?: Partial<WrittenNames> };
  const b = (drop ?? {}) as Record<string, unknown> & { written?: Partial<WrittenNames> };
  if (!a.written && !b.written) return a;
  const union = (x: string[] = [], y: string[] = []) => [...new Set([...x, ...y])];
  return {
    ...a,
    written: {
      developer: union(a.written?.developer, b.written?.developer),
      project: union(a.written?.project, b.written?.project),
      city: union(a.written?.city, b.written?.city),
    },
  };
}
