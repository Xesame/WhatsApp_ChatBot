import { cities, developers, englishNames, projects, type Db, type LookupSource } from '@reb/db';
import {
  apiKeysFrom,
  canSearch,
  englishNamePrompt,
  modelLabel,
  parseModelList,
  type ModelRef,
} from '@reb/llm';
import { normalizeName } from '@reb/normalize';
import { queueSettings, type PgBoss } from '@reb/queue';
import { englishNameResultSchema, hasArabic, type EnglishNameResult } from '@reb/schema';
import { and, eq, or, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  DEFAULT_LOOKUP_MODELS,
  extractionBusy,
  LOOKUP_MAX_ATTEMPTS,
  LOOKUP_WAIT_SECONDS,
  UNKNOWN_RETRY_DAYS,
  UNUSABLE_RETRY_DAYS,
} from './lookup.ts';
import { RetryableError, type PipelineDeps } from './steps.ts';

/**
 * Official English names from a live web search (the `name-english` queue).
 *
 * Exports are English only. A city/area, developer or project created from
 * an Arabic written name has no English name, so its export cell stays
 * blank until Hassan confirms one on Places & names. To help, we search the
 * web once for "the official English name of <kind> <Arabic name> in Egypt
 * real estate" and show the answer there as a suggestion (Use / Edit).
 * Nothing is ever applied by itself.
 *
 * Same rules as the project name lookups (lookup.ts): Gemini with Google
 * Search first, then Groq's browser search (LLM_LOOKUP_MODELS); proof of a
 * search is required, never memory; only the kind and the Arabic name are
 * sent; the job waits while extraction is busy and shares the worker's rate
 * limit; at most LOOKUP_MAX_ATTEMPTS runs per name.
 *
 * One answer per (kind, Arabic name). "Not found" is kept and asked again
 * after 30 days; an unreadable answer after one day. Safe to run again
 * (rule 6): a name with an answer that still counts is not searched again,
 * and saving overwrites the same row.
 */

export type EnglishNameKind = 'city' | 'developer' | 'project';

export interface EnglishNameJob {
  kind: EnglishNameKind;
  /** The Arabic name to search for. */
  name: string;
  /** Runs already used by earlier jobs for this name (see LOOKUP_MAX_ATTEMPTS). */
  attempt?: number;
}

/** One saved answer, as Places & names and the "+ New" form read it. */
export interface EnglishNameSuggestion {
  name: string;
  found: boolean;
  englishName: string | null;
  provider: 'gemini' | 'groq';
  sources: LookupSource[];
}

/**
 * The Arabic name to search for when an entity has no proper English name
 * (its `name_en` is empty or has Arabic letters), or null when it has one.
 */
export function englishNameNeeded(entity: { nameEn: string; nameAr: string }): string | null {
  if (entity.nameEn.trim() && !hasArabic(entity.nameEn)) return null;
  const arabic = hasArabic(entity.nameAr) ? entity.nameAr : entity.nameEn;
  return arabic.trim().slice(0, 200) || null;
}

/**
 * Whether any model in LLM_LOOKUP_MODELS can search the web and has its
 * API key, i.e. whether an English name search can run at all. The "+ New"
 * form asks, so it does not wait for an answer that will never come.
 */
export function englishNameSearchAvailable(settings: Record<string, unknown>): boolean {
  const models = parseModelList(
    typeof settings.LLM_LOOKUP_MODELS === 'string'
      ? settings.LLM_LOOKUP_MODELS
      : DEFAULT_LOOKUP_MODELS,
  );
  const keys = apiKeysFrom(settings);
  return models.some((m) => canSearch(m.provider) && Boolean(keys[m.provider]));
}

/** The job key: one waiting search per kind and name. */
const keyOf = (kind: EnglishNameKind, normalized: string) => `${kind}:${normalized}`;

/** An answer that still counts (see the top of this file). */
const fresh = () =>
  or(
    eq(englishNames.found, true),
    and(
      eq(englishNames.unusable, false),
      sql`${englishNames.updatedAt} > now() - make_interval(days => ${UNKNOWN_RETRY_DAYS})`,
    ),
    and(
      eq(englishNames.unusable, true),
      sql`${englishNames.updatedAt} > now() - make_interval(days => ${UNUSABLE_RETRY_DAYS})`,
    ),
  );

/**
 * Queues a search for each of these names, once per kind and name: skipped
 * when the name already has an answer that still counts, or a search for it
 * is already waiting. Names without Arabic letters are skipped (nothing to
 * look up). Returns how many jobs were added.
 */
export async function queueEnglishNames(
  db: Db,
  boss: PgBoss,
  names: { kind: EnglishNameKind; name: string }[],
): Promise<number> {
  const wanted = new Map<string, EnglishNameJob & { normalized: string }>();
  for (const { kind, name } of names) {
    const trimmed = name.trim().slice(0, 200);
    if (!hasArabic(trimmed)) continue;
    const normalized = normalizeName(trimmed);
    if (normalized && !wanted.has(keyOf(kind, normalized)))
      wanted.set(keyOf(kind, normalized), { kind, name: trimmed, normalized });
  }
  if (wanted.size === 0) return 0;

  const answered = await db
    .select({ kind: englishNames.kind, nameNormalized: englishNames.nameNormalized })
    .from(englishNames)
    .where(fresh());
  for (const row of answered) wanted.delete(keyOf(row.kind, row.nameNormalized));
  if (wanted.size === 0) return 0;

  // pg-boss's singletonKey only blocks duplicates on some queue policies,
  // so we also look for a search that is already waiting.
  const { rows: waiting } = await db.execute<{ key: string }>(
    sql`select singleton_key as key from pgboss.job
      where name = 'name-english' and state in ('created', 'retry', 'active')`,
  );
  const alreadyWaiting = new Set(waiting.map((w) => w.key));

  let queued = 0;
  for (const [key, job] of wanted) {
    if (alreadyWaiting.has(key)) continue;
    const id = await boss.send(
      'name-english',
      { kind: job.kind, name: job.name },
      { singletonKey: key },
    );
    if (id) queued += 1;
  }
  return queued;
}

/** Every city/area, developer and project whose English name is missing or has Arabic. */
export async function entitiesWithoutEnglish(
  db: Db,
): Promise<{ kind: EnglishNameKind; id: number; nameEn: string; nameAr: string }[]> {
  const arabic = (column: AnyPgColumn) =>
    sql`(btrim(${column}) = '' or ${column} ~ ${ARABIC_PATTERN})`;
  const [c, d, p] = await Promise.all([
    db
      .select({ id: cities.id, nameEn: cities.nameEn, nameAr: cities.nameAr })
      .from(cities)
      .where(arabic(cities.nameEn)),
    db
      .select({ id: developers.id, nameEn: developers.nameEn, nameAr: developers.nameAr })
      .from(developers)
      .where(arabic(developers.nameEn)),
    db
      .select({ id: projects.id, nameEn: projects.nameEn, nameAr: projects.nameAr })
      .from(projects)
      .where(arabic(projects.nameEn)),
  ]);
  return [
    ...p.map((row) => ({ kind: 'project' as const, ...row })),
    ...d.map((row) => ({ kind: 'developer' as const, ...row })),
    ...c.map((row) => ({ kind: 'city' as const, ...row })),
  ];
}

/**
 * The Arabic blocks as a Postgres regular expression (the same ranges as
 * `hasArabic` in @reb/schema), so the database can find the rows.
 */
const ARABIC_PATTERN =
  '[\u0600-\u06FF\u0750-\u077F\u0870-\u089F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]';

/**
 * `english-names --queue-missing`: queues a search for every entity whose
 * English name is missing or has Arabic. Same rules as `queueEnglishNames`,
 * so it is safe to run again. Returns how many jobs were added.
 */
export async function queueMissingEnglishNames(db: Db, boss: PgBoss): Promise<number> {
  const names = (await entitiesWithoutEnglish(db)).flatMap((entity) => {
    const name = englishNameNeeded(entity);
    return name ? [{ kind: entity.kind, name }] : [];
  });
  return queueEnglishNames(db, boss, names);
}

/**
 * Puts a search back in the queue to try again in a minute (extraction was
 * busy), keeping count of the runs used (see `queueLookupLater`).
 */
export async function queueEnglishNameLater(
  boss: PgBoss,
  job: EnglishNameJob,
  retryCount: number,
): Promise<void> {
  const attempt = (job.attempt ?? 0) + retryCount + 1;
  const runsLeft = LOOKUP_MAX_ATTEMPTS - attempt;
  if (runsLeft <= 0) {
    throw new Error(
      `English name search for "${job.name}" gave up after ${LOOKUP_MAX_ATTEMPTS} attempts (extraction kept it waiting)`,
    );
  }
  await boss.send(
    'name-english',
    { kind: job.kind, name: job.name, attempt },
    {
      singletonKey: keyOf(job.kind, normalizeName(job.name)),
      startAfter: LOOKUP_WAIT_SECONDS,
      retryLimit: Math.min(queueSettings['name-english'].retryLimit, runsLeft - 1),
    },
  );
}

/** Said once per worker run, not on every job. */
let warnedNoSearch = false;

/** The answer as read from a search: the two fields; anything else is dropped. */
const searchAnswerSchema = englishNameResultSchema.strip();

/**
 * Runs one search. Returns 'waiting' when extraction is busy (the worker
 * then queues it again for a minute later), 'done' otherwise.
 */
export async function runEnglishName(
  deps: PipelineDeps,
  job: EnglishNameJob,
): Promise<'done' | 'waiting'> {
  const { db } = deps.database;
  const normalized = normalizeName(job.name);
  if (!normalized) return 'done';

  const models: ModelRef[] = deps.models.lookup ?? parseModelList(DEFAULT_LOOKUP_MODELS);
  const searchers = models.filter((m) => canSearch(m.provider));
  if (!deps.llm.canUse(searchers)) {
    if (!warnedNoSearch) {
      warnedNoSearch = true;
      deps.logger.warn(
        'No search model in LLM_LOOKUP_MODELS (gemini or groq, with its API key): English name searches are skipped',
      );
    }
    return 'done';
  }

  const where = and(eq(englishNames.kind, job.kind), eq(englishNames.nameNormalized, normalized));
  const [existing] = await db
    .select({ id: englishNames.id })
    .from(englishNames)
    .where(and(where, fresh()));
  if (existing) return 'done';

  if (await extractionBusy(db)) return 'waiting';

  const result = await deps.llm.callSearch<EnglishNameResult>(searchers, {
    promptVersion: englishNamePrompt.VERSION,
    messages: [
      { role: 'system', content: englishNamePrompt.SYSTEM },
      { role: 'user', content: englishNamePrompt.userPrompt({ kind: job.kind, name: job.name }) },
    ],
    validate: (data) => {
      const parsed = searchAnswerSchema.safeParse(data);
      return parsed.success
        ? { ok: true as const, data: parsed.data }
        : { ok: false as const, error: parsed.error.issues.map((i) => i.message).join('; ') };
    },
  });

  const save = async (
    answer: Omit<typeof englishNames.$inferInsert, 'name' | 'nameNormalized'>,
  ) => {
    await db
      .insert(englishNames)
      .values({ ...answer, name: job.name, nameNormalized: normalized })
      .onConflictDoUpdate({
        target: [englishNames.kind, englishNames.nameNormalized],
        set: { ...answer, updatedAt: new Date() },
      });
  };

  // A search ran but its answer could not be read: "not found", asked again after a day.
  if (!result.data && result.unusable) {
    await save({
      kind: job.kind,
      found: false,
      englishName: null,
      model: modelLabel(result.unusable),
      promptVersion: englishNamePrompt.VERSION,
      provider: result.unusable.provider,
      sources: [],
      unusable: true,
    });
    return 'done';
  }
  // No model got to search: nothing saved, the queue retries later.
  if (!result.data || !result.searched) {
    const tried = result.attempts.map((a) => `${modelLabel(a)}: ${a.error ?? a.status}`);
    throw new RetryableError(
      `English name search for "${job.name}": no model could search (${tried.join('; ') || 'no model tried'})`,
    );
  }

  // Only an English answer counts: an answer still in Arabic is "not found".
  const name = result.data.english_name?.trim() ?? '';
  const found = result.data.found && name !== '' && !hasArabic(name);
  await save({
    kind: job.kind,
    found,
    englishName: found ? name.slice(0, 200) : null,
    model: modelLabel(result.searched),
    promptVersion: englishNamePrompt.VERSION,
    provider: result.searched.provider,
    sources: result.sources,
    unusable: false,
  });
  return 'done';
}

/** The saved answer for this kind and Arabic name, if there is one. */
export async function englishNameFor(
  db: Db,
  kind: EnglishNameKind,
  name: string,
): Promise<EnglishNameSuggestion | null> {
  const normalized = normalizeName(name);
  if (!normalized) return null;
  const [row] = await db
    .select({
      name: englishNames.name,
      found: englishNames.found,
      englishName: englishNames.englishName,
      provider: englishNames.provider,
      sources: englishNames.sources,
    })
    .from(englishNames)
    .where(and(eq(englishNames.kind, kind), eq(englishNames.nameNormalized, normalized)));
  return row ?? null;
}
