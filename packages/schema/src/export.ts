import ExcelJS from 'exceljs';
import {
  TEMPLATE_COLUMNS,
  TEMPLATE_HEADERS,
  toTemplateRow,
  type CellValue,
  type ExportContext,
} from './columns.ts';
import { toEnglishCell } from './english.ts';
import type { PaymentPlan, Unit } from './unit.ts';

/** Sheet name used by the original template file. */
export const TEMPLATE_SHEET_NAME = 'Primary Units Template';

/** Name of the optional second sheet (only present when a unit has plans). */
export const PLANS_SHEET_NAME = 'Payment plans';

/**
 * The "Payment plans" sheet: header and JSON field name of each column.
 * Not a template sheet (the template has one sheet), so it may change.
 */
const PLAN_COLUMNS = [
  { header: 'Row', key: 'row' },
  { header: 'Unit code', key: 'unitCode' },
  { header: 'Project', key: 'project' },
  { header: 'Unit type', key: 'unitType' },
  { header: 'Plan', key: 'plan' },
  { header: 'Down payment %', key: 'downPaymentPercent' },
  { header: 'Down payment amount', key: 'downPaymentAmount' },
  { header: 'Installment', key: 'installment' },
  { header: 'How often', key: 'installmentFrequency' },
  { header: 'Years', key: 'installmentYears' },
  { header: 'Plan price', key: 'planPrice' },
  { header: 'Cash', key: 'cash' },
  { header: 'Notes', key: 'notes' },
  { header: 'Currency', key: 'currency' },
] as const;

export const PLANS_SHEET_HEADERS = PLAN_COLUMNS.map((c) => c.header);

/** Plan columns that repeat the listing's own fields (left out of each JSON plan). */
const LISTING_KEYS: readonly string[] = ['row', 'unitCode', 'project', 'unitType'];

/** Minor units → whole pounds/dollars, like the prices on the first sheet. */
const whole = (minor: number | null) => (minor === null ? null : Math.round(minor / 100));

/** Every row of an export, already English only (see english.ts). */
export interface ExportRows {
  /** One row per unit, in template order (TEMPLATE_HEADERS). */
  units: CellValue[][];
  /** Each unit's building label (JSON only: it is not a template column). */
  buildings: (string | null)[];
  /** Payment plan rows (PLANS_SHEET_HEADERS); the first cell is the unit's row number. */
  plans: CellValue[][];
}

/**
 * The single place export rows are made. The Excel, CSV and JSON writers
 * all start from this, so the three formats always hold the same values.
 * `plans` is keyed by the unit's index in `units`. A unit's "row number"
 * is its row on the first sheet (headers are row 1, so the first unit is 2).
 */
export function buildExportRows(
  units: Unit[],
  ctx: ExportContext,
  plans?: Map<number, PaymentPlan[]>,
): ExportRows {
  const planRows: CellValue[][] = [];
  units.forEach((unit, index) => {
    for (const plan of plans?.get(index) ?? []) {
      const label = toEnglishCell(plan.label, 'text');
      const planNotes = toEnglishCell(plan.notes, 'text');
      const removed = [label.dropped ? 'Label' : null, planNotes.dropped ? 'Notes' : null].filter(
        (part): part is string => part !== null,
      );
      planRows.push([
        index + 2,
        toEnglishCell(unit.unitCode, 'code').value,
        unit.projectId === null
          ? null
          : toEnglishCell(ctx.projectName(unit.projectId), 'name').value,
        unit.unitType,
        label.value,
        plan.downPaymentPercent,
        whole(plan.downPaymentAmount),
        whole(plan.installmentAmount),
        plan.installmentFrequency,
        plan.installmentYears,
        whole(plan.planPrice),
        plan.cash ? 'Yes' : null,
        removed.length
          ? [planNotes.value, `Arabic words removed from ${removed.join(', ')}`]
              .filter(Boolean)
              .join('. ')
          : planNotes.value,
        plan.currency,
      ]);
    }
  });
  return {
    units: units.map((unit) => toTemplateRow(unit, ctx)),
    buildings: units.map((unit) => toEnglishCell(unit.building, 'code').value),
    plans: planRows,
  };
}

/**
 * Writes units as an Excel workbook in the exact Primary Units template
 * layout: the 26 template headers in order, no internal columns. The
 * "Payment plans" sheet is added only when some unit has plans; the first
 * sheet is never changed.
 */
export async function writePrimaryUnitsWorkbook(
  units: Unit[],
  ctx: ExportContext,
  plans?: Map<number, PaymentPlan[]>,
): Promise<Buffer> {
  const rows = buildExportRows(units, ctx, plans);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(TEMPLATE_SHEET_NAME);
  sheet.addRow(TEMPLATE_HEADERS);
  sheet.getRow(1).font = { bold: true };
  for (const row of rows.units) sheet.addRow(row);
  if (rows.plans.length > 0) {
    const planSheet = workbook.addWorksheet(PLANS_SHEET_NAME);
    planSheet.addRow([...PLANS_SHEET_HEADERS]);
    planSheet.getRow(1).font = { bold: true };
    for (const row of rows.plans) planSheet.addRow(row);
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** Which sheet a CSV file holds: CSV has no sheets, so each is its own file. */
export type CsvSheet = 'units' | 'plans';

/**
 * One sheet as CSV: UTF-8 with a byte-order mark (so Excel opens it with
 * the right encoding), Windows line endings, cells quoted when needed.
 * `units` is the template sheet; `plans` the Payment plans sheet (headers
 * only when no unit has plans). Two plain files rather than a zip: no new
 * library, and each opens directly in Excel or any import tool.
 */
export function writePrimaryUnitsCsv(
  units: Unit[],
  ctx: ExportContext,
  plans?: Map<number, PaymentPlan[]>,
  sheet: CsvSheet = 'units',
): Buffer {
  const rows = buildExportRows(units, ctx, plans);
  const cell = (value: CellValue) => {
    if (value === null) return '';
    let text = String(value);
    // Spreadsheet programs run a text cell that starts with = + @ (or a tab,
    // return, or a minus that is not a number) as a formula. A leading ' keeps
    // it plain text. Number cells are never touched, so -1 stays -1.
    if (typeof value === 'string' && /^([=+@\t\r]|-(?!\d))/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const table =
    sheet === 'units' ? [TEMPLATE_HEADERS, ...rows.units] : [PLANS_SHEET_HEADERS, ...rows.plans];
  const lines = table.map((row) => row.map(cell).join(','));
  return Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}

/** Version of the JSON export's shape; goes up when a field is renamed or removed. */
export const JSON_EXPORT_VERSION = 1;

/**
 * Every listing with its payment plans as JSON, English only. Shape
 * (documented in PROJECT.md, chapter 7):
 *
 *     { "version": 1, "exportedAt": "...", "usdToEgp": 50 | null, "count": 2,
 *       "listings": [ { "row": 2, "category": ..., one field per template
 *         column (TemplateColumn.key), "building": ..., "paymentPlans": [
 *         { "plan": ..., "downPaymentPercent": ..., "cash": true, ... } ] } ] }
 *
 * The values are the same as the Excel cells (prices in whole EGP, plan
 * amounts in whole pounds or dollars, blanks as null); only "cash" is
 * true/false instead of "Yes"/blank.
 */
export function writePrimaryUnitsJson(
  units: Unit[],
  ctx: ExportContext,
  plans?: Map<number, PaymentPlan[]>,
  now: Date = new Date(),
): Buffer {
  const rows = buildExportRows(units, ctx, plans);
  const listings = rows.units.map((cells, index) => {
    const listing: Record<string, unknown> = { row: index + 2 };
    TEMPLATE_COLUMNS.forEach((column, i) => (listing[column.key] = cells[i] ?? null));
    listing.building = rows.buildings[index] ?? null;
    listing.paymentPlans = rows.plans
      .filter((plan) => plan[0] === index + 2)
      .map((plan) => {
        const out: Record<string, unknown> = {};
        PLAN_COLUMNS.forEach((column, i) => {
          if (LISTING_KEYS.includes(column.key)) return;
          out[column.key] = column.key === 'cash' ? plan[i] === 'Yes' : (plan[i] ?? null);
        });
        return out;
      });
    return listing;
  });
  const body = {
    version: JSON_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    usdToEgp: ctx.usdToEgp ?? null,
    count: listings.length,
    listings,
  };
  return Buffer.from(`${JSON.stringify(body, null, 2)}\n`, 'utf8');
}

/** Name of the first sheet of a workbook (used by tests). */
export async function readSheetName(file: Buffer | string): Promise<string | undefined> {
  const workbook = new ExcelJS.Workbook();
  if (typeof file === 'string') await workbook.xlsx.readFile(file);
  else await workbook.xlsx.load(file as unknown as ArrayBuffer);
  return workbook.worksheets[0]?.name;
}

/** Reads the header row of the first sheet of a workbook (used by tests). */
export async function readHeaderRow(file: Buffer | string): Promise<string[]> {
  const workbook = new ExcelJS.Workbook();
  if (typeof file === 'string') await workbook.xlsx.readFile(file);
  else await workbook.xlsx.load(file as unknown as ArrayBuffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) return [];
  const values = sheet.getRow(1).values as (ExcelJS.CellValue | undefined)[];
  // ExcelJS rows are 1-indexed: values[0] is always empty.
  return values
    .slice(1)
    .map((v) =>
      typeof v === 'string' ? v.trim() : v === null || v === undefined ? '' : JSON.stringify(v),
    );
}
