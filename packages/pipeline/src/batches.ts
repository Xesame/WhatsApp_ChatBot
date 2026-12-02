import {
  estimateRequestTokens,
  limitsFor,
  modelLabel,
  type Attempt,
  type ChatMessage,
  type ModelRef,
} from '@reb/llm';
import type { ExtractionResult } from '@reb/schema';
import { MEDIA_HEADER, NEARBY_HEADER } from './context.ts';

/**
 * Reading a big Excel sheet in parts.
 *
 * A developer's availability sheet can have hundreds of rows, one unit each.
 * Sent in one request, the answer (about 350 tokens a unit) is longer than
 * a model can give or than the 60-second timeout allows, and far over
 * Groq's free limit of about 8,000 tokens a minute. So the rows are split
 * into batches that fit the model being asked, each batch sent with the
 * message's caption and the sheet's title and column headings repeated.
 *
 * Batches are sized for the first model in the fallback list (Gemini: about
 * 20 rows). When a batch fails on every model that could take it whole (for
 * example Gemini's free quota is used up), it is split again into smaller
 * batches for the next models (Groq: about 10 rows), so the whole sheet is
 * still read. Groq's minute limit is respected by the client, which waits
 * between batches.
 *
 * The numbers below are estimates (GUESS) to be tuned on real sheets.
 */

/** GUESS: answer tokens per sheet row (one unit of JSON, most fields null). */
export const OUTPUT_TOKENS_PER_ROW = 350;
/** GUESS: room for gpt-oss "thinking" (low effort), which counts as answer tokens. */
const REASONING_TOKENS = 600;
/**
 * GUESS: the longest answer asked for in one request. A longer answer takes
 * Gemini more than the 60-second timeout (LLM_TIMEOUT_MS) to write.
 */
export const OUTPUT_TOKENS_PER_CALL = 8_000;
/** Stay this far under a tokens-per-minute limit, because our counts are estimates. */
const SAFETY = 0.9;

export interface SheetRow {
  /** Index of the sheet in `SheetText.sheets`. */
  sheet: number;
  line: string;
}

export interface SheetText {
  /** The message text before the file (the caption), may be ''. */
  before: string;
  /** What comes after the file: captions posted around it, may be ''. */
  after: string;
  sheets: { name: string; heading: string[] }[];
  rows: SheetRow[];
}

const cells = (line: string) => line.split(' | ').length;

/**
 * Title lines and the column-headings line at the top of a sheet, repeated
 * in every batch so each one can be understood alone. GUESS: the headings
 * are the first line with about as many cells as the data rows; lines
 * before it are titles (often the project name). A line with a big number
 * (5+ digits, like a price) is data, not headings.
 */
function splitHeading(lines: string[]): { heading: string[]; rows: string[] } {
  const counts = new Map<number, number>();
  for (const line of lines) counts.set(cells(line), (counts.get(cells(line)) ?? 0) + 1);
  const usual = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? 1;
  let end = 0;
  while (end < Math.min(lines.length, 6)) {
    const line = lines[end] ?? '';
    if (cells(line) >= usual * 0.6) {
      if (!/\d{5,}|\d{1,3}(,\d{3})+/.test(line)) end++;
      break;
    }
    end++;
  }
  if (end >= lines.length) end = Math.min(1, lines.length - 1);
  return { heading: lines.slice(0, end), rows: lines.slice(end) };
}

/**
 * Finds the rows of an Excel sheet in a message's text (as laid out by
 * `composeMessageText` and `readSpreadsheet`). Null when the message has no
 * spreadsheet, so it is read in one request as before.
 */
export function parseSheetText(text: string): SheetText | null {
  const start = text.indexOf(`${MEDIA_HEADER}\n[Sheet `);
  if (start < 0) return null;
  const before = text.slice(0, start).trim();
  let media = text.slice(start + MEDIA_HEADER.length + 1);
  let after = '';
  const nearby = media.indexOf(`\n\n${NEARBY_HEADER}\n`);
  if (nearby >= 0) {
    after = media.slice(nearby + 2).trim();
    media = media.slice(0, nearby);
  }
  const sheets: SheetText['sheets'] = [];
  const rows: SheetRow[] = [];
  for (const block of media.split(/\n\n(?=\[Sheet )/)) {
    const [title = '', ...lines] = block.split('\n').filter((l) => l.trim() !== '');
    const name = /^\[Sheet (.*)\]$/.exec(title)?.[1];
    if (name === undefined) return null; // not the layout we know: read in one request
    const { heading, rows: data } = splitHeading(lines);
    const index = sheets.push({ name, heading }) - 1;
    for (const line of data) rows.push({ sheet: index, line });
  }
  return rows.length > 0 ? { before, after, sheets, rows } : null;
}

/** The message text for one batch: caption, then each sheet's title, headings and rows. */
export function renderBatch(sheet: SheetText, rows: SheetRow[]): string {
  const parts: string[] = [];
  let current = -1;
  let lines: string[] = [];
  const flush = () => {
    const s = sheet.sheets[current];
    if (s) parts.push([`[Sheet ${s.name}]`, ...s.heading, ...lines].join('\n'));
    lines = [];
  };
  for (const row of rows) {
    if (row.sheet !== current) {
      flush();
      current = row.sheet;
    }
    lines.push(row.line);
  }
  flush();
  return [sheet.before, `${MEDIA_HEADER}\n${parts.join('\n\n')}`, sheet.after]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Whether `rows` fit one request to `ref`: the answer must fit the per-call
 * answer size, and, for a model paced by tokens a minute (Groq), question
 * plus answer must fit the minute.
 */
export function fits(
  ref: ModelRef,
  sheet: SheetText,
  rows: SheetRow[],
  request: (text: string) => ChatMessage[],
  jsonSchema: Record<string, unknown>,
): boolean {
  if (rows.length <= 1) return true; // never smaller than one row
  const limits = limitsFor(ref);
  const answer = rows.length * OUTPUT_TOKENS_PER_ROW + REASONING_TOKENS;
  if (answer > Math.min(limits.maxOutputTokens, OUTPUT_TOKENS_PER_CALL)) return false;
  if (limits.tokensPerMinute === null) return true;
  const question = estimateRequestTokens(request(renderBatch(sheet, rows)), {
    type: 'json_schema',
    json_schema: { schema: jsonSchema },
  });
  return question + answer <= limits.tokensPerMinute * SAFETY;
}

/** Splits rows, in order, into the fewest consecutive batches that each fit `ref`. */
export function packRows(rows: SheetRow[], fitsAll: (rows: SheetRow[]) => boolean): SheetRow[][] {
  const batches: SheetRow[][] = [];
  let batch: SheetRow[] = [];
  for (const row of rows) {
    if (batch.length > 0 && !fitsAll([...batch, row])) {
      batches.push(batch);
      batch = [];
    }
    batch.push(row);
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

export interface BatchedOutcome {
  units: ExtractionResult['units'];
  attempts: Attempt[];
  /** Rows read / all rows. */
  rowsRead: number;
  rowsTotal: number;
  /** Requests made (batches answered from an earlier run are not counted). */
  batches: number;
}

export interface BatchedRun {
  /** Models with an API key, in fallback order. */
  models: ModelRef[];
  sheet: SheetText;
  /** The chat messages for one batch's text. */
  request: (text: string) => ChatMessage[];
  jsonSchema: Record<string, unknown>;
  /** Asks these models about one batch's text (LlmClient.callJson). */
  ask: (
    models: ModelRef[],
    text: string,
  ) => Promise<{ data: ExtractionResult | null; attempts: Attempt[] }>;
  /** An earlier answer to exactly this batch, if one is kept (a retry after a partial read). */
  earlier?: (text: string) => Promise<ExtractionResult | null>;
}

/**
 * Reads every row of a sheet in batches, re-splitting a batch for smaller
 * models when the bigger ones fail. A model that hit its rate limit is not
 * asked again for the rest of this message (its quota is gone for now).
 * Rows no model could read are counted, not lost silently: the caller
 * retries the message later.
 */
export async function extractInBatches(run: BatchedRun): Promise<BatchedOutcome> {
  const outcome: BatchedOutcome = {
    units: [],
    attempts: [],
    rowsRead: 0,
    rowsTotal: run.sheet.rows.length,
    batches: 0,
  };
  const limited = new Set<string>();
  const fitsFor = (ref: ModelRef) => (rows: SheetRow[]) =>
    fits(ref, run.sheet, rows, run.request, run.jsonSchema);

  const read = async (rows: SheetRow[], models: ModelRef[]): Promise<void> => {
    const live = models.filter((m) => !limited.has(modelLabel(m)));
    const first = live[0];
    if (!first) return;
    for (const batch of packRows(rows, fitsFor(first))) {
      const text = renderBatch(run.sheet, batch);
      const kept = await run.earlier?.(text);
      if (kept) {
        outcome.units.push(...kept.units);
        outcome.rowsRead += batch.length;
        continue;
      }
      const now = models.filter((m) => !limited.has(modelLabel(m)));
      // The leading models that can take this batch whole are asked together
      // (the client falls back between them); the rest get it in smaller parts.
      let whole = 0;
      while (whole < now.length && fitsFor(now[whole] as ModelRef)(batch)) whole++;
      if (whole > 0) {
        const result = await run.ask(now.slice(0, whole), text);
        outcome.batches++;
        outcome.attempts.push(...result.attempts);
        for (const a of result.attempts)
          if (a.status === 'rate_limited') limited.add(`${a.provider}:${a.model}`);
        if (result.data) {
          outcome.units.push(...result.data.units);
          outcome.rowsRead += batch.length;
          continue;
        }
      }
      const rest = now.slice(whole);
      if (rest.length > 0) await read(batch, rest);
    }
  };

  await read(run.sheet.rows, run.models);
  return outcome;
}
