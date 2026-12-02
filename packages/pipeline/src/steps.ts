import { extractionRuns, mediaFiles, messages, type Database, type Db } from '@reb/db';
import type { Tolerances } from '@reb/dedup';
import {
  classifyPrompt,
  extractPrompt,
  type Attempt,
  type LlmClient,
  type ModelRef,
} from '@reb/llm';
import { normalizeUnit, type NormalizeContext } from '@reb/normalize';
import { describeMedia } from '@reb/media';
import { enqueueInTransaction, type PgBoss } from '@reb/queue';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  classificationSchema,
  extractionResultSchema,
  jsonSchemaFor,
  type Classification,
  type ExtractionResult,
  type MessageIntent,
  type Unit,
} from '@reb/schema';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { z } from 'zod';
import { applyExtraction, type ApplyResult } from './apply.ts';
import { extractInBatches, parseSheetText } from './batches.ts';
import { assembleContext, nearbyTexts, type MessageContext } from './context.ts';
import { matchEntities } from './entities.ts';
import { queueLookups } from './lookup.ts';
import { mightBeListing } from './prefilter.ts';
import { usualPricePerM2 } from './price-range.ts';

export interface MediaSettings {
  /** Where capture saved the files (MEDIA_DIR). */
  mediaDir: string;
  visionModels: ModelRef[];
  pdfMaxPages: number;
  pdfMinTextChars: number;
  /** A flyer and a text from the same sender this close together are read as one (seconds). */
  captionWindowSeconds: number;
}

export interface PipelineDeps {
  database: Database;
  media: MediaSettings;
  /** How close two listings must be to count as the same unit (dedup). */
  tolerances: Tolerances;
  boss: PgBoss;
  llm: LlmClient;
  /** `lookup`: the web-search models for name lookups (LLM_LOOKUP_MODELS; a default when left out). */
  models: { classify: ModelRef[]; extract: ModelRef[]; lookup?: ModelRef[] };
  logger: Logger;
}

/** A step that could not finish; the job queue retries it later. */
export class RetryableError extends Error {
  override name = 'RetryableError';
}

type Status = (typeof messages.$inferSelect)['status'];

async function setStatus(db: Db, messageId: number, status: Status, error: string | null = null) {
  await db.update(messages).set({ status, error }).where(eq(messages.id, messageId));
}

async function recordAttempts(
  db: Db,
  messageId: number,
  purpose: 'classify' | 'extract' | 'transcribe',
  attempts: Attempt[],
  parsed: unknown,
  mediaFileId: number | null = null,
): Promise<number | null> {
  let lastOkId: number | null = null;
  for (const attempt of attempts) {
    const [row] = await db
      .insert(extractionRuns)
      .values({
        messageId,
        mediaFileId,
        purpose,
        promptVersion: attempt.promptVersion,
        provider: attempt.provider,
        model: attempt.model,
        request: attempt.request,
        rawOutput: attempt.rawOutput,
        parsed: attempt.status === 'ok' ? ((attempt.parsed ?? parsed) as object) : null,
        inputTokens: attempt.inputTokens,
        outputTokens: attempt.outputTokens,
        costUsd: attempt.costUsd,
        latencyMs: attempt.latencyMs,
        status: attempt.status,
        error: attempt.error,
      })
      .returning({ id: extractionRuns.id });
    if (attempt.status === 'ok' && row) lastOkId = row.id;
  }
  return lastOkId;
}

const validator =
  <T>(schema: z.ZodType<T>) =>
  (data: unknown) => {
    const result = schema.safeParse(data);
    return result.success
      ? { ok: true as const, data: result.data }
      : {
          ok: false as const,
          error: result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        };
  };

export interface ModelResult<T> {
  data: T | null;
  attempts: Attempt[];
}

/**
 * How much of a message the classifier reads. Deciding whether a message
 * offers units needs only its beginning; a 300-row sheet sent whole would
 * be refused by Groq's free tier (about 8,000 tokens a minute).
 */
export const CLASSIFY_MAX_CHARS = 6_000;

const head = (text: string) =>
  text.length <= CLASSIFY_MAX_CHARS
    ? text
    : `${text.slice(0, CLASSIFY_MAX_CHARS)}\n[... ${(text.length - CLASSIFY_MAX_CHARS).toLocaleString('en')} more characters]`;

/** Asks the classification models about one message context. Shared with `pnpm eval`. */
export function runClassification(
  llm: LlmClient,
  models: ModelRef[],
  context: Pick<MessageContext, 'text' | 'quoted'>,
): Promise<ModelResult<Classification>> {
  return llm.callJson<Classification>(models, {
    promptVersion: classifyPrompt.VERSION,
    messages: [
      { role: 'system', content: classifyPrompt.SYSTEM },
      {
        role: 'user',
        content: classifyPrompt.userPrompt({
          text: head(context.text),
          quoted: context.quoted === null ? null : head(context.quoted),
        }),
      },
    ],
    schemaName: 'classification',
    jsonSchema: jsonSchemaFor(classificationSchema),
    validate: validator(classificationSchema),
  });
}

/** How a message's error starts when only part of its sheet was read (the rest is retried). */
export const PARTLY_READ = 'Read ';

/**
 * An answer saved for exactly this batch of this message in the last three
 * days (same prompt version and text), so a retry does not ask again.
 */
async function earlierAnswer(
  db: Db,
  messageId: number,
  userPrompt: string,
): Promise<ExtractionResult | null> {
  const [row] = await db
    .select({ parsed: extractionRuns.parsed })
    .from(extractionRuns)
    .where(
      and(
        eq(extractionRuns.messageId, messageId),
        eq(extractionRuns.purpose, 'extract'),
        eq(extractionRuns.status, 'ok'),
        eq(extractionRuns.promptVersion, extractPrompt.VERSION),
        gt(extractionRuns.createdAt, new Date(Date.now() - 3 * 24 * 3600 * 1000)),
        sql`${extractionRuns.request} -> 'messages' -> 1 ->> 'content' = ${userPrompt}`,
      ),
    )
    .orderBy(desc(extractionRuns.id))
    .limit(1);
  const parsed = extractionResultSchema.safeParse(row?.parsed);
  return parsed.success ? parsed.data : null;
}

/** How much of a big sheet was read when not every batch could be (see batches.ts). */
export interface SheetProgress {
  rowsRead: number;
  rowsTotal: number;
  /** Requests made for this message (batches answered from an earlier run not counted). */
  batches: number;
}

/**
 * Asks the extraction models for the units in one message context, then
 * matches names and normalizes every unit in code. Shared with `pnpm eval`.
 *
 * A message with an Excel sheet is read in batches of rows sized for each
 * model (batches.ts). `data` is then null unless every row was read;
 * `units` and `sheet` still say what was read.
 */
export async function runExtraction(
  db: Db,
  llm: LlmClient,
  models: ModelRef[],
  context: Pick<MessageContext, 'text' | 'quoted' | 'sourceText'> & { sentAt: Date },
  options: { earlier?: (userPrompt: string) => Promise<ExtractionResult | null> } = {},
): Promise<ModelResult<ExtractionResult> & { units: Unit[]; sheet?: SheetProgress }> {
  const jsonSchema = jsonSchemaFor(extractionResultSchema);
  const request = (text: string) => [
    { role: 'system' as const, content: extractPrompt.SYSTEM },
    { role: 'user' as const, content: extractPrompt.userPrompt({ text, quoted: context.quoted }) },
  ];
  const ask = (asked: ModelRef[], text: string) =>
    llm.callJson<ExtractionResult>(asked, {
      promptVersion: extractPrompt.VERSION,
      messages: request(text),
      schemaName: 'extraction',
      jsonSchema,
      validate: validator(extractionResultSchema),
    });

  const sheetText = parseSheetText(context.text);
  let result: ModelResult<ExtractionResult>;
  let raws: ExtractionResult['units'];
  let sheet: SheetProgress | undefined;
  if (sheetText) {
    const { earlier } = options;
    const outcome = await extractInBatches({
      models: llm.usable(models),
      sheet: sheetText,
      request,
      jsonSchema,
      ask,
      ...(earlier
        ? {
            earlier: (text: string) =>
              earlier(extractPrompt.userPrompt({ text, quoted: context.quoted })),
          }
        : {}),
    });
    sheet = { rowsRead: outcome.rowsRead, rowsTotal: outcome.rowsTotal, batches: outcome.batches };
    // Units from the rows that were read are kept even when some rows were
    // not, so a last try can save them (`extract`).
    raws = outcome.units;
    const complete = outcome.rowsRead === outcome.rowsTotal;
    result = { data: complete ? { units: raws } : null, attempts: outcome.attempts };
  } else {
    result = await ask(models, context.text);
    raws = result.data?.units ?? [];
  }
  const normalized: Unit[] = [];
  for (const raw of raws) {
    const entities = await matchEntities(db, raw);
    // What approved units of this project and type usually cost per square metre
    // (only when the project matched and the type is known).
    let usual: NormalizeContext['usualPricePerM2'] = null;
    if (entities.project && raw.unit_type) {
      const learned = await usualPricePerM2(db, entities.project.id, raw.unit_type);
      if (learned) {
        usual = {
          median: learned.median,
          projectName: entities.project.name,
          unitType: raw.unit_type,
        };
      }
    }
    normalized.push(
      normalizeUnit(raw, {
        sourceText: context.sourceText,
        sentAt: context.sentAt,
        ...entities,
        usualPricePerM2: usual,
      }),
    );
  }
  return {
    data: result.data,
    attempts: result.attempts,
    units: normalized,
    ...(sheet ? { sheet } : {}),
  };
}

/**
 * Step 2 (preprocess): routes a message.
 * - Images and documents → `transcribe` (read the text in the file).
 * - Voice notes and videos → only their caption is read, if any (decided
 *   with Hassan).
 * - A text posted by the same sender right before or after an image or file
 *   is that file's caption: it is read together with the file, not alone.
 * - Other text → `classify`.
 */
export async function preprocess(deps: PipelineDeps, messageId: number): Promise<string> {
  const { db } = deps.database;
  const [message] = await db.select().from(messages).where(eq(messages.id, messageId));
  if (!message) return 'missing';
  if (message.deletedAt) {
    await setStatus(db, messageId, 'skipped', 'Deleted by the sender');
    return 'skipped';
  }
  const hasText = Boolean(message.text?.trim());

  if (message.mediaType === 'image' || message.mediaType === 'document') {
    await deps.database.transaction(async (tx, client) => {
      await tx
        .update(messages)
        .set({ status: 'processing', error: null })
        .where(eq(messages.id, messageId));
      await enqueueInTransaction(deps.boss, client, 'transcribe', { messageId });
    });
    return 'queued';
  }
  if (!hasText) {
    const reason =
      message.mediaType === 'audio'
        ? 'Voice notes are not processed'
        : message.mediaType === 'video'
          ? 'Videos are not processed'
          : 'No text';
    await setStatus(db, messageId, 'skipped', reason);
    return 'skipped';
  }
  if (message.mediaType === 'none') {
    const file = (await nearbyTexts(db, message, deps.media.captionWindowSeconds)).find(
      (m) => m.mediaType === 'image' || m.mediaType === 'document',
    );
    if (file) {
      await setStatus(
        db,
        messageId,
        'skipped',
        `Caption of message ${file.id} (${file.mediaType}); read together with it`,
      );
      return 'skipped';
    }
  }
  await deps.database.transaction(async (tx, client) => {
    await tx
      .update(messages)
      .set({ status: 'processing', error: null })
      .where(eq(messages.id, messageId));
    await enqueueInTransaction(deps.boss, client, 'classify', { messageId });
  });
  return 'queued';
}

/**
 * Step 2 for files: reads the text in a message's image, PDF or spreadsheet
 * and saves it on `media_files.derived_text`, then queues classification.
 *
 * Classification waits until the caption window has passed, so a caption
 * sent just after the flyer is read with it. If vision keeps failing, the
 * last retry goes on with the caption alone rather than losing the message.
 */
export async function transcribe(
  deps: PipelineDeps,
  messageId: number,
  options: { lastAttempt: boolean; waits?: number },
): Promise<string> {
  const { db } = deps.database;
  const [message] = await db.select().from(messages).where(eq(messages.id, messageId));
  if (!message) return 'missing';
  const [file] = await db.select().from(mediaFiles).where(eq(mediaFiles.messageId, messageId));

  let derived: Partial<typeof mediaFiles.$inferInsert> = {};
  if (!file) {
    derived = {};
  } else if (file.status !== 'downloaded' || !file.path) {
    derived = {
      derivedMethod: file.status === 'skipped' ? 'skipped' : 'failed',
      derivedError: `File not downloaded (${file.status}${file.error ? `: ${file.error}` : ''})`,
    };
  } else {
    const result = await describeMedia(
      {
        kind: file.kind,
        mimeType: file.mimeType,
        fileName: file.fileName,
        data: await readFile(join(deps.media.mediaDir, file.path)),
      },
      {
        llm: deps.llm,
        visionModels: deps.media.visionModels,
        pdfMaxPages: deps.media.pdfMaxPages,
        pdfMinTextChars: deps.media.pdfMinTextChars,
      },
    );
    if (result.status !== 'skipped') {
      await recordAttempts(db, messageId, 'transcribe', result.attempts, null, file.id);
    }
    // Only Gemini reads images. When its free quota is used up, the image
    // waits for it (VISION_WAIT_SECONDS at a time) instead of using up the
    // job's retries and going on without the flyer's text.
    const waits = options.waits ?? 0;
    if (waitingForQuota(result) && waits < VISION_MAX_WAITS) {
      await setStatus(
        db,
        messageId,
        'processing',
        `${WAITING_FOR_VISION} (wait ${waits + 1} of ${VISION_MAX_WAITS})`,
      );
      return 'waiting';
    }
    if (result.status === 'failed' && !options.lastAttempt) {
      await setStatus(db, messageId, 'failed', `Reading the file failed: ${result.reason}`);
      throw new RetryableError(`Transcription failed for message ${messageId}: ${result.reason}`);
    }
    derived =
      result.status === 'ok'
        ? { derivedText: result.text, derivedMethod: result.method, derivedError: null }
        : { derivedMethod: result.status, derivedError: result.reason };
  }

  const startAfter = new Date(message.sentAt.getTime() + deps.media.captionWindowSeconds * 1000);
  const anyText = Boolean(message.text?.trim()) || Boolean(derived.derivedText?.trim());
  const nearby = (await nearbyTexts(db, message, deps.media.captionWindowSeconds)).some(
    (m) => m.mediaType === 'none' && m.text?.trim(),
  );
  await deps.database.transaction(async (tx, client) => {
    if (file)
      await tx
        .update(mediaFiles)
        .set({ ...derived, derivedAt: new Date() })
        .where(eq(mediaFiles.id, file.id));
    // A caption may still arrive within the window, so an empty file is only
    // final once the window has passed and nothing came.
    if (!anyText && !nearby && startAfter <= new Date()) {
      await tx
        .update(messages)
        .set({
          status: 'skipped',
          error: derived.derivedError ?? 'No text in the message or its file',
        })
        .where(eq(messages.id, messageId));
      return;
    }
    await tx
      .update(messages)
      .set({ status: 'processing', error: null })
      .where(eq(messages.id, messageId));
    await enqueueInTransaction(
      deps.boss,
      client,
      'classify',
      { messageId },
      {
        startAfter: startAfter > new Date() ? startAfter : undefined,
      },
    );
  });
  return derived.derivedMethod ?? 'none';
}

/** How long an image waits before trying the image models again (seconds). */
export const VISION_WAIT_SECONDS = 30 * 60;
/**
 * How many times an image waits (48 × 30 minutes: a day, so Gemini's daily
 * free quota has reset at least once). After that it goes on as before:
 * the job's own retries, then the caption alone.
 */
export const VISION_MAX_WAITS = 48;
export const WAITING_FOR_VISION = "Waiting for the image model's free quota";

/** Queues a waiting image's transcription again, VISION_WAIT_SECONDS from now. */
export async function queueTranscribeLater(
  boss: PgBoss,
  messageId: number,
  waits: number,
): Promise<void> {
  await boss.send(
    'transcribe',
    { messageId, waits: waits + 1 },
    { startAfter: VISION_WAIT_SECONDS },
  );
}

/**
 * True when reading the file failed (all of it, or some PDF pages) only
 * because every image model was rate-limited: waiting will fix it.
 */
export function waitingForQuota(result: Awaited<ReturnType<typeof describeMedia>>): boolean {
  if (result.status === 'skipped') return false;
  const someFailed =
    result.status === 'failed' || (result.pages?.some((p) => p.method === 'failed') ?? false);
  if (!someFailed) return false;
  const failures = result.attempts.filter((a) => a.status !== 'ok');
  return failures.length > 0 && failures.every((a) => a.status === 'rate_limited');
}

/** Step 4 (classify): keyword filter, then a small model call. */
export async function classify(
  deps: PipelineDeps,
  messageId: number,
): Promise<MessageIntent | 'missing'> {
  const { db } = deps.database;
  const context = await assembleContext(db, messageId, deps.media);
  if (!context) return 'missing';

  if (!mightBeListing([context.text, context.quoted ?? ''].join(' '))) {
    await setStatus(db, messageId, 'skipped', 'Not relevant: no listing words');
    return 'not_relevant';
  }

  const result = await runClassification(deps.llm, deps.models.classify, context);
  await recordAttempts(db, messageId, 'classify', result.attempts, result.data);
  await db
    .update(messages)
    .set({ attempts: sql`${messages.attempts} + 1` })
    .where(eq(messages.id, messageId));

  if (!result.data) {
    const reason = result.attempts.at(-1)?.error ?? 'no model available';
    await setStatus(db, messageId, 'failed', `Classification failed: ${reason}`);
    throw new RetryableError(`Classification failed for message ${messageId}: ${reason}`);
  }
  const { intent } = result.data;
  if (intent === 'not_relevant') {
    await setStatus(db, messageId, 'skipped', 'Not relevant (model)');
    return intent;
  }
  await deps.database.transaction(async (tx, client) => {
    await enqueueInTransaction(deps.boss, client, 'extract', { messageId, intent });
    await tx
      .update(messages)
      .set({ status: 'processing', error: null })
      .where(eq(messages.id, messageId));
  });
  return intent;
}

/**
 * Steps 5-8 (extract, validate, normalize, dedup): the model copies out the
 * units, code turns them into template values, and `applyExtraction` merges
 * them into existing units (or creates new ones), records price changes and
 * applies price updates and sold notices.
 *
 * Idempotent: running it again for the same message first undoes what it
 * did before. Model calls are always added to `extraction_runs`.
 */
export async function extract(
  deps: PipelineDeps,
  messageId: number,
  intent: Exclude<MessageIntent, 'not_relevant'>,
  options: { lastAttempt?: boolean } = {},
): Promise<ApplyResult | null> {
  const { db } = deps.database;
  const context = await assembleContext(db, messageId, deps.media);
  if (!context) return null;

  // A sheet that was only partly read last time: batches answered then are
  // reused, so the retry only asks for the rows still missing.
  const resuming =
    context.message.status === 'failed' &&
    (context.message.error?.startsWith(PARTLY_READ) ?? false);
  const result = await runExtraction(
    db,
    deps.llm,
    deps.models.extract,
    { ...context, sentAt: context.message.sentAt },
    resuming ? { earlier: (prompt) => earlierAnswer(db, messageId, prompt) } : {},
  );
  const runId = await recordAttempts(db, messageId, 'extract', result.attempts, result.data);
  await db
    .update(messages)
    .set({ attempts: sql`${messages.attempts} + 1` })
    .where(eq(messages.id, messageId));

  const { sheet } = result;
  const partial = !result.data && sheet !== undefined && sheet.rowsRead > 0;
  if (!result.data && !(partial && options.lastAttempt)) {
    const reason = result.attempts.at(-1)?.error ?? 'no model available';
    if (partial) {
      await setStatus(
        db,
        messageId,
        'failed',
        `${PARTLY_READ}${sheet.rowsRead} of ${sheet.rowsTotal} sheet rows; the rest will be tried again (${reason})`,
      );
    } else {
      await setStatus(db, messageId, 'failed', `Extraction failed: ${reason}`);
    }
    throw new RetryableError(`Extraction failed for message ${messageId}: ${reason}`);
  }
  // Last try and still not every row read: keep the units that were read.
  const notes = partial
    ? [`Only ${sheet.rowsRead} of ${sheet.rowsTotal} sheet rows could be read`]
    : [];

  const normalized = result.units;

  const applied = await deps.database.transaction(async (tx) => {
    const outcome = await applyExtraction(tx, {
      message: context.message,
      intent,
      units: normalized,
      extractionRunId: runId,
      tolerances: deps.tolerances,
    });
    const noUnits = intent === 'listing' && normalized.length === 0;
    await tx
      .update(messages)
      .set({
        status: noUnits ? 'skipped' : 'processed',
        error: noUnits
          ? 'No units found'
          : [...notes, ...outcome.notes].length > 0
            ? [...notes, ...outcome.notes].join('; ')
            : null,
      })
      .where(eq(messages.id, messageId));
    return outcome;
  });
  // Ask Gemini about project names whose developer or area is missing. This
  // runs after the units are saved; if it fails, the units stay as they are
  // and the next message or re-check with that name queues it again, so
  // the extraction itself is not retried for it.
  try {
    await queueLookups(db, deps.boss, [...applied.created, ...applied.merged]);
  } catch (error) {
    deps.logger.warn(
      { messageId, reason: error instanceof Error ? error.message : String(error) },
      'Could not queue name lookups',
    );
  }
  deps.logger.info(
    {
      messageId,
      intent,
      created: applied.created.length,
      merged: applied.merged.length,
      priceChanged: applied.priceChanged.length,
      sold: applied.sold.length,
      ...(sheet
        ? { sheetRows: sheet.rowsTotal, sheetRowsRead: sheet.rowsRead, requests: sheet.batches }
        : {}),
    },
    'Message applied',
  );
  return applied;
}
