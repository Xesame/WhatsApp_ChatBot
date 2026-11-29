import {
  areasOverlap,
  buildingsConflict,
  codeKey,
  DEFAULT_TOLERANCES,
  floorsConflict,
  pricesOverlap,
  sameCode,
  type MatchFields,
  type Tolerances,
} from './match.ts';

/**
 * The daily duplicate sweep: which stored units look like the same offering.
 *
 * New messages are matched when they arrive (`isSameUnit`), but duplicates
 * still slip in: a unit stored before its project was known, a name fixed
 * later in Review, one unit from a flyer and another from the text. Once a
 * day the sweep compares the stored units again and gives every pair one of
 * two verdicts (Hassan's decision, 29 Nov 2026):
 *
 * - `sure`: merged automatically. Everything that identifies the unit agrees
 *   AND both size and price are known on both sides and match within the
 *   normal tolerances.
 * - `possible`: listed in the console for Hassan to confirm or dismiss.
 *
 * Pure functions: the database side is `sweepDuplicates` in @reb/pipeline.
 */

/** What the sweep needs to know about a unit. */
export interface SweepUnit extends MatchFields {
  id: number;
  status: string;
  /** Every message the unit came from (any role). */
  messageIds: readonly number[];
  /** Hassan approved it in Review. */
  approved: boolean;
  firstSeenAt: Date;
}

export type Verdict = 'sure' | 'possible';

/** Two units that look like one; `keepId` is the one a merge keeps by default. */
export interface DuplicatePair {
  keepId: number;
  dropId: number;
  verdict: Verdict;
  /** Plain English, shown to Hassan and written to the audit log. */
  reason: string;
}

/** Only units still on offer are compared: sold and withdrawn units are history. */
const SWEPT_STATUSES = new Set(['active', 'stale']);

/**
 * "Possible" uses tolerances twice as wide as matching (defaults: areas 10%
 * or 6 m², prices 20%). Wide enough to catch a rounded or mistyped size or a
 * small price change, narrow enough that a project's 120 m² and 150 m²
 * flats are not all listed against each other. Hassan confirms each one, so
 * a wrong "possible" costs a click, never data.
 */
export const LOOSE_FACTOR = 2;

export const looseTolerances = (t: Tolerances): Tolerances => ({
  areaFraction: t.areaFraction * LOOSE_FACTOR,
  areaMinimumM2: t.areaMinimumM2 * LOOSE_FACTOR,
  priceFraction: t.priceFraction * LOOSE_FACTOR,
});

/** Codes shorter than this ("A", "12") are too common to pair units across projects. */
const MIN_CROSS_PROJECT_CODE = 3;

/**
 * Which unit a merge keeps: the one Hassan approved, else the older one
 * (first seen earlier, then the lower id). The kept unit's id is the one
 * firms may already have saved or noted.
 */
export function chooseKept<T extends Pick<SweepUnit, 'id' | 'approved' | 'firstSeenAt'>>(
  a: T,
  b: T,
): { keep: T; drop: T } {
  if (a.approved !== b.approved) return a.approved ? { keep: a, drop: b } : { keep: b, drop: a };
  const age = a.firstSeenAt.getTime() - b.firstSeenAt.getTime();
  if (age !== 0) return age < 0 ? { keep: a, drop: b } : { keep: b, drop: a };
  return a.id < b.id ? { keep: a, drop: b } : { keep: b, drop: a };
}

const shareMessage = (a: SweepUnit, b: SweepUnit) =>
  a.messageIds.some((m) => b.messageIds.includes(m));
const bothCoded = (a: MatchFields, b: MatchFields) =>
  !!a.unitCode && !!b.unitCode && sameCode(a.unitCode, b.unitCode);

/**
 * Something that says "different units" whatever the size and price: a
 * different developer, unit code, bedrooms, building or floor (each only
 * when both sides state it). Null when nothing conflicts.
 */
function conflict(a: MatchFields, b: MatchFields): string | null {
  if (a.developerId !== null && b.developerId !== null && a.developerId !== b.developerId)
    return 'developer';
  if (a.unitCode && b.unitCode && !sameCode(a.unitCode, b.unitCode)) return 'code';
  if (a.bedrooms !== null && b.bedrooms !== null && a.bedrooms !== b.bedrooms) return 'bedrooms';
  if (buildingsConflict(a.building, b.building)) return 'building';
  if (floorsConflict(a.floor, b.floor)) return 'floor';
  return null;
}

/**
 * The verdict for two units, or null when they are not duplicates. Order of
 * the arguments does not matter.
 */
export function compareUnits(
  a: SweepUnit,
  b: SweepUnit,
  t: Tolerances = DEFAULT_TOLERANCES,
): { verdict: Verdict; reason: string } | null {
  if (a.id === b.id) return null;
  if (!SWEPT_STATUSES.has(a.status) || !SWEPT_STATUSES.has(b.status)) return null;
  // Units from the same message are siblings (a price list, a flyer with
  // several units), not reposts: never paired, unless they name the same code.
  if (shareMessage(a, b) && !bothCoded(a, b)) return null;

  const sameProject = a.projectId !== null && a.projectId === b.projectId;
  const sameType = a.unitType !== null && a.unitType === b.unitType;

  if (sameProject && sameType) {
    if (conflict(a, b)) return null;
    const codeAgrees = !a.unitCode && !b.unitCode ? true : sameCode(a.unitCode, b.unitCode);
    const areasKnown = a.minArea !== null && b.minArea !== null;
    const pricesKnown = a.minPrice !== null && b.minPrice !== null;
    const areaClose = areasOverlap(a, b, t);
    const priceClose = pricesOverlap(a, b, t);
    const code = a.unitCode && codeAgrees ? `, same code ${a.unitCode}` : '';
    if (codeAgrees && areaClose && priceClose) {
      return { verdict: 'sure', reason: `Same project and type${code}; size and price match` };
    }
    const loose = looseTolerances(t);
    const looseArea = areasOverlap(a, b, loose);
    const loosePrice = pricesOverlap(a, b, loose);
    if (!looseArea && !loosePrice) return null;
    const parts = [
      looseArea ? (areaClose ? 'size matches' : 'size is close') : null,
      loosePrice ? (priceClose ? 'price matches' : 'price is close') : null,
      !areasKnown ? 'one has no size' : null,
      !pricesKnown ? 'one has no price' : null,
      areasKnown && !looseArea ? 'sizes differ' : null,
      pricesKnown && !loosePrice ? 'prices differ' : null,
      !codeAgrees ? 'only one names a unit code' : null,
    ].filter((p) => p !== null);
    return { verdict: 'possible', reason: `Same project and type${code}; ${parts.join(', ')}` };
  }

  // The same unit code under different projects: often one of them was
  // stored before its project name was known or fixed.
  if (
    bothCoded(a, b) &&
    codeKey(a.unitCode).length >= MIN_CROSS_PROJECT_CODE &&
    (a.unitType === null || b.unitType === null || a.unitType === b.unitType) &&
    (a.developerId === null || b.developerId === null || a.developerId === b.developerId)
  ) {
    return { verdict: 'possible', reason: `Same unit code ${a.unitCode} in different projects` };
  }
  return null;
}

/**
 * Every duplicate pair among `units`. Units are compared within the same
 * project and type, and by unit code across projects, so a large stock is
 * not compared all against all.
 */
export function findDuplicates(
  units: readonly SweepUnit[],
  t: Tolerances = DEFAULT_TOLERANCES,
): DuplicatePair[] {
  const swept = units.filter((u) => SWEPT_STATUSES.has(u.status));
  const buckets = new Map<string, SweepUnit[]>();
  const add = (key: string, unit: SweepUnit) => {
    const list = buckets.get(key) ?? [];
    list.push(unit);
    buckets.set(key, list);
  };
  for (const unit of swept) {
    if (unit.projectId !== null && unit.unitType !== null)
      add(`p:${unit.projectId}:${unit.unitType}`, unit);
    const code = codeKey(unit.unitCode);
    if (code.length >= MIN_CROSS_PROJECT_CODE) add(`c:${code}`, unit);
  }
  const seen = new Set<string>();
  const pairs: DuplicatePair[] = [];
  for (const list of buckets.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const [x, y] = [list[i], list[j]] as [SweepUnit, SweepUnit];
        const key = x.id < y.id ? `${x.id}:${y.id}` : `${y.id}:${x.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const found = compareUnits(x, y, t);
        if (!found) continue;
        const { keep, drop } = chooseKept(x, y);
        pairs.push({ keepId: keep.id, dropId: drop.id, ...found });
      }
    }
  }
  return pairs.sort((p, q) => p.keepId - q.keepId || p.dropId - q.dropId);
}

/** One merge of the sweep: `dropId` goes into `keepId`. */
export interface PlannedMerge {
  keepId: number;
  dropId: number;
  reason: string;
}

/** A pair's key, whatever the order: "12:40" for units 12 and 40. */
export const pairKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);

export interface PlanOptions {
  tolerances?: Tolerances;
  /** Pairs Hassan marked "Not duplicates" (`pairKey`): never merged automatically. */
  dismissed?: ReadonlySet<string>;
}

/**
 * True when the daily sweep may merge `a` and `b` without asking: the pair
 * is `sure` and Hassan never said they are different units.
 */
export function mayAutoMerge(a: SweepUnit, b: SweepUnit, options: PlanOptions = {}): boolean {
  if (options.dismissed?.has(pairKey(a.id, b.id))) return false;
  return compareUnits(a, b, options.tolerances ?? DEFAULT_TOLERANCES)?.verdict === 'sure';
}

/**
 * Turns `sure` pairs into merges, transitively: when A = B and B = C, all
 * three become one unit (the one `chooseKept` prefers among them). A group
 * forms only when EVERY pair inside it is sure and none was dismissed:
 * A = B and B = C with A and C only "possible" (or dismissed, or on
 * different floors) merges A and B, and leaves C to be listed for Hassan.
 * Each merge names the kept unit of its whole group.
 */
export function planMerges(
  units: readonly SweepUnit[],
  pairs: readonly DuplicatePair[],
  options: PlanOptions = {},
): PlannedMerge[] {
  const byId = new Map(units.map((u) => [u.id, u]));
  const groupOf = new Map<number, SweepUnit[]>();
  const reasonOf = new Map<number, string>();
  const group = (id: number) => {
    let g = groupOf.get(id);
    if (!g) {
      const unit = byId.get(id);
      g = unit ? [unit] : [];
      groupOf.set(id, g);
    }
    return g;
  };
  for (const pair of pairs) {
    if (pair.verdict !== 'sure') continue;
    const a = group(pair.keepId);
    const b = group(pair.dropId);
    if (a === b || a.length === 0 || b.length === 0) continue;
    // Every member must be surely the same unit as every other member.
    const apart = a.some((x) => b.some((y) => !mayAutoMerge(x, y, options)));
    if (apart) continue;
    const joined = [...a, ...b];
    for (const unit of joined) groupOf.set(unit.id, joined);
    reasonOf.set(pair.dropId, pair.reason);
    if (!reasonOf.has(pair.keepId)) reasonOf.set(pair.keepId, pair.reason);
  }
  const merges: PlannedMerge[] = [];
  const done = new Set<SweepUnit[]>();
  for (const g of groupOf.values()) {
    if (g.length < 2 || done.has(g)) continue;
    done.add(g);
    const kept = g.reduce((best, unit) => chooseKept(best, unit).keep);
    for (const unit of g) {
      if (unit.id === kept.id) continue;
      merges.push({ keepId: kept.id, dropId: unit.id, reason: reasonOf.get(unit.id) ?? '' });
    }
  }
  return merges.sort((p, q) => p.keepId - q.keepId || p.dropId - q.dropId);
}
