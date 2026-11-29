export {
  areasOverlap,
  codeKey,
  DEFAULT_TOLERANCES,
  findMatch,
  isSameUnit,
  pickTargets,
  pricesOverlap,
  type MatchFields,
  type Tolerances,
} from './match.ts';
export {
  applyObservation,
  PRICE_FIELDS,
  priceChanged,
  snapshotOf,
  type PriceSnapshot,
} from './prices.ts';
export {
  chooseKept,
  compareUnits,
  findDuplicates,
  LOOSE_FACTOR,
  looseTolerances,
  mayAutoMerge,
  pairKey,
  planMerges,
  type PlanOptions,
  type DuplicatePair,
  type PlannedMerge,
  type SweepUnit,
  type Verdict,
} from './sweep.ts';
