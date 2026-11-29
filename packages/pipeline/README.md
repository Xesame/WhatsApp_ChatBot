# @reb/pipeline

The processing steps the worker runs for each message, plus reprocessing and export.

| File                  | What it does                                                                                                                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/steps.ts`        | `preprocess`, `classify`, `extract` jobs; `runClassification` / `runExtraction`, shared with `pnpm eval`                                                                                                                                                      |
| `src/context.ts`      | Builds what the model reads: the message, plus the message it replies to (or the original, for an edit), scrubbed                                                                                                                                             |
| `src/prefilter.ts`    | Free keyword check before any model call                                                                                                                                                                                                                      |
| `src/entities.ts`     | Name → canonical city / developer / project (exact, contained, fuzzy)                                                                                                                                                                                         |
| `src/admin.ts`        | `reprocess()` (send messages through again) and `exportUnits()` (Excel, CSV, JSON: English only)                                                                                                                                                              |
| `src/english-name.ts` | English names: a live web search for the official English name of an Arabic-only city/area, developer or project (`queueEnglishNames`, `runEnglishName`, `queueMissingEnglishNames` for `english-names --queue-missing`, `englishNameFor`). Only a suggestion |
| `src/lookup.ts`       | Name lookups: a live web search for an unknown project's developer and area (`queueLookups`, `runLookup`, `redoLookups` for `lookup --redo-memory`, `lookupFor` for Review)                                                                                   |
| `src/merge.ts`        | `mergeUnits()`: folds a duplicate into the kept unit (sources, prices, plans, corrections, notes, spellings), leaving it `merged`; idempotent, audited (`dedup.merge`)                                                                                        |
| `src/sweep.ts`        | `sweepDuplicates()`: the daily `dedup-sweep` job and `dedup --now`: merges sure duplicates, stores possible pairs in `duplicate_candidates`                                                                                                                   |
| `src/recheck.ts`      | `recheckWaitingUnits()`: after a name is learned, fixes waiting units in place (never ones Hassan reviewed)                                                                                                                                                   |

**Flow**

```
preprocess ──► classify ──► extract ──► units
   │              │            │
   │ voice note,  │ no listing │ price update / sold:
   │ media (until │ words, or  │ kept in extraction_runs
   │ Phase 3),    │ model says │ for Phase 4
   │ deleted,     │ not        │
   │ empty        │ relevant   │
   ▼              ▼            ▼
 skipped        skipped     processed
```

**Why it is designed this way**

- **Each step is its own job**, so it can fail, wait and be retried on its own. A failed model call marks the message `failed` with the reason and throws, and pg-boss retries it later (6 times, backing off from 1 minute). The next success clears the error.
- **Dedup (Phase 4).** A listing that matches an existing unit (`@reb/dedup` rules) adds a source to it, fills in details it lacked, and adds a price row if the terms changed; otherwise a new unit is created. Price updates and sold notices find their unit through the message they reply to (or, without a reply, through the matching rules). All of it runs under one advisory lock, so simultaneous reposts can't create twins.
- **Idempotent.** Applying a message first undoes everything it did before (`retract`: its sources, price rows, sold mark, and units only it created), then applies it again. Re-running `extract` never duplicates; new `extraction_runs` rows are added.
- **Lifecycle.** A daily job (03:17 Cairo time) marks active units not seen for `STALE_AFTER_DAYS` (45) as `stale`; a repost makes them `active` again.
- **Duplicate sweep.** A daily job (03:47 Cairo time) compares the stored units again and merges sure duplicates (rules in `@reb/dedup` `sweep.ts`). Each merge is its own short transaction under the same lock as matching, and checks the pair again first, so a unit just changed in Review is not merged on old facts. A merge keeps the dropped unit as `merged` with `merged_into_id` instead of deleting it, so old links and notes still resolve. Possible pairs go to `duplicate_candidates` once; a dismissed pair is never added again.
- **The model reads, code decides.** `runExtraction` gets raw phrases from the model, then matches names (`entities.ts`) and normalizes every field (`@reb/normalize`): numbers, currencies, the no-invention check, confidence and review reasons.
- **Re-check in place.** When Hassan adds a project, a spelling, or merges or renames an entry, the API runs `recheckWaitingUnits()` right after the change is saved and shows the counts ("Re-checked N waiting units, M cleared"). It matches each waiting unit's names again as the broker wrote them and recomputes its names, review reasons and confidence exactly as a fresh extraction would; the unit keeps its id and is never merged into another unit. Units Hassan touched in Review are skipped (checked again with the row locked). Units flagged on arrival are included even once cleared, so removing a learned spelling puts them back in the queue. Older units without `extras.written` get their names read back from `extras.unmatched` and the quoted names in their reasons. It is synchronous rather than a queue job: a few hundred units at most, no model calls. Running it twice changes nothing.
- **Media waits for Phase 3.** Images, PDFs and videos are marked `skipped` with the reason "Media extraction arrives in Phase 3"; `reprocess --status skipped` sends them through again once it exists. Voice notes are not processed (decided with Hassan).
- **Name lookups search, never remember.** `runLookup()` asks the `LLM_LOOKUP_MODELS` (Gemini with Google Search, then Groq browser search) about the project name only, and stores the answer with who searched and up to 3 sources. If no model got to search, nothing is saved and the job throws a retryable error so the queue tries again with growing waits (8 retries; at most 20 runs per name in all, waits while extraction is busy included); a search whose answer could not be read is saved as "not sure" for one day; a search that did not clearly say is saved as "not sure" and asked again after 30 days. Older answers from Gemini's memory (`method = 'memory'`) count as stale, so they are searched again the next time a unit needs them, or all at once with `lookup --redo-memory`. The answer is only a hint in Review, never written into a unit.
