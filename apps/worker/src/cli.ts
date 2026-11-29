import { usdToEgpRate } from '@reb/admin';
import { loadConfigOrExit } from '@reb/config';
import { createDatabase, MESSAGE_STATUSES } from '@reb/db';
import { importSamples, parseSamples } from '@reb/ingest';
import {
  EXPORT_FORMATS,
  exportUnits,
  queueMissingEnglishNames,
  redoLookups,
  reprocess,
  type ExportFormat,
  sweepDuplicates,
  type ReprocessFilter,
} from '@reb/pipeline';
import { startQueue } from '@reb/queue';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { parseArgs } from 'node:util';

// Command-line tools for the pipeline. Logic lives in packages/pipeline.
const usage = `Usage:
  reprocess [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--group <id>] [--status skipped,failed] [--message <id,...>]
      Send stored messages through the pipeline again (after a prompt or model change).
  export --out <file> [--format xlsx|csv|plans-csv|json] [--usd-egp-rate <n>] [--message <id,...>] [--all]
      Write units in the Primary Units template layout, English only. The format is taken from
      the file name (.xlsx, .csv, .json) unless --format is given: csv is the units sheet,
      plans-csv the Payment plans sheet. Active units only unless --all.
  import <file.txt> [--group <name>] [--type developer|broker] [--keep-dates]
      Feed sample messages through the pipeline without WhatsApp: a WhatsApp "Export chat"
      file (attached files in the same folder) or a plain file with messages separated by ---.
      Times move forward so the newest message is now, unless --keep-dates.
  lookup --redo-memory
      Search the web again for project names whose saved developer / area came from Gemini's
      memory (before lookups searched), or was "not sure" for over 30 days. Safe to run twice.
  english-names --queue-missing
      Search the web for the official English name of every city/area, developer and project
      whose English name is missing or has Arabic. The answers are suggestions on Places & names.
      Safe to run twice.
  dedup --now [--dry-run]
      Run the daily duplicate sweep now: merge units that are surely the same, list possible
      duplicates in the console. --dry-run only reports what it would do. Safe to run twice.`;

const [command, ...rest] = process.argv.slice(2);
const { values, positionals } = parseArgs({
  args: rest,
  options: {
    from: { type: 'string' },
    to: { type: 'string' },
    group: { type: 'string' },
    status: { type: 'string' },
    message: { type: 'string' },
    out: { type: 'string' },
    'usd-egp-rate': { type: 'string' },
    all: { type: 'boolean' },
    type: { type: 'string' },
    'keep-dates': { type: 'boolean' },
    'redo-memory': { type: 'boolean' },
    'queue-missing': { type: 'boolean' },
    format: { type: 'string' },
    now: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
  },
  allowPositionals: true,
});
if (
  !['reprocess', 'export', 'import', 'lookup', 'english-names', 'dedup'].includes(command ?? '')
) {
  console.log(usage);
  process.exit(command ? 1 : 0);
}

const ids = (list: string | undefined) => list?.split(',').map((s) => Number(s.trim()));
const date = (text: string | undefined) => {
  if (!text) return undefined;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Not a date: ${text}`);
  return parsed;
};

const config = loadConfigOrExit();
const database = createDatabase(config.DATABASE_URL, { max: 2 });
try {
  if (command === 'reprocess') {
    const statuses = values.status?.split(',').map((s) => s.trim());
    for (const s of statuses ?? []) {
      if (!(MESSAGE_STATUSES as readonly string[]).includes(s))
        throw new Error(`Unknown status: ${s}`);
    }
    const filter: ReprocessFilter = {
      from: date(values.from),
      to: date(values.to),
      groupId: values.group ? Number(values.group) : undefined,
      status: statuses as ReprocessFilter['status'],
      messageIds: ids(values.message),
    };
    const boss = await startQueue(config.DATABASE_URL, {
      supervise: false,
      onError: () => undefined,
    });
    const count = await reprocess(database, boss, filter);
    await boss.stop({ graceful: true });
    console.log(`Queued ${count} message(s) for processing.`);
  } else if (command === 'lookup') {
    if (!values['redo-memory']) throw new Error('lookup needs --redo-memory');
    const boss = await startQueue(config.DATABASE_URL, {
      supervise: false,
      onError: () => undefined,
    });
    const count = await redoLookups(database.db, boss);
    await boss.stop({ graceful: true });
    console.log(
      `Queued ${count} name(s) to search again. The worker searches them one by one, after messages waiting for extraction.`,
    );
  } else if (command === 'english-names') {
    if (!values['queue-missing']) throw new Error('english-names needs --queue-missing');
    const boss = await startQueue(config.DATABASE_URL, {
      supervise: false,
      onError: () => undefined,
    });
    const count = await queueMissingEnglishNames(database.db, boss);
    await boss.stop({ graceful: true });
    console.log(
      `Queued ${count} name(s) to search. The worker searches them one by one; the answers appear on Places & names under "English name needed".`,
    );
  } else if (command === 'dedup') {
    if (!values.now) throw new Error('dedup needs --now (it also runs every night by itself)');
    const dryRun = values['dry-run'] === true;
    const result = await sweepDuplicates(database, {
      dryRun,
      tolerances: {
        areaFraction: config.DEDUP_AREA_TOLERANCE_PERCENT / 100,
        areaMinimumM2: config.DEDUP_AREA_TOLERANCE_M2,
        priceFraction: config.DEDUP_PRICE_TOLERANCE_PERCENT / 100,
      },
    });
    console.log(`Compared ${result.scanned} active or stale unit(s).`);
    for (const merge of result.merges) {
      console.log(`  unit ${merge.keepId} <- unit ${merge.dropId}: ${merge.reason}`);
    }
    if (dryRun) {
      console.log(
        `Dry run, nothing changed: would merge ${result.merged} unit(s) and list about ${result.possible} possible pair(s).`,
      );
    } else {
      console.log(
        `Merged ${result.merged} unit(s). ${result.possible} possible pair(s) found, ${result.added} new: see Possible duplicates in the console.`,
      );
    }
  } else if (command === 'import') {
    const file = positionals.at(0);
    if (!file) throw new Error('import needs a file: import <file.txt>');
    if (!config.SENDER_HASH_SALT)
      throw new Error('Set SENDER_HASH_SALT in .env first (senders are stored only as a hash)');
    const type = values.type ?? null;
    if (type !== null && type !== 'developer' && type !== 'broker')
      throw new Error('--type is developer or broker');
    const samples = parseSamples(await readFile(file, 'utf8'));
    if (samples.length === 0) throw new Error(`No messages found in ${file}`);
    const boss = await startQueue(config.DATABASE_URL, {
      supervise: false,
      onError: () => undefined,
    });
    const result = await importSamples(database, boss, samples, {
      groupName: values.group ?? `Samples: ${basename(file)}`,
      sourceType: type,
      salt: config.SENDER_HASH_SALT,
      mediaDir: config.MEDIA_DIR,
      maxMediaBytes: config.MEDIA_MAX_BYTES,
      filesDir: dirname(file),
      shiftToNow: !values['keep-dates'],
    });
    await boss.stop({ graceful: true });
    console.log(
      `Imported ${result.saved} message(s) (${result.withFiles} with files); ${result.alreadyImported} already imported.`,
    );
    if (result.mediaOmitted > 0) {
      console.log(
        `${result.mediaOmitted} message(s) had their media left out of the export ("Media omitted"): export again "with media" to include flyers.`,
      );
    }
    if (result.missingFiles.length > 0) {
      console.log(
        `Files not found next to the export, imported without them: ${result.missingFiles.join(', ')}`,
      );
    }
    console.log(
      'The worker is processing them now: watch Overview and Review in the admin console.',
    );
  } else {
    if (!values.out) throw new Error('export needs --out <file>');
    const byName = values.out.toLowerCase().endsWith('.json')
      ? 'json'
      : values.out.toLowerCase().endsWith('.csv')
        ? 'csv'
        : 'xlsx';
    const format = (values.format ?? byName) as ExportFormat;
    if (!EXPORT_FORMATS.includes(format))
      throw new Error(`Unknown format: ${values.format} (use ${EXPORT_FORMATS.join(', ')})`);
    // --usd-egp-rate, else the rate the owner set in the admin console, else USD_EGP_RATE
    const rate = values['usd-egp-rate']
      ? Number(values['usd-egp-rate'])
      : await usdToEgpRate(database.db, config.USD_EGP_RATE);
    const { file, count } = await exportUnits(database, {
      usdToEgp: rate,
      messageIds: ids(values.message),
      includeInactive: values.all,
      format,
    });
    await writeFile(values.out, file);
    console.log(`Wrote ${count} unit(s) to ${values.out}.`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await database.close();
}
