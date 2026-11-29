# @reb/dedup

Decides when two listings are the same unit, which unit a reply means, and when a price has changed. Pure functions with no database access, so every rule has a unit test (`test/match.test.ts`). `@reb/pipeline` (`src/apply.ts`) applies the decisions to the database.

| Export                                           | What it does                                                                                                 |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `isSameUnit(existing, incoming, tolerances)`     | The matching rules (below)                                                                                   |
| `findMatch(candidates, incoming)`                | The best matching existing unit, or `null` to create a new one                                               |
| `pickTargets(quotedUnits, update)`               | For a reply: which of the earlier message's units it means, or "ambiguous"                                   |
| `findDuplicates(units, tolerances)`              | The daily sweep: every pair of stored units with a verdict, `sure` or `possible`, and a plain-English reason |
| `planMerges(units, pairs)`, `chooseKept(a, b)`   | Which sure pairs merge into which kept unit (approved, else older), chains included                          |
| `applyObservation`, `priceChanged`, `snapshotOf` | Price and payment terms after an observation, and whether they changed                                       |

**Matching rules** (all must hold):

1. Same project. Listings without a known project are never merged.
2. Same developer, when both are known.
3. Same unit type.
4. Unit codes: a named unit only matches the same code, and never matches a unit-type offering.
5. Same bedrooms, when both are known. Same building when both name one, and overlapping floors when both name them ("5" and "5-7" overlap; older units kept only the first floor of a list) (a price list repeats the same size and price on several floors and buildings; those are different units). Building labels are compared ignoring case, spaces and dashes.
6. Areas within tolerance: the gap between the two area ranges is at most `DEDUP_AREA_TOLERANCE_PERCENT` (5%) of the larger area, or `DEDUP_AREA_TOLERANCE_M2` (3 m²), whichever is bigger. If neither has an area, prices must be within `DEDUP_PRICE_TOLERANCE_PERCENT` (10%) instead. If only one has an area, they're treated as different.

**Why it is designed this way:** a wrong merge loses information (two real units become one), while a missed duplicate only shows twice (merging two units by hand is planned for the admin console). So the rules say "different" whenever they're unsure. The tolerances are settings, to be tuned on real data.

**Daily sweep rules** (`src/sweep.ts`, tests in `test/sweep.test.ts`): **sure** (merged automatically) needs the same project and type, nothing conflicting (developer, code, bedrooms, building, floor), the same code when either has one, and size and price both known and within the tolerances above. **Possible** (listed for Hassan) is the same project and type with nothing conflicting and the size or the price within twice the tolerances (`LOOSE_FACTOR`), or the same unit code of 3+ characters in different projects. Units from the same message are never paired unless they name the same code, and only active and stale units are compared. A chain of sure pairs merges into one unit only when every pair inside the group is sure; a pair Hassan dismissed (`dismissed` option, `pairKey`) is never merged and keeps a chain apart (`mayAutoMerge`).
