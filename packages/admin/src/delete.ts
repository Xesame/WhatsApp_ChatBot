import { type Database } from '@reb/db';
import { UNITS_LOCK } from '@reb/pipeline';
import { sql } from 'drizzle-orm';
import { audit } from './audit.ts';

/**
 * "Delete" on the Listings and Review pages (Hassan, 30 Nov 2026): the listing
 * is removed for good. His choice: if a broker posts the same unit again, it
 * comes back as a NEW listing, so nothing is kept in the background to
 * recognise it.
 *
 * What goes: the unit, and through the database's own `on delete cascade`
 * its sources links, price history, payment plans, firm notes and duplicate
 * pairs. Units the daily sweep merged INTO it (status `merged`, pointing at it
 * with `merged_into_id`) are copies of the same offering, so they go too;
 * otherwise they would be left pointing at nothing.
 *
 * What stays: the WhatsApp messages themselves, and Review corrections
 * (their `unit_id` becomes empty) because the bot learns from them.
 */

/** Most listings one request may delete (the Listings page shows at most 100 a page). */
export const MAX_DELETE = 200;

export async function deleteUnits(
  database: Database,
  ids: readonly number[],
  who: { userId: string | null; ipAddress?: string | null },
): Promise<{ deleted: number[] }> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return { deleted: [] };
  if (wanted.length > MAX_DELETE) throw new RangeError(`At most ${MAX_DELETE} listings at a time`);

  return database.transaction(async (tx) => {
    // Same lock as reading a new message and merging duplicates, so a message
    // being read right now can't attach itself to a unit we are removing.
    await tx.execute(UNITS_LOCK);
    const idList = sql.join(
      wanted.map((id) => sql`${id}`),
      sql`, `,
    );
    // The chosen units plus everything merged into them (merges can chain:
    // C into B, B into A).
    const result = await tx.execute<{ id: string }>(sql`
      with recursive doomed(id) as (
        select id from units where id in (${idList})
        union
        select u.id from units u join doomed d on u.merged_into_id = d.id
      )
      delete from units where id in (select id from doomed)
      returning id`);
    const gone = result.rows.map((r) => Number(r.id)).sort((a, b) => a - b);
    // Pressing Delete twice (or on a listing already gone) changes nothing.
    if (gone.length === 0) return { deleted: [] };
    const deleted = gone.filter((id) => wanted.includes(id));
    await audit(tx, {
      userId: who.userId,
      action: 'units.delete',
      target: deleted.map((id) => `unit:${id}`).join(','),
      details: { deleted, alsoRemovedMergedCopies: gone.filter((id) => !wanted.includes(id)) },
      ipAddress: who.ipAddress ?? null,
    });
    return { deleted };
  });
}
