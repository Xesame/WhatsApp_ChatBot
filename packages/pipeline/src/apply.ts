import { messages, unitPaymentPlans, unitPrices, units, unitSources, type Db } from '@reb/db';
import {
  applyObservation,
  findMatch,
  pickTargets,
  priceChanged,
  snapshotOf,
  type PriceSnapshot,
  type Tolerances,
} from '@reb/dedup';
import { isLearnedPriceReason, type WrittenNames } from '@reb/normalize';
import type { MessageIntent, Unit } from '@reb/schema';
import { and, desc, eq, inArray, max, min, ne, sql } from 'drizzle-orm';
import {
  currentPlans,
  DISCOUNT_CHECK_REASON,
  PLANS_CHECK_REASON,
  plansHaveAmounts,
  writePlans,
} from './plans.ts';

type UnitRow = typeof units.$inferSelect;
type Role = (typeof unitSources.$inferInsert)['role'];

export interface ApplyInput {
  message: Pick<
    typeof messages.$inferSelect,
    'id' | 'groupId' | 'sentAt' | 'quotedWaMessageId' | 'editOfWaMessageId'
  >;
  intent: Exclude<MessageIntent, 'not_relevant'>;
  units: Unit[];
  extractionRunId: number | null;
  tolerances: Tolerances;
}

export interface ApplyResult {
  created: number[];
  merged: number[];
  priceChanged: number[];
  sold: number[];
  /** Plain-English problems (unmatched update, ambiguous reply), for the message's error column. */
  notes: string[];
}

/** Fields that describe the unit itself; a repost fills them in when they were unknown. */
export const DESCRIPTIVE_FIELDS = [
  'category',
  'developerId',
  'cityId',
  'floor',
  'building',
  'finishingSpecs',
  'minArea',
  'maxArea',
  'landArea',
  'gardenArea',
  'outdoorArea',
  'deliveryYear',
  'maintenance',
  'maintenanceCurrency',
  'bedrooms',
  'bathrooms',
  'notes',
] as const satisfies readonly (keyof Unit & keyof UnitRow)[];

/**
 * The lock every change to which units exist takes (matching a message,
 * merging duplicates), held until the transaction ends.
 */
export const UNITS_LOCK = sql`select pg_advisory_xact_lock(hashtext('reb:units'))`;

/**
 * Steps 7 and 8 of the pipeline (dedup, merge, price history, sold) for one
 * message, inside the caller's transaction.
 *
 * Idempotent: whatever this message did before (sources, price rows, a sold
 * mark, units it alone created) is undone first, then applied again. So
 * reprocessing a message after a prompt change never duplicates anything.
 *
 * One advisory lock serializes this step across workers, so the same flyer
 * arriving in three groups at once can't create three units. The step is
 * short (no model calls inside), so the lock costs nothing noticeable.
 */
export async function applyExtraction(tx: Db, input: ApplyInput): Promise<ApplyResult> {
  await tx.execute(UNITS_LOCK);
  await retract(tx, input.message.id);

  const result: ApplyResult = { created: [], merged: [], priceChanged: [], sold: [], notes: [] };
  if (input.intent === 'listing') {
    const used = new Set<number>();
    for (const unit of input.units) {
      const candidates = (await candidatesFor(tx, unit)).filter((c) => !used.has(c.id));
      const match = findMatch(candidates, unit, input.tolerances);
      if (match) {
        used.add(match.id);
        await merge(tx, match, unit, input, 'listing', result);
        result.merged.push(match.id);
      } else {
        const id = await create(tx, unit, input);
        used.add(id);
        result.created.push(id);
      }
    }
    return result;
  }

  // Price updates and sold notices change units that already exist.
  const quoted = await quotedUnits(tx, input.message);
  const updates: Partial<Unit>[] = input.units.length > 0 ? input.units : [{}];
  for (const update of updates) {
    let targets: UnitRow[];
    if (quoted.length > 0) {
      const picked = pickTargets(quoted, update, input.tolerances);
      if (picked.ambiguous) {
        result.notes.push(
          `${input.intent}: the earlier message has ${quoted.length} units and this one does not say which; flagged for review`,
        );
        await flag(
          tx,
          picked.targets.length > 0 ? picked.targets : quoted,
          `Possible ${input.intent} in message ${input.message.id} (unclear which unit)`,
        );
        continue;
      }
      targets = picked.targets;
    } else if (update.projectId != null) {
      const match = findMatch(
        await candidatesFor(tx, update as Unit),
        update as Unit,
        input.tolerances,
      );
      targets = match ? [match] : [];
    } else {
      // No project named ("the Palm Hills 130 m flat is sold"): look among the
      // developer's units of that type, and act only when exactly one fits.
      const fits = await developerMatches(tx, update, input.tolerances);
      if (fits.length > 1) {
        result.notes.push(
          `${input.intent}: ${fits.length} units could be meant; flagged for review`,
        );
        await flag(
          tx,
          fits,
          `Possible ${input.intent} in message ${input.message.id} (unclear which unit)`,
        );
        continue;
      }
      targets = fits;
    }
    if (targets.length === 0) {
      result.notes.push(`${input.intent}: no matching unit found`);
      continue;
    }
    for (const target of targets) {
      if (input.intent === 'sold') {
        await tx
          .update(units)
          .set({
            status: 'sold',
            soldByMessageId: input.message.id,
            lastSeenAt: sql`greatest(${units.lastSeenAt}, ${input.message.sentAt.toISOString()}::timestamptz)`,
          })
          .where(eq(units.id, target.id));
        await addSource(tx, target.id, input.message.id, 'sold');
        result.sold.push(target.id);
      } else {
        await merge(tx, target, update, input, 'price_update', result);
      }
    }
  }
  return result;
}

/** Active or stale units of the same project and type: the only possible matches. */
async function candidatesFor(
  tx: Db,
  unit: Pick<Unit, 'projectId' | 'unitType'>,
): Promise<UnitRow[]> {
  if (unit.projectId === null || unit.unitType === null) return [];
  return tx
    .select()
    .from(units)
    .where(
      and(
        eq(units.projectId, unit.projectId),
        eq(units.unitType, unit.unitType),
        inArray(units.status, ['active', 'stale']),
      ),
    );
}

/**
 * For an update that names a developer but no project: the developer's units
 * of the same type that would match if the update were about their project.
 */
async function developerMatches(
  tx: Db,
  update: Partial<Unit>,
  tolerances: Tolerances,
): Promise<UnitRow[]> {
  if (update.developerId == null || update.unitType == null) return [];
  if (update.minArea == null && update.maxArea == null && update.bedrooms == null) return [];
  const rows = await tx
    .select()
    .from(units)
    .where(
      and(
        eq(units.developerId, update.developerId),
        eq(units.unitType, update.unitType),
        inArray(units.status, ['active', 'stale']),
      ),
    );
  return rows.filter(
    (row) => findMatch([row], { ...update, projectId: row.projectId } as Unit, tolerances) !== null,
  );
}

/** Units that came from the message this one replies to (or edits). */
async function quotedUnits(tx: Db, message: ApplyInput['message']): Promise<UnitRow[]> {
  const waId = message.quotedWaMessageId ?? message.editOfWaMessageId;
  if (!waId) return [];
  const rows = await tx
    .select({ unit: units })
    .from(unitSources)
    .innerJoin(messages, eq(messages.id, unitSources.messageId))
    .innerJoin(units, eq(units.id, unitSources.unitId))
    .where(
      and(
        eq(messages.groupId, message.groupId),
        eq(messages.waMessageId, waId),
        ne(units.status, 'withdrawn'),
      ),
    );
  return rows.map((r) => r.unit);
}

async function addSource(tx: Db, unitId: number, messageId: number, role: Role): Promise<void> {
  await tx.insert(unitSources).values({ unitId, messageId, role }).onConflictDoNothing();
}

async function addPriceRow(
  tx: Db,
  unitId: number,
  snapshot: PriceSnapshot,
  observedAt: Date,
  messageId: number,
) {
  await tx
    .insert(unitPrices)
    .values({ unitId, ...snapshot, observedAt, sourceMessageId: messageId });
}

async function create(tx: Db, unit: Unit, input: ApplyInput): Promise<number> {
  const { sentAt, id: messageId } = input.message;
  // Plans live in their own table, one row per plan.
  const { paymentPlans, ...columns } = unit;
  const [row] = await tx
    .insert(units)
    .values({
      ...columns,
      firstSeenAt: sentAt,
      lastSeenAt: sentAt,
      extractionRunId: input.extractionRunId,
      flaggedOnArrival: unit.needsReview,
    })
    .returning({ id: units.id });
  if (!row) throw new Error('Failed to create unit');
  await addSource(tx, row.id, messageId, 'listing');
  await writePlans(tx, row.id, paymentPlans, input.message);
  if (unit.minPrice !== null || unit.maxPrice !== null) {
    await addPriceRow(tx, row.id, snapshotOf(unit), sentAt, messageId);
  }
  return row.id;
}

/**
 * Adds a message to an existing unit: records the source, fills in details
 * the unit didn't have, and writes a price row if the terms changed. The
 * unit's own price columns follow the most recent observation, so a late
 * reprocessed older message adds history without overwriting today's price.
 */
async function merge(
  tx: Db,
  existing: UnitRow,
  incoming: Partial<Unit>,
  input: ApplyInput,
  role: Role,
  result: ApplyResult,
): Promise<void> {
  const { sentAt, id: messageId } = input.message;
  await addSource(tx, existing.id, messageId, role);

  const fill: Partial<Pick<UnitRow, (typeof DESCRIPTIVE_FIELDS)[number]>> = {};
  if (role === 'listing') {
    for (const field of DESCRIPTIVE_FIELDS) {
      if (existing[field] === null && incoming[field] != null) {
        (fill as Record<string, unknown>)[field] = incoming[field];
      }
    }
  }

  const [latest] = await tx
    .select({ observedAt: max(unitPrices.observedAt) })
    .from(unitPrices)
    .where(eq(unitPrices.unitId, existing.id));
  const current = snapshotOf(existing);
  const next = applyObservation(current, incoming);
  const isNewest = !latest?.observedAt || sentAt >= latest.observedAt;
  const changed =
    priceChanged(current, next) ||
    (!latest?.observedAt && (next.minPrice !== null || next.maxPrice !== null));
  if (changed) {
    await addPriceRow(tx, existing.id, next, sentAt, messageId);
    result.priceChanged.push(existing.id);
  }

  // Plans: a message that states them adds its rows (the newest source wins,
  // see plans.ts). One that changes today's price without stating plans
  // leaves them, but sends the unit back to Review when the plans hold
  // amounts (installments, plan totals) that may no longer fit the new price.
  const statesPlans = (incoming.paymentPlans ?? []).length > 0;
  await writePlans(tx, existing.id, incoming.paymentPlans, input.message);
  const priceMoved =
    next.minPrice !== current.minPrice ||
    next.maxPrice !== current.maxPrice ||
    next.priceCurrency !== current.priceCurrency;
  const checkPlans =
    changed &&
    isNewest &&
    priceMoved &&
    !statesPlans &&
    plansHaveAmounts(await currentPlans(tx, existing.id));

  // Every spelling seen for a name is kept (order kept, exact duplicates
  // removed) so a reviewer's answer can teach the bot all of them. Other
  // extras keys keep the existing unit's values.
  const union = (a: string[] = [], b: string[] = []) => [...new Set([...a, ...b])];
  const oldExtras = existing.extras as Record<string, unknown>;
  const oldWritten = (oldExtras as { written?: Partial<WrittenNames> }).written;
  const newWritten = (incoming.extras as { written?: Partial<WrittenNames> } | undefined)?.written;
  // The cash discount (price before, discount, price after) follows the
  // newest message that states one, like the price. A newer price with no
  // discount stated leaves the old one, but asks Review to check it: the
  // price after the discount was worked out from the old price.
  const incomingOffer = (incoming.extras as { cashOffer?: unknown } | undefined)?.cashOffer;
  const checkDiscount =
    changed && isNewest && priceMoved && incomingOffer === undefined && 'cashOffer' in oldExtras;
  const extras = {
    ...oldExtras,
    ...(incomingOffer !== undefined && isNewest ? { cashOffer: incomingOffer } : {}),
    ...(oldWritten || newWritten
      ? {
          written: {
            developer: union(oldWritten?.developer, newWritten?.developer),
            project: union(oldWritten?.project, newWritten?.project),
            city: union(oldWritten?.city, newWritten?.city),
          },
        }
      : {}),
  };

  // A learned price reason is never carried onto an existing unit by a repost:
  // Hassan may have approved it already. Everything else is kept as before.
  const incomingReasons = (incoming.reviewReasons ?? []).filter((r) => !isLearnedPriceReason(r));
  const incomingFlags =
    incoming.needsReview === true &&
    (incomingReasons.length > 0 || (incoming.confidence ?? 1) < 0.7);
  const reasons = [
    ...new Set([
      ...existing.reviewReasons,
      ...incomingReasons,
      ...(checkPlans ? [PLANS_CHECK_REASON] : []),
      ...(checkDiscount ? [DISCOUNT_CHECK_REASON] : []),
    ]),
  ];
  await tx
    .update(units)
    .set({
      ...fill,
      ...(changed && isNewest ? next : {}),
      readyToMove: existing.readyToMove || incoming.readyToMove === true,
      status: existing.status === 'stale' ? 'active' : existing.status,
      firstSeenAt: sql`least(${units.firstSeenAt}, ${sentAt.toISOString()}::timestamptz)`,
      lastSeenAt: sql`greatest(${units.lastSeenAt}, ${sentAt.toISOString()}::timestamptz)`,
      extractionRunId: input.extractionRunId ?? existing.extractionRunId,
      needsReview: existing.needsReview || incomingFlags || checkPlans || checkDiscount,
      reviewReasons: reasons,
      extras,
      confidence: Math.max(existing.confidence, incoming.confidence ?? 0),
    })
    .where(eq(units.id, existing.id));
}

async function flag(tx: Db, targets: UnitRow[], reason: string): Promise<void> {
  for (const target of targets) {
    await tx
      .update(units)
      .set({ needsReview: true, reviewReasons: [...new Set([...target.reviewReasons, reason])] })
      .where(eq(units.id, target.id));
  }
}

/**
 * Undoes everything a message did: its sources, its price rows, its payment
 * plans (the unit's plans fall back to the newest remaining source), a sold
 * mark it set, and units that only it created. Units that keep other sources get
 * their latest remaining price and their first/last-seen dates recomputed.
 * (Details a message filled in on an existing unit stay: they were true.)
 */
export async function retract(tx: Db, messageId: number): Promise<void> {
  const fromSources = await tx
    .select({ unitId: unitSources.unitId })
    .from(unitSources)
    .where(eq(unitSources.messageId, messageId));
  const fromPrices = await tx
    .select({ unitId: unitPrices.unitId })
    .from(unitPrices)
    .where(eq(unitPrices.sourceMessageId, messageId));
  const affected = [...new Set([...fromSources, ...fromPrices].map((r) => r.unitId))];

  await tx
    .update(units)
    .set({ status: 'active', soldByMessageId: null })
    .where(eq(units.soldByMessageId, messageId));
  await tx.delete(unitPaymentPlans).where(eq(unitPaymentPlans.sourceMessageId, messageId));
  if (affected.length === 0) return;
  await tx.delete(unitPrices).where(eq(unitPrices.sourceMessageId, messageId));
  await tx.delete(unitSources).where(eq(unitSources.messageId, messageId));

  for (const unitId of affected) {
    const [seen] = await tx
      .select({ first: min(messages.sentAt), last: max(messages.sentAt) })
      .from(unitSources)
      .innerJoin(messages, eq(messages.id, unitSources.messageId))
      .where(eq(unitSources.unitId, unitId));
    if (!seen?.first || !seen.last) {
      await tx.delete(units).where(eq(units.id, unitId));
      continue;
    }
    const [price] = await tx
      .select()
      .from(unitPrices)
      .where(eq(unitPrices.unitId, unitId))
      .orderBy(desc(unitPrices.observedAt), desc(unitPrices.id))
      .limit(1);
    await tx
      .update(units)
      .set({ firstSeenAt: seen.first, lastSeenAt: seen.last, ...(price ? snapshotOf(price) : {}) })
      .where(eq(units.id, unitId));
  }
}

/** Step 8 (lifecycle): active units not seen for `days` days become stale. */
export async function markStale(tx: Db, days: number, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - days * 24 * 3600 * 1000);
  const rows = await tx
    .update(units)
    .set({ status: 'stale' })
    .where(
      and(
        eq(units.status, 'active'),
        sql`${units.lastSeenAt} < ${cutoff.toISOString()}::timestamptz`,
      ),
    )
    .returning({ id: units.id });
  return rows.length;
}
