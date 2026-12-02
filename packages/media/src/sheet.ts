import ExcelJS from 'exceljs';

/**
 * Turns an Excel price list into text: one line per row, cells separated by
 * " | ", like a transcribed table. No model needed: the numbers are exact.
 *
 * Excel stores a cell shown as "15%" as the number 0.15 and keeps the "%"
 * only in the cell's format. Reading the bare number made a 15% cash
 * discount look like 0.15 pounds, so a cell formatted as a percent is
 * written back as a percent ("15%"), the way the broker sees it.
 * (The import batching splits this text by its layout: keep "[Sheet name]"
 * lines, one line per row, " | " between cells and a blank line between sheets.)
 */
export async function readSpreadsheet(data: Buffer, maxRows = 500): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(data as unknown as ArrayBuffer);
  const parts: string[] = [];
  for (const sheet of workbook.worksheets) {
    const lines: string[] = [];
    sheet.eachRow((row, number) => {
      if (number > maxRows) return;
      const cells: string[] = [];
      row.eachCell((cell) => {
        const text = cellText(cell.value, isPercentFormat(cell.numFmt));
        if (text !== '') cells.push(text);
      });
      if (cells.length > 0) lines.push(cells.join(' | '));
    });
    if (lines.length > 0) parts.push(`[Sheet ${sheet.name}]\n${lines.join('\n')}`);
  }
  return parts.join('\n\n');
}

/** True for a number format that shows a percent ("0%", "0.00%"); a "%" inside quotes is literal text. */
export function isPercentFormat(numFmt: string | undefined): boolean {
  if (!numFmt) return false;
  return numFmt
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .includes('%');
}

/** 0.15 → "15%", 0.075 → "7.5%"; rounded so float noise (15.000000000000002) never shows. */
export function percentText(value: number): string {
  return `${Number((value * 100).toFixed(6))}%`;
}

function cellText(value: ExcelJS.CellValue, percent = false): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return percent ? percentText(value) : String(value);
  if (typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if ('richText' in value)
    return value.richText
      .map((r) => r.text)
      .join('')
      .trim();
  if ('result' in value) return cellText(value.result, percent);
  if ('text' in value) return value.text.trim();
  return '';
}
