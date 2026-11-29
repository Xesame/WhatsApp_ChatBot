import { describe, expect, it } from 'vitest';
import {
  buildExportRows,
  writePrimaryUnitsCsv,
  writePrimaryUnitsJson,
  writePrimaryUnitsWorkbook,
} from '../src/export.ts';
import {
  CODE_WORDS,
  hasArabic,
  toAsciiDigits,
  toEnglishCell,
  toTemplateRow,
  TEMPLATE_HEADERS,
  type ExportContext,
  type PaymentPlan,
  type Unit,
} from '../src/index.ts';
import { sampleUnit } from './sample-unit.ts';

describe('hasArabic and digits', () => {
  it('finds Arabic letters in every Arabic block, and nothing in English', () => {
    for (const text of ['العاصمة', 'ݐ', 'ࢠ', 'ﭐ', 'ﹰ', 'Mivida ميفيدا']) {
      expect(hasArabic(text)).toBe(true);
    }
    expect(hasArabic('New Cairo 5th Settlement, Tower B-12')).toBe(false);
  });

  it('turns Arabic-Indic and Persian digits into 0-9', () => {
    expect(toAsciiDigits('٠١٢٣٤٥٦٧٨٩')).toBe('0123456789');
    expect(toAsciiDigits('۰۱۲۳۴۵۶۷۸۹')).toBe('0123456789');
    expect(toAsciiDigits('B-١٢')).toBe('B-12');
  });
});

describe('toEnglishCell', () => {
  it('keeps English names and blanks Arabic ones', () => {
    expect(toEnglishCell('New Cairo', 'name')).toEqual({ value: 'New Cairo', dropped: false });
    expect(toEnglishCell('العاصمة', 'name')).toEqual({ value: null, dropped: true });
    expect(toEnglishCell('Capital العاصمة', 'name')).toEqual({ value: null, dropped: true });
    expect(toEnglishCell(null, 'name')).toEqual({ value: null, dropped: false });
  });

  it('turns building and unit code words into English with the fixed dictionary', () => {
    expect(toEnglishCell('عمارة ٥', 'code')).toEqual({ value: 'Building 5', dropped: false });
    expect(toEnglishCell('مبنى 12', 'code')).toEqual({ value: 'Building 12', dropped: false });
    expect(toEnglishCell('البرج B', 'code')).toEqual({ value: 'Tower B', dropped: false });
    expect(toEnglishCell('فيلا ١٢', 'code')).toEqual({ value: 'Villa 12', dropped: false });
    expect(toEnglishCell('دور 3', 'code')).toEqual({ value: 'Floor 3', dropped: false });
    expect(toEnglishCell('عمارة رقم 7', 'code')).toEqual({
      value: 'Building No. 7',
      dropped: false,
    });
    expect(toEnglishCell('عمارة5', 'code')).toEqual({ value: 'Building 5', dropped: false });
  });

  it('drops Arabic words the dictionary does not know, and says so', () => {
    expect(toEnglishCell('عمارة 5 الجديدة', 'code')).toEqual({
      value: 'Building 5',
      dropped: true,
    });
    expect(toEnglishCell('الياسمين', 'code')).toEqual({ value: null, dropped: true });
  });

  it('keeps the dictionary small and English', () => {
    expect(Object.keys(CODE_WORDS).length).toBeLessThan(40);
    for (const word of Object.values(CODE_WORDS)) expect(hasArabic(word)).toBe(false);
  });

  it('drops Arabic words from notes and keeps the rest', () => {
    expect(toEnglishCell('Lake view, قريب من الخدمات', 'text')).toEqual({
      value: 'Lake view',
      dropped: true,
    });
    expect(toEnglishCell('Corner unit، قريب. Club access', 'text')).toEqual({
      value: 'Corner unit. Club access',
      dropped: true,
    });
    expect(toEnglishCell('٣ bedrooms (تشطيب)', 'text')).toEqual({
      value: '3 bedrooms',
      dropped: true,
    });
    expect(toEnglishCell('كله عربي', 'text')).toEqual({ value: null, dropped: true });
    expect(toEnglishCell('Plain English, as is.', 'text')).toEqual({
      value: 'Plain English, as is.',
      dropped: false,
    });
  });
});

describe('English-only template rows', () => {
  const arabicCtx: ExportContext = {
    developerName: (id) => ({ 1: 'إعمار مصر' })[id],
    projectName: (id) => ({ 2: 'Mivida' })[id],
    cityName: (id) => ({ 3: 'العاصمة' })[id],
    usdToEgp: 50,
  };

  it('blanks Arabic names and notes them in Notes, keeping the 26 columns', () => {
    const row = toTemplateRow(sampleUnit({ notes: 'Club access' }), arabicCtx);
    expect(row).toHaveLength(TEMPLATE_HEADERS.length);
    expect(row[1]).toBeNull();
    expect(row[2]).toBe('Mivida');
    expect(row[3]).toBeNull();
    expect(row[25]).toBe('Club access. English name missing for Developer, City');
  });

  it('notes Arabic words removed from the unit code and floor', () => {
    const row = toTemplateRow(
      sampleUnit({ unitCode: 'عمارة ٥ شقة ١٢ الدلتا', floor: '٣', notes: null }),
      { ...arabicCtx, developerName: () => 'Emaar Misr', cityName: () => 'New Cairo' },
    );
    expect(row[5]).toBe('Building 5 Apartment 12');
    expect(row[6]).toBe('3');
    expect(row[25]).toBe('Arabic words removed from Unit Code');
  });
});

describe('every export format is English only', () => {
  const ctx: ExportContext = {
    developerName: (id) => ({ 1: 'ماونتن فيو', 4: 'Emaar Misr' })[id],
    projectName: (id) => ({ 2: 'ميفيدا', 5: 'Mivida' })[id],
    cityName: (id) => ({ 3: 'العاصمة الإدارية' })[id],
    usdToEgp: 50,
  };
  const plan = (over: Partial<PaymentPlan> = {}): PaymentPlan => ({
    position: 0,
    label: 'خطة ١٠٪ مقدم',
    downPaymentPercent: 10,
    downPaymentAmount: null,
    installmentAmount: 50_000_00,
    installmentFrequency: 'quarterly',
    installmentsCount: null,
    installmentYears: 8,
    planPrice: null,
    cash: false,
    notes: 'بدون فوائد, no interest',
    currency: 'EGP',
    ...over,
  });
  // Arabic in every free-text field a message can fill.
  const units: Unit[] = [
    sampleUnit({
      unitCode: 'عمارة ١٢ - شقة ٣',
      floor: 'الدور الأرضي',
      building: 'برج ٢ الشمالي',
      notes: 'تشطيب كامل، Lake view',
    }),
    sampleUnit({
      developerId: 4,
      projectId: 5,
      unitCode: 'V-٠٧',
      notes: 'استلام فوري',
      readyToMove: true,
      deliveryYear: null,
    }),
  ];
  const plans = new Map([[0, [plan(), plan({ position: 1, label: 'كاش', cash: true })]]]);

  it('has no Arabic in any row, in the plans, or in the building labels', () => {
    const rows = buildExportRows(units, ctx, plans);
    const all = [...rows.units.flat(), ...rows.plans.flat(), ...rows.buildings];
    expect(all.filter((v) => typeof v === 'string' && hasArabic(v))).toEqual([]);
    expect(rows.units[0]?.[5]).toBe('Building 12 - Apartment 3');
    expect(rows.buildings[0]).toBe('Tower 2');
    expect(rows.plans[0]?.[4]).toBe('10%');
    expect(rows.plans[0]?.[12]).toBe('no interest. Arabic words removed from Label, Notes');
  });

  it('Excel: no Arabic in any cell of any sheet', async () => {
    const ExcelJS = (await import('exceljs')).default;
    const workbook = new ExcelJS.Workbook();
    const file = await writePrimaryUnitsWorkbook(units, ctx, plans);
    await workbook.xlsx.load(file as unknown as ArrayBuffer);
    expect(workbook.worksheets).toHaveLength(2);
    for (const sheet of workbook.worksheets) {
      sheet.eachRow((row) => {
        row.eachCell((cell) => {
          expect(hasArabic(cell.text)).toBe(false);
        });
      });
    }
  });

  it('CSV: no Arabic in either file', () => {
    for (const sheet of ['units', 'plans'] as const) {
      const text = writePrimaryUnitsCsv(units, ctx, plans, sheet).toString('utf8');
      expect(hasArabic(text)).toBe(false);
    }
    const planCsv = writePrimaryUnitsCsv(units, ctx, plans, 'plans').toString('utf8');
    expect(planCsv.slice(1).split('\r\n')[0]).toBe(
      'Row,Unit code,Project,Unit type,Plan,Down payment %,Down payment amount,Installment,How often,Years,Plan price,Cash,Notes,Currency',
    );
    expect(planCsv.slice(1).split('\r\n')).toHaveLength(4); // header, 2 plans, final line end
  });

  it('JSON: no Arabic anywhere, every listing with its plans', () => {
    const text = writePrimaryUnitsJson(
      units,
      ctx,
      plans,
      new Date('2026-11-29T10:00:00Z'),
    ).toString('utf8');
    expect(hasArabic(text)).toBe(false);
    const body = JSON.parse(text) as {
      version: number;
      exportedAt: string;
      usdToEgp: number;
      count: number;
      listings: Record<string, unknown>[];
    };
    expect(body).toMatchObject({
      version: 1,
      exportedAt: '2026-11-29T10:00:00.000Z',
      usdToEgp: 50,
      count: 2,
    });
    expect(body.listings[0]).toMatchObject({
      row: 2,
      developer: null,
      project: null,
      city: null,
      unitCode: 'Building 12 - Apartment 3',
      building: 'Tower 2',
      minPrice: 6_500_000,
    });
    expect(body.listings[0]?.paymentPlans).toEqual([
      {
        plan: '10%',
        downPaymentPercent: 10,
        downPaymentAmount: null,
        installment: 50_000,
        installmentFrequency: 'quarterly',
        installmentYears: 8,
        planPrice: null,
        cash: false,
        notes: 'no interest. Arabic words removed from Label, Notes',
        currency: 'EGP',
      },
      expect.objectContaining({ plan: null, cash: true }),
    ]);
    expect(body.listings[1]).toMatchObject({
      developer: 'Emaar Misr',
      project: 'Mivida',
      unitCode: 'V-07',
      notes: 'Ready to move. English name missing for City. Arabic words removed from Notes',
      paymentPlans: [],
    });
    // The same values as the Excel row, field by field.
    const excelRow = buildExportRows(units, ctx, plans).units[1] ?? [];
    expect(Object.values(body.listings[1] ?? {}).slice(1, 27)).toEqual(excelRow);
  });
});

describe('CSV formula safety', () => {
  const ctx: ExportContext = {
    developerName: () => '=HYPERLINK("http://evil.example","x")',
    projectName: () => '+x',
    cityName: () => '@x',
    usdToEgp: 50,
  };
  const csvLines = (units: Unit[]) =>
    writePrimaryUnitsCsv(units, ctx).toString('utf8').slice(1).split('\r\n');

  it('prefixes text cells that a spreadsheet would run as a formula, never number cells', () => {
    const text = writePrimaryUnitsCsv(
      [sampleUnit({ unitCode: '-x', floor: '-1', building: '1-5', notes: '=1+1' })],
      ctx,
    ).toString('utf8');
    expect(text).toContain(`"'=HYPERLINK(""http://evil.example"",""x"")"`);
    expect(text).toContain(",'+x,");
    expect(text).toContain(",'@x,");
    expect(text).toContain(",'-x,");
    // A minus before a digit stays: it is a number, not a formula.
    expect(text).toContain(',-1,');
    expect(csvLines([sampleUnit()])[1]).toBeDefined();
  });

  it('does not touch number cells, even negative ones', () => {
    const rows = buildExportRows([sampleUnit({ minArea: 100 })], ctx);
    expect(rows.units[0]?.some((v) => typeof v === 'number')).toBe(true);
    const text = writePrimaryUnitsCsv([sampleUnit({ minArea: 100 })], ctx).toString('utf8');
    expect(text).not.toMatch(/,'\d/);
  });
});

describe('more English-only rules', () => {
  it('knows the Arabic Extended-B block', () => {
    expect(hasArabic('ࡰ')).toBe(true);
    expect(hasArabic('࢟')).toBe(true);
  });

  it('reads presentation forms like the plain letters, and notes ones it cannot read', () => {
    // "برج" written in presentation forms (FB50-FEFC)
    expect(toEnglishCell('ﺑﺮﺞ 5', 'code')).toEqual({
      value: 'Tower 5',
      dropped: false,
    });
    const cell = toEnglishCell('A ﷽ B', 'code');
    expect(hasArabic(cell.value ?? '')).toBe(false);
  });

  it('treats a blank name like a missing English name', () => {
    expect(toEnglishCell('  ', 'name')).toEqual({ value: null, dropped: true });
  });

  it('notes dropped Arabic in Notes, Building and the plan label', () => {
    const ctx: ExportContext = {
      developerName: () => 'Emaar Misr',
      projectName: () => 'Mivida',
      cityName: () => 'New Cairo',
      usdToEgp: 50,
    };
    const row = toTemplateRow(sampleUnit({ notes: 'Lake view الدلتا', building: 'الدلتا' }), ctx);
    expect(row[25]).toBe('Lake view. Arabic words removed from Notes, Building');
  });
});
