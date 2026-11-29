import { cities, developers, englishNames, projects } from '@reb/db';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '@reb/db/testing';
import { DEFAULT_TOLERANCES } from '@reb/dedup';
import { parseModelList, type LlmClient } from '@reb/llm';
import { startQueue, type PgBoss } from '@reb/queue';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fakeModel } from './fake-model.ts';
import {
  DEFAULT_LOOKUP_MODELS,
  englishNameFor,
  entitiesWithoutEnglish,
  englishNameNeeded,
  englishNameSearchAvailable,
  queueEnglishNameLater,
  queueEnglishNames,
  queueMissingEnglishNames,
  runEnglishName,
  type PipelineDeps,
} from '../src/index.ts';

describe('englishNameSearchAvailable', () => {
  it('is true only when a search model has its API key', () => {
    expect(englishNameSearchAvailable({ GEMINI_API_KEY: 'k' })).toBe(true);
    expect(
      englishNameSearchAvailable({
        LLM_LOOKUP_MODELS: 'groq:openai/gpt-oss-120b',
        GROQ_API_KEY: 'k',
      }),
    ).toBe(true);
    expect(englishNameSearchAvailable({})).toBe(false);
    // OpenRouter cannot search, so its key does not count.
    expect(
      englishNameSearchAvailable({
        LLM_LOOKUP_MODELS: 'openrouter:openrouter/free',
        OPENROUTER_API_KEY: 'k',
      }),
    ).toBe(false);
  });
});

describe('englishNameNeeded', () => {
  it('needs nothing when the English name is English, else the Arabic name', () => {
    expect(englishNameNeeded({ nameEn: 'Mivida', nameAr: 'ميفيدا' })).toBeNull();
    expect(englishNameNeeded({ nameEn: 'العاصمة', nameAr: 'العاصمة' })).toBe('العاصمة');
    expect(englishNameNeeded({ nameEn: '', nameAr: 'ميفيدا' })).toBe('ميفيدا');
    expect(englishNameNeeded({ nameEn: 'ميفيدا', nameAr: 'Mivida' })).toBe('ميفيدا');
  });
});

describe.skipIf(!testDatabaseUrl)('English names (real Postgres and pg-boss, fake model)', () => {
  let testDb: TestDatabase;
  let boss: PgBoss;
  const logger = pino({ level: 'silent' });
  const ANSWER = { found: true, english_name: 'New Administrative Capital' };
  const CAPITAL = 'العاصمة';

  const deps = (llm: LlmClient): PipelineDeps => ({
    database: testDb.database,
    boss,
    llm,
    models: {
      classify: parseModelList('gemini:gemini-flash-latest'),
      extract: parseModelList('gemini:gemini-flash-latest'),
      lookup: parseModelList(DEFAULT_LOOKUP_MODELS),
    },
    logger,
    tolerances: DEFAULT_TOLERANCES,
    media: {
      mediaDir: '',
      visionModels: [],
      pdfMaxPages: 10,
      pdfMinTextChars: 20,
      captionWindowSeconds: 120,
    },
  });
  const jobs = async () =>
    (
      await testDb.database.pool.query<{ data: { kind: string; name: string } }>(
        `select data from pgboss.job where name = 'name-english' and state in ('created', 'retry', 'active')`,
      )
    ).rows.map((r) => r.data);
  const rows = () => testDb.database.db.select().from(englishNames);

  beforeAll(async () => {
    testDb = await createTestDatabase(testDatabaseUrl ?? '');
    boss = await startQueue(testDb.url, { supervise: false, onError: () => undefined });
  });
  afterAll(async () => {
    await boss.stop({ graceful: false });
    await testDb.drop();
  });
  beforeEach(async () => {
    await testDb.database.pool.query(
      'truncate english_names, projects, developers, cities restart identity cascade; delete from pgboss.job',
    );
  });

  it('queues one search per Arabic name, skips English names and names already waiting', async () => {
    const db = testDb.database.db;
    expect(
      await queueEnglishNames(db, boss, [
        { kind: 'city', name: CAPITAL },
        { kind: 'city', name: ` ${CAPITAL} ` },
        { kind: 'city', name: 'Mivida' },
      ]),
    ).toBe(1);
    expect(await jobs()).toEqual([{ kind: 'city', name: CAPITAL }]);
    expect(await queueEnglishNames(db, boss, [{ kind: 'city', name: CAPITAL }])).toBe(0);
  });

  it('searches, saves the suggestion with provider and sources, and does not search twice', async () => {
    const model = fakeModel({ lookup: ANSWER });
    expect(await runEnglishName(deps(model.llm), { kind: 'city', name: CAPITAL })).toBe('done');
    const [row] = await rows();
    expect(row).toMatchObject({
      kind: 'city',
      name: CAPITAL,
      found: true,
      englishName: 'New Administrative Capital',
      provider: 'gemini',
      unusable: false,
      promptVersion: 'english-name-2026-11-29.1',
    });
    expect(row?.sources).toHaveLength(2);
    expect(await englishNameFor(testDb.database.db, 'city', CAPITAL)).toMatchObject({
      englishName: 'New Administrative Capital',
      found: true,
    });
    // A second run (a retry) asks nothing and keeps one row.
    await runEnglishName(deps(model.llm), { kind: 'city', name: CAPITAL });
    expect(model.bodies).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
  });

  it('sends only the kind and the Arabic name to the model', async () => {
    const model = fakeModel({ lookup: ANSWER });
    await runEnglishName(deps(model.llm), { kind: 'developer', name: CAPITAL });
    const request = model.bodies[0] ?? '';
    expect(request).toContain('real estate developer');
    expect(request).toContain(CAPITAL);
  });

  it('keeps an answer that is still Arabic as "not found"', async () => {
    const model = fakeModel({ lookup: { found: true, english_name: 'العاصمة الإدارية' } });
    await runEnglishName(deps(model.llm), { kind: 'city', name: CAPITAL });
    expect(await rows()).toMatchObject([{ found: false, englishName: null }]);
  });

  it('keeps nothing when no model could search, so the queue tries again', async () => {
    const model = fakeModel({
      lookup: ANSWER,
      geminiSearch: 'no-search',
      groqSearch: 'no-search',
    });
    await expect(runEnglishName(deps(model.llm), { kind: 'city', name: CAPITAL })).rejects.toThrow(
      /no model could search/,
    );
    expect(await rows()).toEqual([]);
  });

  it('keeps an unreadable answer for a day', async () => {
    const model = fakeModel({ lookup: ANSWER, geminiSearch: 'bad-json', groqSearch: 'bad-json' });
    await runEnglishName(deps(model.llm), { kind: 'city', name: CAPITAL });
    expect(await rows()).toMatchObject([{ found: false, unusable: true }]);
  });

  it('waits while extraction is busy and counts its runs', async () => {
    await boss.send('extract', { messageId: 1 });
    const model = fakeModel({ lookup: ANSWER });
    expect(await runEnglishName(deps(model.llm), { kind: 'city', name: CAPITAL })).toBe('waiting');
    expect(model.bodies).toEqual([]);
    await queueEnglishNameLater(boss, { kind: 'city', name: CAPITAL }, 0);
    expect(await jobs()).toEqual([{ kind: 'city', name: CAPITAL, attempt: 1 }]);
  });

  it('finds an entity whose English name has only Arabic Extended-B letters', async () => {
    const db = testDb.database.db;
    await db.insert(cities).values({ nameEn: '\u0870\u0871', nameAr: 'x' });
    expect((await entitiesWithoutEnglish(db)).map((e) => e.nameEn)).toContain('\u0870\u0871');
  });

  it('--queue-missing queues every entity without an English name, and no other', async () => {
    const db = testDb.database.db;
    const [city] = await db
      .insert(cities)
      .values([
        { nameEn: CAPITAL, nameAr: CAPITAL },
        { nameEn: 'Sheikh Zayed', nameAr: 'الشيخ زايد' },
      ])
      .returning();
    const [dev] = await db
      .insert(developers)
      .values({ nameEn: 'Mountain View', nameAr: 'ماونتن فيو' })
      .returning();
    await db.insert(developers).values({ nameEn: 'ميراج', nameAr: 'ميراج' });
    await db.insert(projects).values({
      nameEn: 'Mivida',
      nameAr: 'ميفيدا',
      developerId: dev?.id ?? 0,
      cityId: city?.id ?? 0,
    });
    expect(await queueMissingEnglishNames(db, boss)).toBe(2);
    expect((await jobs()).map((j) => `${j.kind}:${j.name}`).sort()).toEqual(
      [`city:${CAPITAL}`, 'developer:ميراج'].sort(),
    );
    // Safe to run twice.
    expect(await queueMissingEnglishNames(db, boss)).toBe(0);
  });
});
