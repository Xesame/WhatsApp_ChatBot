import { createCanvas } from '@napi-rs/canvas';
import { extractionRuns, mediaFiles, messages, waGroups } from '@reb/db';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from '@reb/db/testing';
import { seed } from '@reb/db/seed-runner';
import { DEFAULT_TOLERANCES } from '@reb/dedup';
import { LlmClient, parseModelList, TokenBudget } from '@reb/llm';
import { startQueue, type PgBoss } from '@reb/queue';
import type { RawUnit } from '@reb/schema';
import { eq } from 'drizzle-orm';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  extract,
  PARTLY_READ,
  RetryableError,
  transcribe,
  VISION_MAX_WAITS,
  WAITING_FOR_VISION,
  type PipelineDeps,
} from '../src/index.ts';

const blank: RawUnit = {
  category: null,
  developer: null,
  project: null,
  city: null,
  unit_type: null,
  unit_code: null,
  floor: null,
  building: null,
  finishing: null,
  bedrooms: null,
  bathrooms: null,
  area: null,
  land_area: null,
  garden_area: null,
  outdoor_area: null,
  price: null,
  delivery: null,
  maintenance: null,
  down_payment: null,
  installments: null,
  cash_discount: null,
  price_before_discount: null,
  price_after_discount: null,
  payment_plans: [],
  notes: null,
  evidence: { project: null, unit_type: null, area: null, price: null },
};

/** An availability sheet as readSpreadsheet writes it: title, headings, one unit a row. */
const sheetText = (rows: number) =>
  [
    '[Sheet Availability]',
    'ميفيدا - إعمار',
    'Unit Code | Type | BUA | Price',
    ...Array.from(
      { length: rows },
      (_, i) => `M-${100 + i} | Apartment | ${120 + i} | ${7_000_000 + i * 50_000}`,
    ),
  ].join('\n');

interface Fake {
  /** Answers 429 (quota used up). */
  rateLimited: Set<'gemini' | 'groq' | 'vision'>;
  /** Groq answers 503 for a batch containing this unit code. */
  groqFailsOn?: string;
  requests: { provider: string; rows: number }[];
}

/** Groq's minute budget on a pretend clock: waiting moves the clock on, no real time passes. */
function budget(): TokenBudget {
  let now = 0;
  return new TokenBudget({
    now: () => now,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
  });
}

/**
 * A model API stand-in: copies one unit per sheet row it is shown, so we can
 * check every row was read exactly once.
 */
function fakeApi(fake: Fake): LlmClient {
  const fetchFn = ((url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as {
      messages: { content: string }[];
      response_format?: unknown;
    };
    const provider = url.includes('groq') ? 'groq' : 'gemini';
    if (!body.response_format) {
      return Promise.resolve(
        fake.rateLimited.has('vision')
          ? new Response('{}', { status: 429 })
          : new Response(JSON.stringify({ choices: [{ message: { content: 'flyer text' } }] })),
      );
    }
    const prompt = body.messages[1]?.content ?? '';
    const codes = [...prompt.matchAll(/^(M-\d+) \| Apartment \| (\d+) \| (\d+)$/gm)];
    fake.requests.push({ provider, rows: codes.length });
    if (fake.rateLimited.has(provider)) return Promise.resolve(new Response('{}', { status: 429 }));
    if (provider === 'groq' && fake.groqFailsOn && prompt.includes(`${fake.groqFailsOn} |`))
      return Promise.resolve(new Response('{}', { status: 503 }));
    const units = codes.map(([, code, area, price]) => ({
      ...blank,
      developer: 'إعمار',
      project: 'ميفيدا',
      unit_type: 'Apartment',
      unit_code: code ?? null,
      area: `${area} م`,
      price: price ?? null,
    }));
    return Promise.resolve(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ units }) } }],
          usage: { prompt_tokens: 300, completion_tokens: 100 },
        }),
      ),
    );
  }) as unknown as typeof fetch;
  return new LlmClient({
    apiKeys: { gemini: 'test', groq: 'test' },
    requestsPerMinute: 1000,
    timeoutMs: 1000,
    freeTier: true,
    fetch: fetchFn,
    tokenBudget: budget(),
  });
}

describe.skipIf(!testDatabaseUrl)('big sheets in batches, waiting images (real Postgres)', () => {
  let testDb: TestDatabase;
  let boss: PgBoss;
  let mediaDir: string;
  let groupId: number;
  let counter = 0;

  const deps = (llm: LlmClient): PipelineDeps => ({
    database: testDb.database,
    boss,
    llm,
    models: {
      classify: parseModelList('gemini:gemini-flash-lite-latest,groq:openai/gpt-oss-120b'),
      extract: parseModelList(
        'gemini:gemini-flash-latest,gemini:gemini-flash-lite-latest,groq:openai/gpt-oss-120b',
      ),
    },
    logger: pino({ level: 'silent' }),
    tolerances: DEFAULT_TOLERANCES,
    media: {
      mediaDir,
      visionModels: parseModelList('gemini:gemini-flash-latest,gemini:gemini-flash-lite-latest'),
      pdfMaxPages: 10,
      pdfMinTextChars: 20,
      captionWindowSeconds: 120,
    },
  });

  /** A message whose Excel file has already been read into text. */
  const postSheet = async (rows: number) => {
    counter += 1;
    const [message] = await testDb.database.db
      .insert(messages)
      .values({
        groupId,
        waMessageId: `S${counter}`,
        senderHash: 'a'.repeat(64),
        sentAt: new Date('2026-12-01T09:00:00Z'),
        text: 'الأسعار الجديدة',
        mediaType: 'document',
      })
      .returning();
    if (!message) throw new Error('insert failed');
    await testDb.database.db.insert(mediaFiles).values({
      messageId: message.id,
      kind: 'document',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      fileName: 'availability.xlsx',
      status: 'downloaded',
      path: 'availability.xlsx',
      mediaRef: {},
      derivedText: sheetText(rows),
      derivedMethod: 'spreadsheet',
    });
    return message;
  };
  const statusOf = async (id: number) =>
    (await testDb.database.db.select().from(messages).where(eq(messages.id, id)))[0];

  beforeAll(async () => {
    testDb = await createTestDatabase(testDatabaseUrl ?? '');
    await seed(testDb.database.db);
    boss = await startQueue(testDb.url, { supervise: false, onError: () => undefined });
    mediaDir = await mkdtemp(join(tmpdir(), 'reb-sheet-batches-'));
    const [group] = await testDb.database.db
      .insert(waGroups)
      .values({ jid: 's@g.us', watched: true })
      .returning({ id: waGroups.id });
    groupId = group?.id ?? 0;
  });
  afterAll(async () => {
    await boss.stop({ graceful: false });
    await testDb.drop();
  });
  beforeEach(async () => {
    await testDb.database.pool.query(
      'truncate unit_prices, unit_sources, units, extraction_runs, media_files, messages restart identity cascade; delete from pgboss.job',
    );
  });

  it('reads all 60 rows with Gemini in a few requests', async () => {
    const message = await postSheet(60);
    const fake: Fake = { rateLimited: new Set(), requests: [] };
    const applied = await extract(deps(fakeApi(fake)), message.id, 'listing');
    expect(applied?.created).toHaveLength(60);
    expect(fake.requests.every((r) => r.provider === 'gemini')).toBe(true);
    expect(fake.requests.length).toBeLessThanOrEqual(4);
    expect(await statusOf(message.id)).toMatchObject({ status: 'processed', error: null });
    // One saved answer per batch, each with its own units.
    const runs = await testDb.database.db.select().from(extractionRuns);
    const saved = runs.filter((r) => r.status === 'ok');
    expect(saved).toHaveLength(fake.requests.length);
    expect(saved.reduce((n, r) => n + (r.parsed as { units: unknown[] }).units.length, 0)).toBe(60);
  });

  it('when Gemini is out of quota, Groq reads every row in smaller batches', async () => {
    const message = await postSheet(60);
    const fake: Fake = { rateLimited: new Set(['gemini']), requests: [] };
    const applied = await extract(deps(fakeApi(fake)), message.id, 'listing');
    expect(applied?.created).toHaveLength(60);
    const groq = fake.requests.filter((r) => r.provider === 'groq');
    expect(groq.reduce((n, r) => n + r.rows, 0)).toBe(60);
    expect(Math.max(...groq.map((r) => r.rows))).toBeLessThanOrEqual(12);
    // Each Gemini model is asked once; after that only Groq.
    expect(fake.requests.filter((r) => r.provider === 'gemini')).toHaveLength(2);
  });

  it('a partly read sheet is retried for the missing rows only, then saved whole', async () => {
    const message = await postSheet(60);
    const first: Fake = { rateLimited: new Set(['gemini']), groqFailsOn: 'M-130', requests: [] };
    await expect(extract(deps(fakeApi(first)), message.id, 'listing')).rejects.toThrow(
      RetryableError,
    );
    const failed = await statusOf(message.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.error).toMatch(new RegExp(`^${PARTLY_READ}\\d+ of 60 sheet rows`));

    const second: Fake = { rateLimited: new Set(['gemini']), requests: [] };
    const applied = await extract(deps(fakeApi(second)), message.id, 'listing');
    expect(applied?.created).toHaveLength(60);
    // Only the batch that failed is asked again.
    const groq = second.requests.filter((r) => r.provider === 'groq');
    expect(groq).toHaveLength(1);
    expect(await statusOf(message.id)).toMatchObject({ status: 'processed' });
  });

  it('on the last try, saves the rows that were read and says how many', async () => {
    const message = await postSheet(60);
    const fake: Fake = { rateLimited: new Set(['gemini']), groqFailsOn: 'M-130', requests: [] };
    const applied = await extract(deps(fakeApi(fake)), message.id, 'listing', {
      lastAttempt: true,
    });
    expect(applied?.created.length).toBeGreaterThan(40);
    expect(applied?.created.length).toBeLessThan(60);
    const done = await statusOf(message.id);
    expect(done?.status).toBe('processed');
    expect(done?.error).toMatch(/^Only \d+ of 60 sheet rows could be read/);
  });

  it("a flyer waits for Gemini's quota instead of using up its retries", async () => {
    counter += 1;
    const canvas = createCanvas(200, 100);
    await writeFile(join(mediaDir, 'flyer.png'), canvas.toBuffer('image/png'));
    const [flyer] = await testDb.database.db
      .insert(messages)
      .values({
        groupId,
        waMessageId: `F${counter}`,
        senderHash: 'b'.repeat(64),
        sentAt: new Date('2026-12-01T09:00:00Z'),
        text: null,
        mediaType: 'image',
      })
      .returning();
    if (!flyer) throw new Error('insert failed');
    await testDb.database.db.insert(mediaFiles).values({
      messageId: flyer.id,
      kind: 'image',
      mimeType: 'image/png',
      fileName: 'flyer.png',
      status: 'downloaded',
      path: 'flyer.png',
      mediaRef: {},
    });
    const fake: Fake = { rateLimited: new Set(['vision']), requests: [] };
    const llm = fakeApi(fake);
    expect(await transcribe(deps(llm), flyer.id, { lastAttempt: false })).toBe('waiting');
    const waiting = await statusOf(flyer.id);
    expect(waiting?.status).toBe('processing');
    expect(waiting?.error).toContain(WAITING_FOR_VISION);

    // After a day of waiting it goes on as before (retries, then the caption alone).
    await expect(
      transcribe(deps(llm), flyer.id, { lastAttempt: false, waits: VISION_MAX_WAITS }),
    ).rejects.toThrow(RetryableError);

    fake.rateLimited.clear();
    expect(await transcribe(deps(llm), flyer.id, { lastAttempt: false, waits: 3 })).toBe('vision');
  });
});
