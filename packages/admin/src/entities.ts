import {
  cities,
  developers,
  entityAliases,
  projects,
  units,
  type Database,
  type Db,
} from '@reb/db';
import { normalizeName } from '@reb/normalize';
import {
  englishNameFor,
  englishNameNeeded,
  entitiesWithoutEnglish,
  type EnglishNameSuggestion,
} from '@reb/pipeline';
import { hasArabic } from '@reb/schema';
import { and, asc, eq, ilike, or, sql } from 'drizzle-orm';
import { NotFoundError } from './review.ts';

/**
 * Managing canonical cities, developers and projects and their spellings
 * from the admin page (until now: the seed file).
 */

export type EntityKind = 'city' | 'developer' | 'project';

const TABLES = { city: cities, developer: developers, project: projects } as const;
const aliasColumn = (kind: EntityKind) =>
  kind === 'city'
    ? entityAliases.cityId
    : kind === 'developer'
      ? entityAliases.developerId
      : entityAliases.projectId;
const unitColumn = (kind: EntityKind) =>
  kind === 'city' ? units.cityId : kind === 'developer' ? units.developerId : units.projectId;

export interface EntityView {
  id: number;
  nameEn: string;
  nameAr: string;
  developerId?: number;
  cityId?: number;
  aliases: { id: number; alias: string; source: string; reviewUnitId: number | null }[];
  unitCount: number;
}

export async function listEntities(
  db: Db,
  kind: EntityKind,
  search?: string,
): Promise<EntityView[]> {
  const table = TABLES[kind];
  const query = search?.trim();
  const rows = await db
    .select()
    .from(table)
    .where(
      query ? or(ilike(table.nameEn, `%${query}%`), ilike(table.nameAr, `%${query}%`)) : undefined,
    )
    .orderBy(asc(table.nameEn));
  const column = aliasColumn(kind);
  const aliases = await db
    .select({
      id: entityAliases.id,
      alias: entityAliases.alias,
      source: entityAliases.source,
      reviewUnitId: entityAliases.reviewUnitId,
      owner: column,
    })
    .from(entityAliases)
    .where(sql`${column} is not null`);
  const counts = await db
    .select({ owner: unitColumn(kind), count: sql<number>`count(*)::int` })
    .from(units)
    .groupBy(unitColumn(kind));
  return rows.map((row) => ({
    id: row.id,
    nameEn: row.nameEn,
    nameAr: row.nameAr,
    ...('developerId' in row ? { developerId: row.developerId, cityId: row.cityId } : {}),
    aliases: aliases
      .filter((a) => a.owner === row.id)
      .map(({ id, alias, source, reviewUnitId }) => ({ id, alias, source, reviewUnitId })),
    unitCount: counts.find((c) => c.owner === row.id)?.count ?? 0,
  }));
}

/** Adds a spelling. Returns false if the same spelling already points at this entity. */
export async function addAlias(
  db: Db,
  kind: EntityKind,
  entityId: number,
  alias: string,
  options: { source?: 'manual' | 'review'; reviewUnitId?: number } = {},
): Promise<boolean> {
  const aliasNormalized = normalizeName(alias);
  if (!aliasNormalized) throw new Error('The alias is empty after normalization');
  const owner =
    kind === 'city'
      ? { cityId: entityId }
      : kind === 'developer'
        ? { developerId: entityId }
        : { projectId: entityId };
  const inserted = await db
    .insert(entityAliases)
    .values({
      alias: alias.trim(),
      aliasNormalized,
      source: options.source ?? 'manual',
      // Which unit's review taught us this spelling (shown on Places & names).
      reviewUnitId: options.reviewUnitId ?? null,
      ...owner,
    })
    .onConflictDoNothing()
    .returning({ id: entityAliases.id });
  return inserted.length > 0;
}

export async function removeAlias(db: Db, aliasId: number): Promise<void> {
  await db.delete(entityAliases).where(eq(entityAliases.id, aliasId));
}

/**
 * Exports are English only, so the English name of a city/area, developer
 * or project must be written in English letters. Used by every way of
 * adding or renaming an entity.
 */
export class EnglishNameError extends Error {
  override name = 'EnglishNameError';
}

/**
 * The English name is already another entity's (a name is unique per
 * kind). Named `ConflictError` so the API answers 409 with this message.
 */
export class EntityConflictError extends Error {
  override name = 'ConflictError';
}

/**
 * Runs a write that sets an English name; when the database says the name
 * is taken, says which entity has it, so the owner can merge the two.
 */
async function withNameConflict<T>(
  db: Db,
  kind: EntityKind,
  nameEn: string,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    if (e.code !== '23505' && e.cause?.code !== '23505') throw error;
    const table = TABLES[kind];
    const [other] = await db
      .select({ id: table.id })
      .from(table)
      .where(sql`lower(${table.nameEn}) = lower(${nameEn.trim()})`)
      .limit(1);
    throw new EntityConflictError(
      other
        ? `‘${nameEn.trim()}’ already exists as ${kind} #${other.id}: merge them in Places & names`
        : `‘${nameEn.trim()}’ is already used by another ${kind}: merge them in Places & names`,
    );
  }
}

function assertEnglish(nameEn: string): void {
  if (!nameEn.trim()) throw new EnglishNameError('The English name is empty');
  if (hasArabic(nameEn))
    throw new EnglishNameError(
      'The English name has Arabic letters: write its English name (the Arabic name goes in the Arabic field)',
    );
}

export async function createEntity(
  db: Db,
  kind: EntityKind,
  input: { nameEn: string; nameAr: string; developerId?: number; cityId?: number },
): Promise<number> {
  assertEnglish(input.nameEn);
  let id: number | undefined;
  if (kind === 'project') {
    if (!input.developerId || !input.cityId)
      throw new Error('A project needs a developer and a city');
    const developerId = input.developerId;
    const cityId = input.cityId;
    [{ id }] = await withNameConflict(
      db,
      kind,
      input.nameEn,
      async () =>
        (await db
          .insert(projects)
          .values({
            nameEn: input.nameEn.trim(),
            nameAr: input.nameAr.trim(),
            developerId,
            cityId,
          })
          .returning({ id: projects.id })) as [{ id: number }],
    );
  } else {
    const table = TABLES[kind];
    [{ id }] = await withNameConflict(
      db,
      kind,
      input.nameEn,
      async () =>
        (await db
          .insert(table)
          .values({ nameEn: input.nameEn.trim(), nameAr: input.nameAr.trim() })
          .returning({ id: table.id })) as [{ id: number }],
    );
  }
  await addAlias(db, kind, id, input.nameEn);
  await addAlias(db, kind, id, input.nameAr);
  return id;
}

export async function renameEntity(
  db: Db,
  kind: EntityKind,
  id: number,
  input: { nameEn?: string; nameAr?: string },
): Promise<void> {
  const table = TABLES[kind];
  if (input.nameEn?.trim()) {
    // An unchanged name is let through, so the Arabic name of an entity
    // still waiting for its English name can be edited.
    const [current] = await db.select({ nameEn: table.nameEn }).from(table).where(eq(table.id, id));
    if (current?.nameEn !== input.nameEn.trim()) assertEnglish(input.nameEn);
  }
  const set: Record<string, string> = {};
  if (input.nameEn?.trim()) set.nameEn = input.nameEn.trim();
  if (input.nameAr?.trim()) set.nameAr = input.nameAr.trim();
  if (Object.keys(set).length === 0) return;
  const updated = await withNameConflict(db, kind, set.nameEn ?? '', () =>
    db.update(table).set(set).where(eq(table.id, id)).returning({ id: table.id }),
  );
  if (updated.length === 0) throw new NotFoundError(`${kind} ${id} not found`);
  // the new names become spellings too, so messages using them still match
  for (const name of Object.values(set)) await addAlias(db, kind, id, name);
}

/**
 * Merges a duplicate entity into the right one: its units, projects (for a
 * city or developer) and spellings move over, then the duplicate is
 * deleted. One transaction: it happens completely or not at all.
 */
export async function mergeEntities(
  database: Database,
  kind: EntityKind,
  fromId: number,
  intoId: number,
): Promise<void> {
  if (fromId === intoId) throw new Error('Cannot merge an entity into itself');
  await database.transaction(async (tx) => {
    const table = TABLES[kind];
    const found = await tx
      .select({ id: table.id })
      .from(table)
      .where(or(eq(table.id, fromId), eq(table.id, intoId)));
    if (found.length !== 2) throw new NotFoundError(`${kind} ${fromId} or ${intoId} not found`);

    await tx
      .update(units)
      .set({
        [kind === 'city' ? 'cityId' : kind === 'developer' ? 'developerId' : 'projectId']: intoId,
      })
      .where(eq(unitColumn(kind), fromId));
    if (kind !== 'project') {
      const column = kind === 'city' ? projects.cityId : projects.developerId;
      await tx
        .update(projects)
        .set({ [kind === 'city' ? 'cityId' : 'developerId']: intoId })
        .where(eq(column, fromId));
    }
    const column = aliasColumn(kind);
    const moving = await tx.select().from(entityAliases).where(eq(column, fromId));
    const owner = (id: number) =>
      kind === 'city'
        ? { cityId: id }
        : kind === 'developer'
          ? { developerId: id }
          : { projectId: id };
    for (const alias of moving) {
      await tx
        .insert(entityAliases)
        .values({
          alias: alias.alias,
          aliasNormalized: alias.aliasNormalized,
          source: alias.source,
          ...owner(intoId),
        })
        .onConflictDoNothing();
    }
    await tx.delete(entityAliases).where(and(eq(column, fromId)));
    await tx.delete(table).where(eq(table.id, fromId));
  });
}

/** One entity that still needs an English name, with the web search's suggestion if there is one. */
export interface EnglishNeeded {
  kind: EntityKind;
  id: number;
  nameEn: string;
  nameAr: string;
  /** The Arabic name that was searched. */
  arabicName: string;
  unitCount: number;
  suggestion: EnglishNameSuggestion | null;
}

/**
 * Every city/area, developer and project whose English name is missing or
 * has Arabic letters, most-used first, with what the web search found for
 * it (a suggestion only: nothing is applied until Hassan clicks Use).
 */
export async function listEnglishNeeded(db: Db): Promise<EnglishNeeded[]> {
  const entities = await entitiesWithoutEnglish(db);
  const out: EnglishNeeded[] = [];
  for (const entity of entities) {
    const arabicName = englishNameNeeded(entity);
    if (!arabicName) continue;
    const [{ count }] = (await db
      .select({ count: sql<number>`count(*)::int` })
      .from(units)
      .where(eq(unitColumn(entity.kind), entity.id))) as [{ count: number }];
    out.push({
      ...entity,
      arabicName,
      unitCount: count,
      suggestion: await englishNameFor(db, entity.kind, arabicName),
    });
  }
  return out.sort((a, b) => b.unitCount - a.unitCount || a.id - b.id);
}

/**
 * "Use": sets the English name. The Arabic name it replaced stays as the
 * Arabic name and as a spelling, so messages written in Arabic still match.
 */
export async function useEnglishName(
  db: Db,
  kind: EntityKind,
  id: number,
  englishName: string,
): Promise<void> {
  assertEnglish(englishName);
  const table = TABLES[kind];
  const [row] = await db
    .select({ nameEn: table.nameEn, nameAr: table.nameAr })
    .from(table)
    .where(eq(table.id, id));
  if (!row) throw new NotFoundError(`${kind} ${id} not found`);
  const arabic = englishNameNeeded(row);
  const set: Record<string, string> = { nameEn: englishName.trim() };
  // The Arabic field takes the Arabic name when it has none of its own.
  if (arabic && !hasArabic(row.nameAr)) set.nameAr = arabic;
  await withNameConflict(db, kind, englishName, () =>
    db.update(table).set(set).where(eq(table.id, id)),
  );
  await addAlias(db, kind, id, englishName);
  if (arabic) await addAlias(db, kind, id, arabic);
}
