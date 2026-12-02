import { describe, expect, it } from 'vitest';
import { parseModelList, type Attempt, type ChatMessage, type ModelRef } from '@reb/llm';
import type { ExtractionResult } from '@reb/schema';
import { composeMessageText } from '../src/context.ts';
import {
  extractInBatches,
  packRows,
  parseSheetText,
  renderBatch,
  type SheetText,
} from '../src/batches.ts';
import { fits } from '../src/batches.ts';

const sheetFile = (rows: number) =>
  [
    '[Sheet Availability]',
    'SODIC East - Availability Nov 2026',
    'Unit Code | Type | BUA | Floor | Price | Delivery',
    ...Array.from(
      { length: rows },
      (_, i) =>
        `E-${100 + i} | Apartment | ${120 + (i % 40)} | ${i % 6} | ${8_500_000 + i * 10_000} | 2028`,
    ),
  ].join('\n');

const message = (rows: number) =>
  composeMessageText({
    text: 'السعر الجديد لسوديك ايست',
    mediaText: sheetFile(rows),
    nearby: ['متاح للحجز'],
  });

const request = (text: string): ChatMessage[] => [
  { role: 'system', content: 'x'.repeat(3_700) }, // about the extraction prompt's size
  { role: 'user', content: `MESSAGE:\n<<<\n${text}\n>>>` },
];
const jsonSchema = { schema: 'y'.repeat(5_100) }; // about the extraction schema's size

const [gemini, lite, groq] = parseModelList(
  'gemini:gemini-flash-latest,gemini:gemini-flash-lite-latest,groq:openai/gpt-oss-120b',
) as [ModelRef, ModelRef, ModelRef];

describe('parseSheetText', () => {
  it('finds the caption, title and headings, rows and the captions after', () => {
    const sheet = parseSheetText(message(3)) as SheetText;
    expect(sheet.before).toBe('السعر الجديد لسوديك ايست');
    expect(sheet.after).toMatch(/متاح للحجز/);
    expect(sheet.sheets).toEqual([
      {
        name: 'Availability',
        heading: [
          'SODIC East - Availability Nov 2026',
          'Unit Code | Type | BUA | Floor | Price | Delivery',
        ],
      },
    ]);
    expect(sheet.rows.map((r) => r.line.split(' | ')[0])).toEqual(['E-100', 'E-101', 'E-102']);
  });

  it('treats a first line with a price as data, not headings', () => {
    const text = composeMessageText({
      text: null,
      mediaText: '[Sheet 1]\nA-1 | Villa | 300 | 25,000,000\nA-2 | Villa | 320 | 26,000,000',
    });
    const sheet = parseSheetText(text) as SheetText;
    expect(sheet.sheets[0]?.heading).toEqual([]);
    expect(sheet.rows).toHaveLength(2);
  });

  it('reads several sheets', () => {
    const text = composeMessageText({
      text: 'x',
      mediaText: `${sheetFile(2)}\n\n[Sheet Villas]\nCode | Type | Price\nV-1 | Villa | 30000000`,
    });
    const sheet = parseSheetText(text) as SheetText;
    expect(sheet.sheets.map((s) => s.name)).toEqual(['Availability', 'Villas']);
    expect(sheet.rows.map((r) => r.sheet)).toEqual([0, 0, 1]);
  });

  it('is null for messages without a sheet', () => {
    expect(parseSheetText('شقة 150 م 6 مليون')).toBeNull();
    expect(
      parseSheetText(composeMessageText({ text: 'x', mediaText: '[Page 1]\nflyer text' })),
    ).toBeNull();
  });
});

describe('renderBatch', () => {
  it('repeats the caption, title and headings with each batch', () => {
    const sheet = parseSheetText(message(30)) as SheetText;
    const text = renderBatch(sheet, sheet.rows.slice(20, 22));
    expect(text).toContain('السعر الجديد لسوديك ايست');
    expect(text).toContain('[Text in the attached file]\n[Sheet Availability]\nSODIC East');
    expect(text).toContain('Unit Code | Type');
    expect(text).toContain('E-120 |');
    expect(text).toContain('E-121 |');
    expect(text).not.toContain('E-119 |');
    expect(text).toContain('متاح للحجز');
  });
});

describe('batch sizes', () => {
  it('gives Gemini about 20 rows a request and Groq about 10, within its minute', () => {
    const sheet = parseSheetText(message(300)) as SheetText;
    const size = (ref: ModelRef) =>
      packRows(sheet.rows, (rows) => fits(ref, sheet, rows, request, jsonSchema));
    const forGemini = size(gemini);
    const forGroq = size(groq);
    expect(forGemini[0]?.length).toBeGreaterThanOrEqual(15);
    expect(forGemini[0]?.length).toBeLessThanOrEqual(25);
    expect(forGroq[0]?.length).toBeGreaterThanOrEqual(5);
    expect(forGroq[0]?.length).toBeLessThan(forGemini[0]?.length ?? 0);
    // Every row once, in order.
    expect(forGroq.flat()).toEqual(sheet.rows);
    expect(forGemini.flat()).toEqual(sheet.rows);
  });
});

const attempt = (ref: ModelRef, status: Attempt['status']): Attempt => ({
  provider: ref.provider,
  model: ref.model,
  promptVersion: 't',
  request: {},
  rawOutput: null,
  inputTokens: null,
  outputTokens: null,
  costUsd: null,
  latencyMs: 1,
  status,
  error: status === 'ok' ? null : status,
});

/** A stand-in for callJson: one unit per row code in the text, unless the model is "out of quota". */
function fakeAsk(outOfQuota: Set<string>, log: { models: string[]; rows: number }[]) {
  return (models: ModelRef[], text: string) => {
    const codes = [...text.matchAll(/^(E-\d+) \|/gm)].map((m) => m[1] ?? '');
    log.push({ models: models.map((m) => m.model), rows: codes.length });
    const attempts: Attempt[] = [];
    for (const ref of models) {
      if (outOfQuota.has(ref.model)) {
        attempts.push(attempt(ref, 'rate_limited'));
        continue;
      }
      attempts.push(attempt(ref, 'ok'));
      const data: ExtractionResult = {
        units: codes.map((code) => ({ unit_code: code }) as ExtractionResult['units'][number]),
      };
      return Promise.resolve({ data, attempts });
    }
    return Promise.resolve({ data: null, attempts });
  };
}

describe('extractInBatches', () => {
  it('reads a whole sheet with Gemini in a few requests', async () => {
    const sheet = parseSheetText(message(60)) as SheetText;
    const log: { models: string[]; rows: number }[] = [];
    const outcome = await extractInBatches({
      models: [gemini, lite, groq],
      sheet,
      request,
      jsonSchema,
      ask: fakeAsk(new Set(), log),
    });
    expect(outcome.rowsRead).toBe(60);
    expect(outcome.units).toHaveLength(60);
    expect(outcome.batches).toBeLessThanOrEqual(4);
    // Batches Gemini can take whole are offered to both Gemini models (not Groq).
    expect(log[0]?.models).toEqual(['gemini-flash-latest', 'gemini-flash-lite-latest']);
  });

  it('when Gemini is out of quota, reads every row with Groq in smaller batches', async () => {
    const sheet = parseSheetText(message(60)) as SheetText;
    const log: { models: string[]; rows: number }[] = [];
    const outcome = await extractInBatches({
      models: [gemini, lite, groq],
      sheet,
      request,
      jsonSchema,
      ask: fakeAsk(new Set(['gemini-flash-latest', 'gemini-flash-lite-latest']), log),
    });
    expect(outcome.rowsRead).toBe(60);
    expect(outcome.units.map((u) => u.unit_code)).toEqual(
      Array.from({ length: 60 }, (_, i) => `E-${100 + i}`),
    );
    // Gemini is asked once; after its rate limit, only Groq is asked.
    expect(log.filter((l) => l.models.includes('gemini-flash-latest'))).toHaveLength(1);
    expect(log.slice(1).every((l) => l.models.join() === 'openai/gpt-oss-120b')).toBe(true);
    expect(Math.max(...log.slice(1).map((l) => l.rows))).toBeLessThan(log[0]?.rows ?? 0);
  });

  it('counts rows no model could read instead of dropping them silently', async () => {
    const sheet = parseSheetText(message(30)) as SheetText;
    const outcome = await extractInBatches({
      models: [gemini, groq],
      sheet,
      request,
      jsonSchema,
      ask: fakeAsk(new Set(['gemini-flash-latest', 'openai/gpt-oss-120b']), []),
    });
    expect(outcome.rowsTotal).toBe(30);
    expect(outcome.rowsRead).toBe(0);
    expect(outcome.units).toEqual([]);
  });

  it('reuses answers kept from an earlier, partial run', async () => {
    const sheet = parseSheetText(message(30)) as SheetText;
    const log: { models: string[]; rows: number }[] = [];
    const outcome = await extractInBatches({
      models: [gemini],
      sheet,
      request,
      jsonSchema,
      ask: fakeAsk(new Set(), log),
      earlier: (text) =>
        Promise.resolve(
          text.includes('E-100 |')
            ? { units: [{ unit_code: 'kept' } as ExtractionResult['units'][number]] }
            : null,
        ),
    });
    expect(outcome.units[0]?.unit_code).toBe('kept');
    expect(outcome.batches).toBe(log.length);
    expect(log.every((l) => l.rows > 0)).toBe(true);
    expect(outcome.rowsRead).toBe(30);
  });
});
