import {
  GROUP_SOURCE_TYPES,
  mediaFiles,
  messages,
  units,
  unitSources,
  waGroups,
  type Database,
  type Db,
} from '@reb/db';
import { importGroup, importGroupJid, saveImportedMessage, storeStream } from '@reb/ingest';
import { reprocess } from '@reb/pipeline';
import type { PgBoss } from '@reb/queue';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import { z } from 'zod';

/**
 * "Test a message" in the admin console: the owner pastes a sample WhatsApp
 * message and watches the normal pipeline read it. A pasted message is saved
 * exactly like an imported one (`pnpm worker import`), into a watched group
 * named "Test messages", and queued for the same `preprocess` job.
 */

export type PosterType = (typeof GROUP_SOURCE_TYPES)[number];

export const TEST_GROUP_NAME = 'Test messages';

/** What the page sends. The text is trimmed; 1 to 20,000 characters. */
export const testMessageSchema = z.object({
  text: z.string().trim().min(1).max(20_000),
  posterType: z.enum(GROUP_SOURCE_TYPES).nullable().default(null),
});
export type TestMessageInput = z.input<typeof testMessageSchema>;

/**
 * Who posts in a group is a setting of the group, not of the message, so each
 * poster type gets its own test group. "Read again" then reads a message with
 * the poster type it was pasted with.
 */
export function testGroupName(posterType: PosterType | null): string {
  return posterType ? `${TEST_GROUP_NAME} (${posterType})` : TEST_GROUP_NAME;
}

const TEST_GROUP_JIDS = [null, ...GROUP_SOURCE_TYPES].map((t) => importGroupJid(testGroupName(t)));

/**
 * Pasted text has no sender. Every test message gets this one fixed value
 * instead of a hash of a person, so no name or phone number is ever stored.
 * (Context assembly only joins a sender's nearby texts to images and files,
 * which pasted messages never have, so test messages don't mix.)
 */
export const TEST_SENDER_HASH = createHash('sha256').update('reb:test-message').digest('hex');

/** The same text pasted again with the same poster type is the same message. */
export function testMessageWaId(text: string): string {
  return `test-${createHash('sha256').update(text).digest('hex').slice(0, 32)}`;
}

export interface TestMessageUnit {
  id: number;
  unitType: string | null;
  needsReview: boolean;
  status: string;
}

export interface TestMessage {
  id: number;
  text: string | null;
  /** The attached picture, Excel sheet or PDF, when one was uploaded. */
  file: { name: string | null; kind: string } | null;
  posterType: PosterType | null;
  status: (typeof messages.$inferSelect)['status'];
  /** Why it was skipped or failed. */
  error: string | null;
  pastedAt: Date;
  /** The listings this message created or updated. */
  units: TestMessageUnit[];
}

/**
 * Saves the pasted text and queues it for the pipeline. Pasting the same text
 * (with the same poster type) again does not add a second copy: the earlier
 * message is queued to be read again instead (`again: true`).
 */
export async function pasteTestMessage(
  database: Database,
  boss: PgBoss,
  input: TestMessageInput,
  now: Date = new Date(),
): Promise<{ messageId: number; again: boolean }> {
  const { text, posterType } = testMessageSchema.parse(input);
  const group = await importGroup(database.db, testGroupName(posterType), posterType);
  const waMessageId = testMessageWaId(text);
  const savedId = await saveImportedMessage(database, boss, {
    groupId: group.id,
    waMessageId,
    senderHash: TEST_SENDER_HASH,
    sentAt: now,
    text,
    file: null,
  });
  if (savedId !== null) return { messageId: savedId, again: false };

  const [existing] = await database.db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.groupId, group.id), eq(messages.waMessageId, waMessageId)));
  if (!existing) throw new Error('Could not save the test message');
  await reprocess(database, boss, { messageIds: [existing.id] });
  return { messageId: existing.id, again: true };
}

/** The newest test messages first (or just the ones asked for), with their listings. */
export async function testMessages(
  db: Db,
  options: { ids?: number[]; limit?: number } = {},
): Promise<TestMessage[]> {
  const rows = await db
    .select({
      id: messages.id,
      text: messages.text,
      posterType: waGroups.sourceType,
      status: messages.status,
      error: messages.error,
      pastedAt: messages.createdAt,
      fileName: mediaFiles.fileName,
      fileKind: mediaFiles.kind,
    })
    .from(messages)
    .innerJoin(waGroups, eq(waGroups.id, messages.groupId))
    .leftJoin(mediaFiles, eq(mediaFiles.messageId, messages.id))
    .where(
      and(
        inArray(waGroups.jid, TEST_GROUP_JIDS),
        options.ids ? inArray(messages.id, options.ids) : undefined,
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(options.limit ?? 10);
  if (rows.length === 0) return [];

  const made = await db
    .select({
      messageId: unitSources.messageId,
      id: units.id,
      unitType: units.unitType,
      needsReview: units.needsReview,
      status: units.status,
    })
    .from(unitSources)
    .innerJoin(units, eq(units.id, unitSources.unitId))
    .where(
      inArray(
        unitSources.messageId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(units.id));
  return rows.map(({ fileName, fileKind, ...row }) => ({
    ...row,
    file: fileKind ? { name: fileName, kind: fileKind } : null,
    units: made.filter((u) => u.messageId === row.id).map(({ messageId: _, ...unit }) => unit),
  }));
}

/** One test message, or null if the ID is not a test message. */
export async function testMessage(db: Db, id: number): Promise<TestMessage | null> {
  return (await testMessages(db, { ids: [id], limit: 1 })).at(0) ?? null;
}

/** Queues a test message to be read again. False if the ID is not a test message. */
export async function readTestMessageAgain(
  database: Database,
  boss: PgBoss,
  id: number,
): Promise<boolean> {
  if (!(await testMessage(database.db, id))) return false;
  await reprocess(database, boss, { messageIds: [id] });
  return true;
}

/**
 * Uploaded files (Hassan, 30 Nov 2026): a picture, an Excel sheet or a PDF,
 * with an optional caption, read exactly like a file posted in a WhatsApp
 * group. The file is stored in MEDIA_DIR like a downloaded one and the
 * message saved with it through the same `saveImportedMessage` the chat
 * import uses, so the worker cannot tell it apart from a real file.
 */

/** The file types the page accepts: what the pipeline can read (vision, PDF text, sheet cells). */
export const TEST_FILE_TYPES: Record<string, { kind: 'image' | 'document'; mime: string }> = {
  jpg: { kind: 'image', mime: 'image/jpeg' },
  jpeg: { kind: 'image', mime: 'image/jpeg' },
  png: { kind: 'image', mime: 'image/png' },
  webp: { kind: 'image', mime: 'image/webp' },
  pdf: { kind: 'document', mime: 'application/pdf' },
  xlsx: {
    kind: 'document',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  },
};

/** Largest file the page accepts: 20 MB, plenty for a flyer or price list. */
export const MAX_TEST_FILE_BYTES = 20 * 1024 * 1024;

/** What the page sends: the file as base64 (one JSON request, no extra upload library). */
export const testFileSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  /** The file's bytes, base64. 20 MB of file is about 27 MB of base64. */
  data: z
    .string()
    .min(1)
    .max(Math.ceil((MAX_TEST_FILE_BYTES * 4) / 3) + 4),
  caption: z
    .string()
    .trim()
    .max(20_000)
    .nullable()
    .default(null)
    .transform((c) => (c ? c : null)),
  posterType: z.enum(GROUP_SOURCE_TYPES).nullable().default(null),
});
export type TestFileInput = z.input<typeof testFileSchema>;

export class TestFileError extends Error {
  override name = 'TestFileError';
}

/** The extension that decides how the file is read, or a plain-English refusal. */
export function testFileType(fileName: string): {
  extension: string;
  kind: 'image' | 'document';
  mime: string;
} {
  const extension = extname(fileName).slice(1).toLowerCase();
  const type = TEST_FILE_TYPES[extension];
  if (!type) {
    throw new TestFileError(
      'Only pictures (JPG, PNG, WebP), Excel sheets (.xlsx) and PDFs can be tested',
    );
  }
  return { extension, ...type };
}

/**
 * Saves the uploaded file (and caption) as a test message and queues it.
 * The same file with the same caption and poster type again is read again
 * instead of added twice (`again: true`).
 */
export async function pasteTestFile(
  database: Database,
  boss: PgBoss,
  mediaDir: string,
  input: TestFileInput,
  now: Date = new Date(),
): Promise<{ messageId: number; again: boolean }> {
  const { fileName, data, caption, posterType } = testFileSchema.parse(input);
  const type = testFileType(fileName);
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length === 0) throw new TestFileError('The file is empty');
  if (bytes.length > MAX_TEST_FILE_BYTES) throw new TestFileError('The file is larger than 20 MB');

  const stored = await storeStream(Readable.from([bytes]), {
    mediaDir,
    maxBytes: MAX_TEST_FILE_BYTES,
    extension: type.extension,
  });
  const group = await importGroup(database.db, testGroupName(posterType), posterType);
  const waMessageId = `test-file-${createHash('sha256')
    .update(
      `${stored.sha256}
${caption ?? ''}`,
    )
    .digest('hex')
    .slice(0, 32)}`;
  const savedId = await saveImportedMessage(database, boss, {
    groupId: group.id,
    waMessageId,
    // Each uploaded file gets its own made-up sender: the pipeline joins a
    // file with texts the same sender posted around it, and a test file must
    // never be read together with other test messages. Still no real person.
    senderHash: createHash('sha256').update(`reb:test-file:${waMessageId}`).digest('hex'),
    sentAt: now,
    text: caption,
    file: {
      kind: type.kind,
      mime: type.mime,
      name: fileName,
      sha256: stored.sha256,
      sizeBytes: stored.sizeBytes,
      path: stored.path,
    },
  });
  if (savedId !== null) return { messageId: savedId, again: false };

  const [existing] = await database.db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.groupId, group.id), eq(messages.waMessageId, waMessageId)));
  if (!existing) throw new Error('Could not save the test file');
  await reprocess(database, boss, { messageIds: [existing.id] });
  return { messageId: existing.id, again: true };
}
