# Real Estate Bot: Project Manual

This is the full technical manual. Together with [README.md](README.md), someone who has never seen the project should be able to understand it, set it up from zero, run it and fix it. Each chapter says what exists **now**. Parts that later phases will build are marked _(Phase N)_.

Reference material that could drift from the code is generated, not hand-written:

- [docs/generated/env.md](docs/generated/env.md): environment variables (from `packages/config/src/env.ts`)
- [docs/generated/database.md](docs/generated/database.md): tables, columns, indexes and entity diagram (from `packages/db/src/schema/`)
- [docs/generated/template.md](docs/generated/template.md): the 26 Primary Units columns and their rules (from `packages/schema/src/columns.ts`)
- [docs/generated/api.md](docs/generated/api.md): every API route with its parameters (from the Fastify route schemas)

Regenerate them with `pnpm run docs`.

[PITCH.md](PITCH.md) is the non-technical counterpart for investors and buyers. It is updated at the end of every phase, alongside this manual, and only claims what is built and tested. CI runs `pnpm docs:check` and fails if they are out of date.

## Build status

| Phase | Scope                                                                                                                                                                                                                                                    | Status                                                                         |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 0     | Foundation: monorepo, config, logging, Docker, database, seed                                                                                                                                                                                            | **Done**                                                                       |
| 1     | Capture (Baileys, raw messages, media)                                                                                                                                                                                                                   | **Done** (live WhatsApp test waits for the scraper number)                     |
| 2     | Text extraction and eval harness                                                                                                                                                                                                                         | **Built** (accuracy run waits for real cases and a Gemini key)                 |
| 3     | Media extraction (vision, PDF; voice notes dropped)                                                                                                                                                                                                      | **Built** (accuracy on real flyers waits for real cases)                       |
| 4     | Dedup, price history, lifecycle                                                                                                                                                                                                                          | **Done** (tolerances to tune on real data)                                     |
| 5     | API and owner admin (login, pairing, groups, review, names, stats)                                                                                                                                                                                       | **Done** (pairing from the browser waits for the scraper number)               |
| 6     | Multi-tenant firm dashboard (firms, invitations, search, listing page, saved searches, exports, share cards, Arabic and English)                                                                                                                         | **Done** (first paying firm waits for plans, pricing and the legal review)     |
| 5+    | Learning from reviews, stage A (names as written, suggestions, remembered spellings, re-check, learned price check, weekly Overview table), name suggestions from a live web search (Gemini with Google Search, then Groq browser search), payment plans | **Done** (stage B, examples from corrections, waits for about 20 real reviews) |
| 7     | Chat bots and alerts                                                                                                                                                                                                                                     | Not started                                                                    |
| 8     | Hardening and deploy                                                                                                                                                                                                                                     | Not started                                                                    |

**Waiting on Hassan**

- [ ] Scraper WhatsApp number, for the live Phase 1 test (pairing, groups, restart without loss).
- [x] `GEMINI_API_KEY` added to the cloud environment (2026-10-26); add it to `.env` on the server too. `GROQ_API_KEY`, `OPENROUTER_API_KEY` optional fallbacks.
- [ ] 20-50 real listing messages for `eval/cases` (chapter 12).
- [x] ~~The original `primary-units-template.xlsx`~~ Committed in `packages/schema/template/` (2026-10-26); the export matches it.
- [x] ~~Confirm: a lone "من"/"from" before a price means "starting from"~~ Confirmed by Hassan 2026-10-26.
- [x] ~~Phase 3 vision provider~~ Gemini chosen (2026-10-26); images may be sent as they are.

---

## 1. Overview and glossary

Hassan, a broker, runs this as a service. A bot reads Egyptian developer and broker WhatsApp groups and turns every listing into structured, deduplicated records that stay current. Brokerage firms pay for access to that shared listing pool. They get fresher and cleaner data than they would by reading the groups themselves.

**Users.** The **owner** (Hassan) controls everything. Each **firm** has a **firm admin** who manages the firm's users, and **agents** who search, save searches, get alerts and export.

| Term                            | Meaning in the code                                                                                                                            |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Entity**                      | A canonical city, developer or project: one official row per real-world thing (`cities`, `developers`, `projects`).                            |
| **Alias**                       | Another spelling of an entity, in any script (`entity_aliases`). "التجمع", "5th Settlement" and "Tagamoa" are aliases of the city _New Cairo_. |
| **Normalized name**             | The output of `normalizeName()`: lowercase, unified Arabic letters, no diacritics or punctuation. Aliases are matched on this.                 |
| **Seed**                        | The starter list of entities and aliases in `packages/db/seed/`, loaded by `pnpm db:seed`.                                                     |
| **Migration**                   | A numbered SQL file in `packages/db/migrations/` that changes the database structure.                                                          |
| **Unit / offering** _(Phase 2)_ | One row in `units`: a unit type with area and price range in one project, or a single named unit when a Unit Code is given.                    |
| **Source** _(Phase 4)_          | A WhatsApp message that mentioned a unit. One unit can have many sources.                                                                      |
| **Run** _(Phase 2)_             | One LLM extraction attempt on one message (`extraction_runs`), with its prompt version and model.                                              |
| **Prompt version** _(Phase 2)_  | The version string of the extraction prompt, recorded on every run so results can be compared.                                                 |
| **Firm**                        | A paying brokerage. Owns its users, saved searches, alerts and notes. Listings are shared.                                                     |
| **Saved search**                | A stored filter that can trigger alerts.                                                                                                       |
| **Firm admin / agent**          | The two roles inside a firm. A firm admin adds and removes the firm's agents and sees the firm's saved searches and usage.                     |
| **Access link**                 | A one-time link to set a password: an invitation (7 days) or a reset (1 day). Only a hash is stored.                                           |
| **Usage event**                 | One search, export or listing view by a firm user (`usage_events`), for billing and plan limits.                                               |
| **JID**                         | A WhatsApp address. Groups end in `@g.us`, people in `@s.whatsapp.net` (phone number) or `@lid` (private ID).                                  |
| **LID**                         | WhatsApp's private per-user ID, used in groups instead of the phone number. Preferred for sender hashing.                                      |
| **Sender hash**                 | `messages.sender_hash`: salted HMAC-SHA256 of the sender's ID. Same person → same hash; the number can't be recovered.                         |
| **Watched group**               | A group whose messages capture stores (`wa_groups.watched`). New groups start unwatched.                                                       |
| **Account**                     | A WhatsApp number the system uses: `scraper` (capture) or `query-bot` (Phase 7).                                                               |
| **Job / queue**                 | A unit of pipeline work in pg-boss (e.g. `preprocess` for one message), retried on failure.                                                    |

## 2. Architecture

```mermaid
flowchart TD
  WA[WhatsApp groups] -->|scraper number| capture
  capture -->|raw messages, media files| PG[(PostgreSQL 16)]
  capture -->|enqueue job| Q[[pg-boss queue in Postgres]]
  Q --> worker
  worker -->|preprocess media, extract, normalize, dedup, alerts| PG
  api --> PG
  web -->|HTTP| api
  chatbot -->|query bot number| Agents[Firm agents]
  chatbot --> PG
  chatbot -.->|fallback| TG[Telegram]
```

| Service | Responsibility                                                                                                 | Must never                         |
| ------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| capture | Stay connected to WhatsApp, save every message from watched groups with media and reply context, enqueue a job | Call an LLM or do heavy processing |
| worker  | Run all pipeline jobs with retries, backoff and rate limits                                                    | Talk to WhatsApp directly          |
| api     | Auth, firm scoping, search, review, admin actions, exports                                                     | Contain extraction logic           |
| web     | Firm dashboard and owner admin UI                                                                              | Query the database directly        |
| chatbot | Answer listing queries and deliver alerts, Telegram as fallback                                                | Use the scraper's WhatsApp number  |

**Why these choices**

- **Capture and worker are separate.** Capture only saves; it never waits for a model. If a model is slow, down or out of credit, messages still pile up safely in Postgres and are processed later. Old messages can be reprocessed after any prompt or model change.
- **The queue is in Postgres (pg-boss).** No Redis to run, back up or monitor. Jobs, retries and schedules live next to the data and are covered by the same backup.
- **Baileys** talks to WhatsApp over a WebSocket without a headless browser, so it is lighter and easier to deploy than whatsapp-web.js. It is unofficial, so the scraper and query bot use separate numbers and Telegram is the fallback.
- **One shared Zod schema** _(Phase 2)_ defines the listing fields once; database types, LLM JSON schema and API types come from it.
- **The LLM reads; code decides.** The model only pulls raw values out of messy text. All arithmetic, entity matching, currency handling, confidence scoring and merge decisions are deterministic code with tests.
- **Node runs TypeScript directly.** Node 24 strips type annotations at load time, so there is no compile step for the Node services: the code that runs is the code you read. `tsc` is used only as a type checker. The cost: TypeScript-only runtime features (`enum`, `namespace`) are not allowed, which `erasableSyntaxOnly` enforces. Use `as const` objects or Zod enums instead.
- **One Docker image for all services.** Each service is the same image with a different command, so they always share exact code and dependency versions.

**Runtime behaviour.** Every Node service starts through `runService` (`packages/runtime`): load config (refusing to start if a variable that service requires is missing), then logger, then database pool, then `/health`. On SIGTERM it shuts down cleanly. The API is the exception: it has its own Fastify server and serves `/health` on `API_PORT`.

**Capture in one picture (Phase 1)**

```mermaid
sequenceDiagram
  participant WA as WhatsApp
  participant C as WhatsAppConnection
  participant P as parseMessage
  participant I as Ingestor
  participant DB as Postgres
  WA->>C: messages.upsert (batch)
  C->>P: raw message + salt
  P-->>C: parsed (sender hashed) or ignore
  C->>I: handle(batch), in order, retried ~2 min on DB errors
  I->>DB: watched group? (30 s cache)
  alt text only
    I->>DB: one transaction: insert message + queue preprocess job
  else with media
    I->>DB: insert message + media_files(pending)
    I->>WA: download + decrypt file (background, 3 at a time)
    I->>DB: one transaction: media downloaded + queue job
  end
```

## 3. Repository map

```
realestate-bot/
  apps/
    capture/   src/main.ts (wiring), src/cli.ts (groups command)
    worker/    src/main.ts (pipeline jobs), src/cli.ts (reprocess, export, import, lookup --redo-memory, english-names --queue-missing)
    api/       src/app.ts, src/admin-routes.ts (owner API), src/auth-routes.ts (login), src/create-owner.ts
    api/       (also) src/app-routes.ts (firm dashboard API), src/link-routes.ts (set-password links), src/http.ts (shared guard)
    web/       React: src/firm/* (firm dashboard), src/pages/* (admin console, login, set password), src/i18n.tsx (English/Arabic)
    chatbot/   src/main.ts: skeleton service                          (Phase 7)
  packages/
    config/    env schema (Zod) and loadConfig()
    db/        Drizzle schema, migrations, client, migrate + seed scripts, seed data
    normalize/ normalizeName() and digit conversion
    runtime/   logger, health server, runService()
    queue/     pg-boss setup, job names and payloads, transactional enqueue
    whatsapp/  Baileys connection, Postgres auth store, message parsing, sender hashing
    ingest/    storing messages and media, groups, exactly-once queueing, crash recovery
    schema/    the listing fields (Zod), enums, model JSON schema, template column map, Excel export
    llm/       model client (fallback, rate limits, privacy scrub) and versioned prompts
    pipeline/  preprocess / classify / extract steps, entity matching, dedup/merge, lifecycle, reprocess, export
    dedup/     when two listings are the same unit; which unit a reply means; price changes
    media/     reads text in images (vision), PDFs (text layer, vision for scans) and Excel sheets
    auth/      owner login (Better Auth): sessions, password hashing, create-owner
    admin/     what the admin console does: review, corrections, names, groups, stats, settings, eval cases
    search/    listing search: one filter shape, EGP prices at query time, price per m², listing page data
    firms/     firms, invitations and reset links, teams, notes, saved searches, usage; every call scoped to the caller's firm
  eval/        labeled cases, recordings, scoring, the `pnpm eval` runner and `pnpm eval:from-review`
  scripts/docs.ts           generates docs/generated/* (env, database, template, API) and .env.example
  docs/generated/           generated reference docs (do not edit)
  docker-compose.yml        Postgres + migrate step + five services
  Dockerfile                one image for every service
  .github/workflows/ci.yml  lint, format, types, tests (with real Postgres), docs check, web build
```

| Package          | Owns                                                                                                               | Main files                                                                                 | Used by                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------- |
| `@reb/config`    | Environment variables: schema, defaults, validation                                                                | `src/env.ts`, `src/load.ts`                                                                | db, runtime, api, scripts          |
| `@reb/normalize` | Deterministic text normalization                                                                                   | `src/text.ts`                                                                              | db (seed) and, later, the pipeline |
| `@reb/db`        | Tables, migrations, pool, seed                                                                                     | `src/schema/*`, `migrations/*`, `src/seed.ts`, `seed/*`                                    | runtime, api, scripts              |
| `@reb/runtime`   | Logging, health checks, service lifecycle                                                                          | `src/logger.ts`, `src/health.ts`, `src/service.ts`                                         | all Node apps                      |
| `@reb/queue`     | Job queue (pg-boss): queues, payload schemas, retries                                                              | `src/queues.ts`, `src/boss.ts`                                                             | capture, worker, ingest            |
| `@reb/whatsapp`  | WhatsApp connection, login keys, message parsing, sender hashing                                                   | `src/connection.ts`, `src/parse.ts`, `src/auth-store.ts`                                   | capture; chatbot (Phase 7)         |
| `@reb/ingest`    | Storing messages and media, group management, queueing                                                             | `src/ingestor.ts`, `src/files.ts`, `src/groups.ts`                                         | capture; api (Phase 5)             |
| `@reb/schema`    | The listing fields, enums, model schema, template columns, Excel export                                            | `src/unit.ts`, `src/extraction.ts`, `src/columns.ts`, `src/export.ts`                      | db, normalize, llm, pipeline, eval |
| `@reb/llm`       | Model calls: fallback, rate limits, privacy scrub; prompts                                                         | `src/client.ts`, `src/privacy.ts`, `prompts/*.ts`                                          | pipeline, eval                     |
| `@reb/pipeline`  | Processing steps, entity matching, dedup/merge and price history (apply), lifecycle, reprocess, export             | `src/steps.ts`, `src/apply.ts`, `src/entities.ts`, `src/admin.ts`                          | worker, eval                       |
| `@reb/dedup`     | Same-unit rules, reply targeting, price-change detection (pure)                                                    | `src/match.ts`, `src/prices.ts`                                                            | pipeline                           |
| `@reb/media`     | Text inside images (vision), PDFs (text layer, vision for scans) and Excel sheets                                  | `src/describe.ts`, `src/image.ts`, `src/pdf.ts`, `src/sheet.ts`                            | pipeline, eval                     |
| `@reb/auth`      | Owner login: Better Auth setup, sessions, password hashing, creating the owner                                     | `src/auth.ts`, `src/owner.ts`                                                              | api                                |
| `@reb/admin`     | Review and corrections, names and spellings, groups, stats, failed jobs, settings, review → eval cases             | `src/review.ts`, `src/entities.ts`, `src/stats.ts`, `src/settings.ts`, `src/eval-cases.ts` | api, worker (export rate), eval    |
| `@reb/search`    | Listing filters (shared with exports, saved searches and the Phase 7 chat bots), search, listing details for firms | `src/filters.ts`, `src/search.ts`, `src/listing.ts`                                        | api, firms, web (filters only)     |
| `@reb/firms`     | Firms, access links, teams, notes, saved searches, usage, all scoped to the caller's firm                          | `src/actor.ts`, `src/team.ts`, `src/links.ts`, `src/notes.ts`, `src/saved-searches.ts`     | api                                |

Packages planned for later phases and not created yet: `chat-core` (Phase 7).

**Dependency direction:** `apps → (runtime, ingest, pipeline, admin, auth, firms, search) → (whatsapp, queue, llm, media, dedup, normalize, schema) → db → (config, normalize, schema)`. `schema` depends on nothing of ours. Packages never import from apps.

**Library versions** (checked 2026-10-25):

| Library                                      | Version                          | Note                                                                   |
| -------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------- |
| Node.js                                      | 24 LTS (Docker), ≥ 22.18 locally | 22.18+ runs TypeScript without flags                                   |
| pnpm                                         | 12.15.0                          |                                                                        |
| TypeScript                                   | 6.0.3                            | 7.0 exists but typescript-eslint supports < 6.1                        |
| drizzle-orm / drizzle-kit                    | 0.45.4 / 0.31.11                 | latest stable; 1.0 is still beta                                       |
| pg (node-postgres)                           | 8.23.1                           |                                                                        |
| zod                                          | 4.6.7                            |                                                                        |
| pino                                         | 10.4.0                           |                                                                        |
| fastify                                      | 5.12.7                           |                                                                        |
| vite / react                                 | 8.3.5 / 19.3.1                   |                                                                        |
| vitest                                       | 5.0.5                            |                                                                        |
| eslint / typescript-eslint / prettier        | 10.13.0 / 8.72.0 / 3.9.10        |                                                                        |
| pg-boss                                      | 12.38.0                          |                                                                        |
| baileys                                      | 7.0.0-rc14                       | npm's `latest` tag; the 6.x line is marked `legacy`. See decision log. |
| qrcode                                       | 1.5.4                            | Pairing QR code in the logs and, as an image, in the admin console     |
| grammY                                       | 1.46.0                           | Phase 7                                                                |
| better-auth                                  | 1.7.13                           | Owner login                                                            |
| @fastify/swagger / fastify-type-provider-zod | 9.9.2 / 7.0.0                    | Route schemas from Zod; the API reference is generated from them       |
| react-router / @tanstack/react-query         | 8.4.0 / 5.104.1                  | Admin console                                                          |
| tailwindcss                                  | 4.3.3                            | Admin console styling (hand-written components, no UI library)         |
| exceljs                                      | 4.4.0                            | Excel export                                                           |

## 4. Data model

The full generated reference, with every column and an entity diagram, is in [docs/generated/database.md](docs/generated/database.md).

**Canonical entities (Phase 0)**

```mermaid
erDiagram
  developers ||--o{ projects : builds
  cities ||--o{ projects : contains
  cities ||--o{ entity_aliases : "also called"
  developers ||--o{ entity_aliases : "also called"
  projects ||--o{ entity_aliases : "also called"
```

- `cities`, `developers`: an English name (unique, used in exports) and an Arabic name.
- `projects`: belong to one developer and one city. The English name is unique per developer.
- `entity_aliases`: every known spelling. Exactly one of `city_id`, `developer_id`, `project_id` is set (a CHECK constraint enforces it). The same normalized spelling cannot point at the same entity twice, but it may name a city _and_ a project (for example "Madinaty").
- Deleting a city or developer that still has projects is refused (`ON DELETE RESTRICT`). Deleting an entity deletes its aliases (`ON DELETE CASCADE`).
- IDs are small integers (identity columns) because these tables are small and you will read and type these IDs by hand.

**How names are matched.** Both the stored alias and the incoming text go through `normalizeName()` (chapter 6), then:

1. exact match on `alias_normalized` (index), and if nothing is found
2. fuzzy match with pg_trgm: `alias_normalized % $1 ORDER BY similarity(...) DESC` (GIN trigram index).

The matching function itself arrives with extraction in Phase 2. The table and indexes are ready.

**Capture tables (Phase 1)**

```mermaid
erDiagram
  wa_groups ||--o{ messages : contains
  messages ||--o| media_files : "has file"
```

- `wa_groups`: every group the scraper number is in. `watched` (default false) decides whether messages are stored; `source_type` is developer or broker; `is_member` turns false when the number leaves.
- `messages`: one row per stored message, unique per (group, WhatsApp ID). Holds the text or caption, `sender_hash`, `quoted_wa_message_id` (reply context), `edit_of_wa_message_id` (edits are new rows), `deleted_at` ("delete for everyone"), `is_forwarded`, and processing fields: `status` (`pending` → `processing` → `processed` / `skipped` / `failed`), `error`, `attempts`, `enqueued_at`.
- `media_files`: at most one per message. `status`: `pending` → `downloaded`, or `failed` (5 attempts) / `skipped` (over the size limit). `sha256` and `path` (content-addressed under MEDIA_DIR). `media_ref` lets the file be downloaded again. From Phase 3: `derived_text` (the text found in the file), `derived_method` (`vision`, `pdf`, `spreadsheet`, `skipped`, `failed`), `derived_at` and `derived_error`.
- `wa_auth`: WhatsApp login keys per account. **Treat as a secret**: whoever has these rows can act as the number.
- `wa_connections`: live status per account (`state`, QR/pairing code while pairing, last connect/disconnect and reason, last message time).
- Status and type columns have CHECK constraints, so the database rejects unknown values.

**Firm data (Phase 6).** Every table with `firm_id` (`saved_searches`, `firm_notes`, `usage_events`) is read and written only through `@reb/firms`, which takes the signed-in person on every call and filters by their firm. Listings (`units` and everything behind them) are shared by all firms. A database check makes everyone but the owner belong to exactly one firm.

**Tables added by later phases:** `users`, `sessions`, `accounts`, `review_corrections`, `audit_log`, `settings` (Phase 5); `firms`, `access_links`, `saved_searches`, `firm_notes`, `usage_events` and the user's firm, language and removed flag (Phase 6); `chat_identities`, `alert_deliveries` (Phase 7). Each arrives as its own migration in the phase that uses it.

**Listing tables (Phase 2)**

```mermaid
erDiagram
  messages ||--o{ extraction_runs : "model calls"
  messages ||--o{ units : "extracted from"
  extraction_runs ||--o{ units : produced
  projects ||--o{ units : ""
  developers ||--o{ units : ""
  cities ||--o{ units : ""
```

- `units`: one row per unit offering. The 26 template columns in template order, then internal columns: `status`, `price_currency`, `down_payment_amount`, `installment_years`, `installment_frequency`, `ready_to_move`, `confidence`, `needs_review`, `review_reasons`, `flagged_on_arrival` (true when the unit arrived needing review or has been reviewed, kept for the coming progress numbers), `extras` (see below), `source_message_id`, `extraction_run_id`, `first_seen_at`, `last_seen_at`. Every allowed value is enforced by a CHECK constraint generated from `@reb/schema`.
  - `extras` keys (learning from reviews): `written` (the project, developer and area names exactly as the broker wrote them, merged when a repost joins the unit), `suggested` (the closest known name when the match was too weak to attach, shown in Review as "closest: X"), `priceFactor` (the price part of the confidence score, kept from when the unit was created), and `unmatched` (names nothing matched). Whether Hassan used or ignored the search's suggestion is not kept here: it is the `lookup.used` / `lookup.ignored` row in `audit_log`.
- `entity_aliases.review_unit_id`: set when a spelling was learned from a Review decision (`source` is `review`); it is the unit the decision was made on, and Places & names shows it as "from review of unit N". Both new columns arrive in migration 0009.
- `unit_payment_plans` (migration 0011, plus `cleared` in 0012): one row per payment plan a post offered. Columns: `unit_id`, `source` (`message` or `review`) with `source_message_id` (set exactly when the source is a message), `position` (the order the post listed them), `label`, `down_payment_percent` and `down_payment_amount`, `installment_amount`, `installment_frequency` (monthly, quarterly, semi-annual, annual), `installments_count`, `installment_years`, `plan_price` (a total that applies only to this plan), `cash` (a pay-in-full option), `notes`, `currency`, `observed_at` (the message's sent time, or the review's time) and `cleared` (a marker row, see below). Amounts are in minor units like all money. A unit keeps the rows of every post that stated plans, like price history, and its **current plans are the rows of its newest source** (newest `observed_at`, then newest id). Nothing is flagged "current", so retracting or reprocessing a message, or re-running a group out of date order, always ends with the right plans. A `cleared` row (Review's "Clear all plans") is a "no plans" marker: when it is the newest source the unit has no plans, and the marker is never shown or searched as a plan. Deleting a unit or message deletes its plan rows.
- `name_lookups` (migrations 0010, 0014, 0015): what a live web search says about one project name. One row per normalized name (unique): `name` as written, `name_normalized`, `developer` and `city` (as the search answer spelled them, either may be empty), `known` (false for "not sure": a search ran but did not clearly say), `model`, `prompt_version`, `method` (`search`, or `memory` for the older answers from Gemini's memory, which are asked again), `provider` (`gemini` or `groq`: who searched), `sources` (up to 3 pages the search used, `[{ url, title }]`), `unusable` (migration 0015: a search ran but its answer could not be read; asked again after a day), `created_at`, `updated_at`. Only names are stored here, never message text. See chapter 6, name suggestions.
- `english_names` (migration 0016): the official English name of a city/area, developer or project we only know in Arabic, as found by a live web search. One row per `kind` and normalized Arabic `name` (unique): `found`, `english_name`, `model`, `prompt_version`, `provider` (`gemini` or `groq`), `sources` (up to 3 pages), `unusable`, `created_at`, `updated_at`. It is only a suggestion: Places & names shows it under "English name needed" and nothing changes until the owner clicks Use. See chapter 6 (English names) and chapter 7 (English-only exports).
- `extraction_runs`: every model call, kept forever (reprocessing adds rows, never deletes): purpose (`classify`/`extract`), prompt version, provider, model, the request as sent, the raw answer, the parsed answer, tokens, cost, latency, status.
  **Dedup and price history (Phase 4)**

```mermaid
erDiagram
  units ||--o{ unit_sources : "mentioned by"
  messages ||--o{ unit_sources : mentions
  units ||--o{ unit_prices : "price history"
  messages ||--o{ unit_prices : "stated by"
```

- One unit per real offering. `unit_sources` links it to every message that mentioned it, with a role: `listing` (posted or reposted), `price_update`, `sold`.
- `unit_prices` is the price history: one row for the first price, then one each time the price or payment terms change. A repost with the same terms adds a source, not a price row. The unit's own price columns always hold the most recent observation.
- `units.first_seen_at` / `last_seen_at` are the earliest and latest source messages.
- `units.building` (migration `0013_unit_building`): the building or block label as written ("V-02", "Building B", "عمارة 5"), often taken from a heading above many units in a price list. It is not one of the 26 template columns; it keeps units in different buildings apart in dedup and shows on the firm listing page.

**Unit statuses**

| Status      | Meaning                                                    | Set by                                                |
| ----------- | ---------------------------------------------------------- | ----------------------------------------------------- |
| `active`    | Currently on offer                                         | New listing; a repost or price update of a stale unit |
| `stale`     | Not posted or updated for `STALE_AFTER_DAYS` (45) days     | Daily lifecycle job (03:17 Cairo time)                |
| `sold`      | A sold notice said so (`sold_by_message_id` records which) | Sold reply or matching sold notice                    |
| `withdrawn` | Taken off the market                                       | Owner, from the admin page (Phase 5)                  |

Stale and sold units are kept, with their history; exports include only `active` units unless `--all` is given.

**Primary Units template mapping:** generated from the column map in `packages/schema`: **[docs/generated/template.md](docs/generated/template.md)** (header, database column and rule for all 26 columns). The export writes exactly those headers in that order (tests compare the headers and sheet name with Hassan's original file in `packages/schema/template/`).

**Template rules agreed with Hassan (2026-10-25)**, implemented in Phase 2:

| Question                              | Decision                                                                                                                                                                                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Category values                       | `Residential`, `Commercial`, `Administrative`, `Medical`                                                                                                                                                                                 |
| Down Payment                          | Stored both ways: the template column is a **percent (0–100)**; when a message states an amount, the amount is also kept internally, and the percent is computed in code when the price is known                                         |
| Maintenance Currency                  | `EGP`, `USD` or `%` (percent of the price)                                                                                                                                                                                               |
| Price currency                        | **EGP is the main currency.** Prices are stored in their original currency; the export converts USD prices to EGP using **one exchange rate the owner sets** (a setting, updated by hand). The original USD price stays in the database. |
| Delivery Year for ready-to-move units | **Blank**, with "Ready to move" written in Notes; the internal `ready_to_move` flag is set                                                                                                                                               |
| Row granularity                       | **One row per unit type** (with Min/Max ranges); a message naming a specific unit (Unit Code) gets its own row                                                                                                                           |

**Money** is stored as integers in minor units (piastres / cents) with `price_currency`: `min_price = 650000000, price_currency = 'EGP'` is EGP 6,500,000. Prices are stored in the currency they were stated in; the Excel export converts USD to EGP with the owner-set `USD_EGP_RATE`.

## 5. Pipeline

Each step is its own pg-boss job type, idempotent, with retries and backoff. Jobs carry only IDs and read everything else from the database.

**Step 1: capture (Phase 1, in the capture service, not a job)**

|             |                                                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Input       | WhatsApp `messages.upsert` events from the scraper number                                                                                                                                  |
| Output      | `messages` row (+ `media_files` row and file on disk), then one `preprocess` job                                                                                                           |
| Ignored     | Unwatched groups, private chats, status updates, own messages, stickers, reactions, polls, system notices                                                                                  |
| Idempotency | Unique (group, WhatsApp ID) → a redelivered message is skipped. `enqueued_at` is set in the same transaction as the job, only if empty → exactly one job per message.                      |
| Retries     | Storing a batch: about 2 minutes (database outage). Media download: up to 5 attempts, swept every 5 minutes; then the message is queued without the file.                                  |
| Restart     | Messages that arrived while capture was down are delivered by WhatsApp on reconnect. On start, a sweep finishes interrupted downloads and queues anything never queued.                    |
| Known gap   | WhatsApp acknowledges a message before we store it. If the database is down for more than ~2 minutes while messages arrive, those messages are lost (their IDs are logged at error level). |

**Job: `preprocess`** (step 2, routing)

|         |                                                                                                                                                                                                                                                                                                                                                                                           |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payload | `{ messageId }`                                                                                                                                                                                                                                                                                                                                                                           |
| Does    | Images and documents → `transcribe`. Voice notes and videos → only their caption is read ("Voice notes are not processed" / "Videos are not processed" when there is none). A text the same sender posted within `CAPTION_WINDOW_SECONDS` (2 min) of an image or file → `skipped` ("Caption of message N; read together with it"). Other text → `classify`. Deleted or empty → `skipped`. |
| Retries | 8, exponential backoff from 30 s                                                                                                                                                                                                                                                                                                                                                          |

**Job: `transcribe`** (Phase 3, step 2 for files)

|         |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Payload | `{ messageId }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Does    | Reads the file from `MEDIA_DIR` and saves its text on `media_files.derived_text`: images by vision, PDFs by their text layer (vision only for pages without text, up to `PDF_MAX_PAGES`), Excel by its cells. Each vision call is an `extraction_runs` row (`purpose = transcribe`, `media_file_id`) with tokens, cost and latency. Then queues `classify`, **delayed until the caption window has passed**, so a caption sent after the flyer is included. A file that never downloaded goes on with its caption. |
| Retries | 4, backoff from 2 min. On the **last** attempt a file that still can't be read goes on with its caption instead of being lost.                                                                                                                                                                                                                                                                                                                                                                                     |
| Context | The model then reads: the caption, `[Text in the attached file]` + the transcription, and `[Same sender, posted right before or after]` + nearby texts. Replies under a flyer see the flyer's text too.                                                                                                                                                                                                                                                                                                            |

**Job: `classify`** (Phase 2, step 4)

|         |                                                                                                                                                                                                                                                                                                      |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payload | `{ messageId }`                                                                                                                                                                                                                                                                                      |
| Does    | Builds the context (message + the message it replies to, contact details scrubbed). Free keyword check first: no listing words → `skipped` without calling a model. Otherwise one model call → `listing`, `price_update`, `sold` or `not_relevant`. Not relevant → `skipped`; else queues `extract`. |
| Retries | 6, backoff from 60 s. A failure means every model in the fallback list failed: the message is marked `failed` with the reason until a retry succeeds.                                                                                                                                                |

**Job: `extract`** (Phase 2, steps 5-6)

|             |                                                                                                                                                                                                                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payload     | `{ messageId, intent }`                                                                                                                                                                                                                                                                              |
| Does        | One model call returns raw phrases per unit; code matches names and normalizes every field (chapter 6). Listings: the message's units are replaced in one transaction. Price updates and sold notices: kept in `extraction_runs` for Phase 4. Message → `processed` (or `skipped` "No units found"). |
| Idempotency | Re-running replaces this message's units; model calls are always added, never replaced.                                                                                                                                                                                                              |
| Retries     | 6, backoff from 60 s                                                                                                                                                                                                                                                                                 |

All waiting jobs are kept 60 days. **Without a model API key** the worker logs a warning and does not start `classify`/`extract`: messages wait in the queue until a key is added and the worker restarts.

**Reprocessing** (after a prompt or model change, or when Phase 3 adds media):

```sh
docker compose exec worker node apps/worker/src/cli.ts reprocess --status skipped
docker compose exec worker node apps/worker/src/cli.ts reprocess --from 2026-10-01 --to 2026-11-01
docker compose exec worker node apps/worker/src/cli.ts reprocess --group 3
docker compose exec worker node apps/worker/src/cli.ts reprocess --message 120,121
```

Matching messages go back to `pending` and through every step again with the current prompts and models. Old model calls stay in `extraction_runs` for comparison.

**Steps 7-8: dedup, price history, sold** (inside the `extract` job, one transaction, one advisory lock so simultaneous reposts can't create twins)

- **Listing:** for each unit, find an `active` or `stale` unit that matches (chapter 6). Match: add a source, fill in details the unit lacked, add a price row if the terms changed, `stale` → `active`. No match: create a unit with its first source and price row. Two units in one message never merge into the same existing unit.
- **Price update:** if it replies to (or edits) an earlier message, the target is among that message's units: the only one, or the one the update names (type, bedrooms, area). If it can't tell which, nothing changes and the units are flagged for review. Without a reply, the matching rules find the unit. The new terms are merged into the current ones (unstated terms are kept) and a price row is added.
- **Sold:** same targeting; the unit becomes `sold`. Reprocessing the notice undoes and reapplies it.

**Job: `lifecycle`** (daily, 03:17 Cairo time): `active` units whose `last_seen_at` is older than `STALE_AFTER_DAYS` become `stale`. Retries 3.

_(Phase 7)_ alerts.

## 6. Extraction

**The split (build plan, section 7).** The model reads messy text and copies phrases; code does everything deterministic.

| The model (Gemini, then Groq, then OpenRouter)                                        | Code (`@reb/normalize`, `@reb/pipeline`)                                  |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Says what a message is about (classify)                                               | Free keyword check before calling it                                      |
| Returns one entry per unit type, with phrases copied as written ("يبدأ من 6.5 مليون") | Turns phrases into numbers, currencies, years, counts                     |
| Chooses unit type, finishing, category from fixed lists                               | Matches names to canonical entities; infers category from unit type       |
| Quotes the evidence for project, unit type, area, price                               | Checks every value and quote really appears in the message (no invention) |
| Writes a short English note                                                           | Computes confidence and review reasons                                    |

**Prompts and versions.** `packages/llm/prompts/classify.ts` and `extract.ts`, each with a `VERSION` (currently `classify-2026-10-26.1`, `extract-2026-11-23.1`). Every `extraction_runs` row records it. To change a prompt: edit it, bump `VERSION`, run `pnpm eval`, compare with the previous report, and get approval if a key field drops by more than 2 points (chapter 12).

**Models and fallback.** Set in `.env` as `provider:model` lists in fallback order:

- Classification: `LLM_CLASSIFY_MODELS`, default `gemini:gemini-flash-lite-latest,groq:openai/gpt-oss-120b,openrouter:openrouter/free`
- Extraction: `LLM_EXTRACT_MODELS`, default `gemini:gemini-flash-latest,groq:openai/gpt-oss-120b,openrouter:openrouter/free`

| Order | Provider                                                                                 | Key                                    | Why                                                                                                                                                                                                    |
| ----- | ---------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1     | Google Gemini (`gemini-flash-lite-latest` to classify, `gemini-flash-latest` to extract) | `GEMINI_API_KEY` (aistudio.google.com) | Free tier, good Arabic, full JSON Schema support; likely also the vision model in Phase 3. The `-latest` names are Google's aliases for the current Flash models, so model retirements need no change. |
| 2     | Groq (`openai/gpt-oss-120b`)                                                             | `GROQ_API_KEY` (console.groq.com)      | Free tier, a different company, very fast. Users report it sometimes ignores the schema; our validation turns that into a retry or the next model.                                                     |
| 3     | OpenRouter (`openrouter/free`)                                                           | `OPENROUTER_API_KEY` (openrouter.ai)   | Free router across many models; sent with `require_parameters: true` so it only picks models that honour the JSON schema. About 50 free requests a day (1,000 after a one-time $10 top-up).            |
| (off) | Cerebras                                                                                 | `CEREBRAS_API_KEY`                     | Paid since late October 2026; add `cerebras:gpt-oss-120b` to a list to use it.                                                                                                                         |

A model whose provider has no key is skipped, so any one key is enough to run.

**Cut-off answers never count.** Groq, OpenRouter and Cerebras get an explicit output limit (`max_completion_tokens`, 16,384 by default, `DEFAULT_MAX_OUTPUT_TOKENS` in `packages/llm/src/models.ts`; gpt-oss models also get `reasoning_effort: low`), because Groq otherwise stops at 3,072 tokens and a long price list lost most of its units. An answer that still stops at the limit (`finish_reason: length`, or Gemini `MAX_TOKENS`) is recorded as an error, "answer cut off (output limit)", and the next model is tried, exactly like an HTTP error; a request too large for a provider (413, or a tokens-per-minute error) also moves on to the next model.

Requests use `response_format: json_schema, strict: true`. A rate limit, timeout, server error or refusal moves to the next model; an answer that fails validation gets one retry on the same model with the error appended. Each model has its own requests-per-minute limit (`LLM_REQUESTS_PER_MINUTE`, default 10); classification and extraction use different Gemini models so they don't share one limit. The client waits for a free slot instead of failing; a daily quota error (429) moves on to the next provider.

**Normalization rules** (each has tests in `packages/normalize/test`):

| Rule                     | Examples                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Numbers                  | `٣٫٥` → 3.5 · `1,250,000` / `1.250.000` → 1250000 · `3,5` → 3.5                                                                                                    |
| Multipliers (money only) | `3.5 مليون`, `3.5M` → 3,500,000 · `850 ألف`, `850k` → 850,000 · `6.500 مليون` → 6,500,000                                                                          |
| Halves, words, compounds | `مليون ونص` → 1.5M · `نص مليون` → 500k · `مليونين` → 2M · `تلاتة مليون` → 3M · `9 مليون و 200 ألف` → 9.2M                                                          |
| Ranges                   | `6.5 - 9 مليون` → 6.5M–9M (the multiplier applies to both) · `من 120 ل 180` → 120–180                                                                              |
| Starting from            | `يبدأ من 6.5 مليون`, `starting from`, a lone `من` → Min only, Max empty                                                                                            |
| Single value             | `150 متر` → Min = Max = 150                                                                                                                                        |
| Bare price               | `السعر 6.5` (no million/thousand) → read as 6.5 million and flagged for review                                                                                     |
| Areas                    | `m` means metres, not million: `BUA 320 m` → 320. Areas outside 10–100,000 m² are dropped.                                                                         |
| Currency                 | `$`, `USD`, `dollar`, `دولار` → USD, otherwise EGP                                                                                                                 |
| Delivery                 | `Q3 2027` → 2027 · `Q4-28` → 2028 · `بعد 3 سنين` → message year + 3 · `استلام فوري`, `RTM`, `جاهز` → ready to move, year blank · two years → first, flagged        |
| Installments             | `8 years quarterly` / `على 8 سنين ربع سنوي` → 8 × 4 = 32 · `96 شهر` → 96 monthly · `على 7 سنين` → 7 years, count unknown                                           |
| Percent or amount        | `10%`, `١٠٪`, `10 في المية` → percent · `مقدم 500 ألف` → amount (down payment percent then computed from the price)                                                |
| Floor                    | `أرضي` → Ground · `روف` → Roof · `الدور التالت`, `3rd floor` → 3 · `First Floor` → 1 · `1-5` → 1-5 · `5th & 6 & 7`, `5/6/7` → 5-7 (consecutive) · `2 & 5` → `2, 5` |
| Rooms                    | `3 غرف`, `3BR`, `تلات غرف` → 3 · `غرفتين` → 2 · `3+1` → 3                                                                                                          |

**No invention.** Every value the model returns for a copied field (names, areas, price, delivery, payment terms...) must appear in the message (compared ignoring spacing, punctuation, diacritics and digit style). If not, it is dropped and the unit is flagged: `Dropped price "12 مليون": not found in the message`. Evidence quotes are checked the same way.

**Entity matching** (`packages/pipeline/src/entities.ts`), for developer, project and city separately:

1. exact normalized alias (`MIVIDA`, `ميفيدا` → Mivida);
2. a known alias contained as whole words, longest first (`ميفيدا التجمع` → Mivida); aliases of 3 characters or fewer only match exactly;
3. fuzzy trigram similarity. At **0.70 or more** the name attaches to the entity and the unit is flagged for review. From **0.40 up to (not including) 0.70** the name is **not attached**: the closest entity is only kept as a suggestion (`extras.suggested`) and the unit is flagged, so Review can show "closest: X". Below 0.40 nothing is kept. The 0.70 line (`ATTACH_THRESHOLD`) comes from real data: wrong matches scored 0.43-0.52, right ones 0.77-0.80, and one-letter typos such as `mivda` → Mivida score about 0.44, so a typo becomes a suggestion that Hassan confirms once (and the bot then remembers it).

A matched project fills in its developer and city; if the message names a different developer or city, the project's wins and the conflict is flagged. Unknown names are kept in `extras.unmatched` and flagged. Every unit also keeps the names as written (`extras.written`), so they can be matched again later when the bot learns something (chapter 7, re-check).

**Confidence (0-1) and review.** Confidence = 0.25 × project match + 0.15 × developer (or city) + 0.15 × unit type + 0.25 × price (0.6 if the million/thousand was assumed) + 0.20 × area. A unit needs review if confidence < 0.7 or any reason was recorded: no price, no area, no unit type, dropped value, bad evidence, fuzzy or unknown name, USD price, price per m² outside the usual range (below), ambiguous delivery, out-of-range down payment.

**Price check that learns.** Price per m² is checked against a range. Once **3 or more** units of the same project and unit type have been **approved** in Review (EGP prices only; dollar units are ignored), the usual price is their median price per m², and a new unit more than **2.5 times above or below** it is flagged. With fewer than 3 approvals the fixed range of 3,000-1,000,000 EGP per m² is used. The check is plain arithmetic in code (`packages/pipeline/src/price-range.ts`), never the model. It is **not** applied when a repost merges into an existing unit, so a merge never raises a new price flag. The price part of the confidence score is the one worked out when the unit was created and is kept when a unit is re-checked.

**Payment plans.** A post often offers several plans (for example 0%, 10%, 15%, 20% and 30% down, each with its own quarterly amount). The prompt (`extract-2026-11-21.1`) tells Gemini to copy **every** plan, even a single one, into `payment_plans`, as phrases exactly as written: label, down payment, installment amount, installments ("Rest over 10 years"), a plan-only total price, a cash discount and notes. Plans that apply to every unit in a post are copied into each unit. Code (`packages/normalize/src/plans.ts`) does the rest, and the model does no arithmetic:

- Every copied phrase goes through the no-invention check; a phrase not found in the post is dropped and the unit is flagged. A plan left with nothing in it is dropped.
- **Down payment:** a percent and an amount are both kept when both are written (`10%` gives a percent, `DP: 395,200 L.E` an amount). If the percent is missing, it is taken from the plan's **label** only when the label contains exactly one percent, says it is a down payment (`DP`, `down payment`, `deposit`, `مقدم`, `دفعة`; whole words only, so "Downtown 10%" does not count, and "دفعة استلام", payment on delivery, does not count) and is not a cash, discount or maintenance label ("Cash 15% discount" never becomes a down payment). This guard exists because the live accuracy check found percents written only in labels.
- **Installments:** the amount, the frequency (monthly, quarterly, semi-annual, annual) and the length in years, with the count worked out in code (8 years quarterly = 32). Lengths and counts are never mistaken for money ("على 8 سنين" is not 8 pounds), and a bare number under 1,000 counts as money only when the phrase names a currency.
- Arabic digits and separators are converted first (`١٢٬٠٠٠` = 12,000). The currency is read from the plan's own phrases, else the unit's.
- **Cash-only plans:** a plan with no installments that has a cash discount or a cash label (`Cash`, `كاش`, `نقد`) is stored as `cash`.
- **The unit's own columns** (down payment, installments, frequency; they feed the 26-column template and the price history) follow the **first plan listed**. A post with one plan therefore behaves exactly as before. Old recordings and fallback models that return no plans still use the old top-level fields.
- **The newest post that states plans wins.** A post without plans leaves the unit's plans alone. A price-only update (a new price, no plans) keeps the old plans visible and puts the unit back in Review with the reason `Price changed; check the payment plans` (only when the unit has plans with amounts). Hassan's own plan edits in Review count as a post made at that moment, so a newer post replaces them.
- **Per-month figure:** a quarterly amount / 3, semi-annual / 6, annual / 12, worked out in code (`monthlyEquivalent`), used for display and for the monthly-payment search filter.

**Name suggestions from a live web search.** When a unit has a written project name but its developer or area is missing, a `lookup` job searches the web once for that project (`packages/pipeline/src/lookup.ts`, search calls in `packages/llm/src/search.ts`, prompt `packages/llm/prompts/lookup.ts`, `lookup-2026-11-23.1`). The answer is kept in `name_lookups` and shown in Review as a hint with up to 3 source links. It is never attached to a unit by itself.

- **From a search, never from memory.** First **Gemini with Google Search** (Gemini's own `generateContent` endpoint with `tools: [{ google_search: {} }]`; the OpenAI-compatible endpoint cannot switch it on). If Gemini cannot search (quota 429, "not available on the free tier" or another 400/403, a server error, a timeout, or an answer whose `groundingMetadata` shows no search query or result), then **Groq `openai/gpt-oss-120b` with its built-in `browser_search`** (an answer counts only if `executed_tools` lists a search). If neither got to search, nothing is saved and the job is retried by the queue with growing waits (about 1, 2, 4, 8 ... minutes, 8 retries; then it shows in Failed jobs), so the free quota is not burned; a model is never asked without search. Models: `LLM_LOOKUP_MODELS` (default `gemini:gemini-flash-latest,groq:openai/gpt-oss-120b`); only `gemini` and `groq` can search, other providers and models without an API key are skipped. With no search model available, lookups are skipped (logged once).
- **Only names go to the model:** the project as written and the developer as written, if any. Never message text, sender names or phone numbers (the client also refuses any request that still contains a phone number).
- **The answer is read defensively.** Search calls cannot use JSON mode, so the prompt asks for one JSON object (`known`, `developer`, `city`); code removes code fences and reads the first JSON object; extra fields are ignored. An answer that is not that JSON moves on to the next model. If a model did search but no model gave a readable answer, the name is saved as "not sure" with who searched (`unusable = true`) and asked again after **one day**, not 30, and not at once (that would likely spend the quota on the same result).
- **Sources:** up to 3 pages, from Gemini's `groundingChunks` (Google redirect links; the title is the site's domain) or Groq's search results (else its citations, else web addresses written in the tool output). None are stored rather than invented.
- **One lookup per name**, however many units mention it. A known answer from a search is kept. A "not sure" answer (a search ran but did not clearly say) is kept too (so we do not ask on every message) and asked again after 30 days, since new projects become known.
- **Old answers from memory are redone.** Rows saved before lookups searched (`method = 'memory'`, set by migration 0014) no longer count: the next time a unit needs the name it is searched again, and `lookup --redo-memory` queues them all at once (below). Review no longer shows them.
- **Extraction comes first:** the lookup waits (it re-queues itself after 60 seconds) while messages are still being extracted, because the queues share one free-tier rate limit. The re-queued job carries how many runs the name has used (`attempt`), so one name gets at most **20 runs in all** (waits and failed tries together); then it goes to Failed jobs.
- Running the job twice changes nothing: a name with a fresh answer is skipped, and saving the answer overwrites the same row.

```sh
docker compose exec worker node apps/worker/src/cli.ts lookup --redo-memory
```

Queues a search for every name needed by a unit waiting for review (active or stale) whose answer is from memory, "not sure" for over 30 days, or missing. Names already answered by search, or already waiting, are skipped, so it is safe to run twice. The worker then searches them one at a time, at its rate limit, after the messages waiting for extraction.

**English names from a live web search.** Exports are English only (chapter 7), so a city/area, developer or project needs a real English name. Entities created from an Arabic written name (older data) have Arabic in `name_en`. A `name-english` job searches the web once for "official English name of <kind> <Arabic name> in Egypt real estate" (`packages/pipeline/src/english-name.ts`, prompt `packages/llm/prompts/english-name.ts`, `english-name-2026-11-29.1`, answer `{ found, english_name }`). It uses the same machinery as name lookups: Gemini with Google Search first, then Groq browser search (`LLM_LOOKUP_MODELS`), proof of a search required, never memory, only the kind and the Arabic name are sent, waits while extraction is busy, same retry waits and the same cap of 20 runs per name. The answer is saved in `english_names` with who searched and up to 3 sources; an answer that still has Arabic letters counts as "not found". "Not found" is asked again after 30 days, an unreadable answer after one day. It is queued when the "+ New" form opens for an Arabic name (`POST /api/admin/english-names/search`) and for every entity missing one by:

```sh
docker compose exec worker node apps/worker/src/cli.ts english-names --queue-missing
```

Safe to run twice. Places & names then lists them under **English name needed**, each with the suggestion ("Gemini found on Google" or "Groq found on the web", with source links) and **Use** or **Edit**. Use sets `name_en` and keeps the Arabic name as the Arabic name and as a spelling, so Arabic messages still match. The "+ New" form searches only for the name it opened with (once); a name typed later is searched with the **Search the web** button, never on a keystroke. The form stops checking for the answer once it arrives, after 3 minutes, or when no search model is set (it then says so). Setting a name another entity already has gives a clear 409 ("already exists as city #12: merge them in Places & names"). Creating or renaming an entity with Arabic letters in its English name is refused (the "+ New" form starts with the English box empty, or filled from the suggestion).

**Cost per message.** Each message costs 0, 1 or 2 model calls (keyword filter, classification, extraction). On the free tier cost is recorded as 0 (`LLM_FREE_TIER=true`); tokens and latency are always recorded. Daily cost and call counts: `select date(created_at), purpose, count(*), sum(input_tokens), sum(output_tokens), sum(cost_usd) from extraction_runs group by 1, 2 order by 1;`

**Price lists with headings (building, floor).** One post often lists many units under headings, for example "BUILDING V-02", then "First Floor", then lines like `175m - 7,901,250 (3-4Bed)`. Since prompt `extract-2026-11-23.1` the model returns one unit per priced line (even when several lines are the same unit type) and copies the heading above each line into that unit: the building label into `building` ("BUILDING V-02" → "V-02") and the floor heading into `floor`, as written ("First Floor", "5th & 6 & 7"). Code reads the floor (table above) and keeps the building trimmed, at most 40 characters. "One entry per unit type" still holds for ranges such as "3 bedroom apartments 150-180 m".

**Dedup algorithm** (`packages/dedup`). Two listings are the same unit when all of these hold:

1. same project (listings without a known project are never merged);
2. same developer, when both are known;
3. same unit type;
4. unit codes: a named unit only matches the same code, and never matches a unit-type offering;
5. same bedrooms, when both are known; same building when both name one, and floors that share at least one floor when both name them (a price list repeats the same size and price on several floors and buildings, and those are different units; building labels are compared ignoring case, spaces and dashes, so "V-02" = "v 02");
6. close areas: the gap between the two area ranges is at most 5% of the larger area (`DEDUP_AREA_TOLERANCE_PERCENT`), or 3 m² (`DEDUP_AREA_TOLERANCE_M2`), whichever is bigger. If neither states an area, prices must be within 10% (`DEDUP_PRICE_TOLERANCE_PERCENT`). If only one states an area: different.

Among several matches, the closest area wins. When unsure, the rules say "different": a missed duplicate shows twice and can be merged in review, but a wrong merge loses a real unit.

**Worked examples** (all in the tests):

| Existing unit                        | New post                                       | Result                         | Why                                         |
| ------------------------------------ | ---------------------------------------------- | ------------------------------ | ------------------------------------------- |
| Mivida, Apartment, 3BR, 150 m², 9.5M | Same, in another group                         | Merged: 2 sources, 1 price row | Identical                                   |
| Mivida, Apartment, 3BR, 150 m²       | Mivida, Apartment, bedrooms not stated, 152 m² | Merged                         | Gap 2 m² ≤ 7.6 m²; unknown bedrooms allowed |
| Mivida, Apartment, 3BR, 150 m²       | Mivida, Apartment, 3BR, 157 m²                 | Merged                         | Gap 7 ≤ 5% of 157 (7.85)                    |
| Mivida, Apartment, 3BR, 150 m²       | Mivida, Apartment, 3BR, 158 m²                 | New unit                       | Gap 8 > 7.9                                 |
| Mivida, Apartment, 3BR, 150 m²       | Mivida, Apartment, 3BR, 120-180 m²             | Merged                         | Ranges overlap                              |
| Mivida, Apartment, 3BR, 150 m²       | Mivida, Apartment, **2BR**, 150 m²             | New unit                       | Bedrooms differ                             |
| Mivida, Apartment, 3BR, 150 m²       | Mivida, **Duplex**, 150 m²                     | New unit                       | Type differs                                |
| Mivida, Apartment, 150 m²            | Mivida, Apartment, unit **B12-305**            | New unit                       | Named unit vs offering                      |
| Studio 40 m²                         | Studio 43 m² / 44 m²                           | Merged / new                   | 3 m² minimum applies                        |
| Mivida Apartment 3BR, no area, 9.5M  | Same, no area, 10M                             | Merged                         | No areas: prices within 10%                 |
| Mivida, Apartment, 3BR, 150 m², 9.5M | Same unit at **9.9M**                          | Merged, new price row          | Terms changed                               |
| Listing "2BR 120 m² + 3BR 150 m²"    | Reply "السعر بقى 8 مليون"                      | No change, both flagged        | Can't tell which unit                       |
| Listing "2BR 120 m² + 3BR 150 m²"    | Reply "الـ3 غرف بقت 8 مليون"                   | 3BR gets a price row           | The reply names the unit                    |
| Listing (one unit)                   | Reply "تم البيع"                               | Unit `sold`                    | Only one unit                               |

**Vision (Phase 3).** Images and scanned PDF pages are transcribed by `LLM_VISION_MODELS` (default `gemini:gemini-flash-latest,gemini:gemini-flash-lite-latest`; the two have separate free quotas) with the prompt in `packages/llm/prompts/transcribe.ts` (`transcribe-2026-10-26.1`): copy all text and tables exactly, one table row per line with `|` between cells, `[unreadable]` for illegible parts, `[no text]` for images without text. The transcription then goes through the same extraction, no-invention check and parsing as text. Images are sent as they are (approved by Hassan); photos larger than 2,000 px are scaled down. Text PDFs and Excel sheets need no model call. Details: `packages/media/README.md`.

## 7. Interfaces

**Admin console (Phase 5)** at `PUBLIC_URL` (http://localhost:4173 by default). The owner signs in with e-mail and password; there is no public sign-up.

**Look (redesign, 23 Nov 2026).** The console, sign-in pages and firm dashboard share one design system, "Bone, Graphite & Lime", chosen by Hassan (spec: `docs/superpowers/specs/2026-11-22-console-redesign-design.md`).

- Colours are Tailwind v4 `@theme` tokens in `apps/web/src/index.css`: `bone` #F4F5F0 page, `paper` #FFFFFF panels, `graphite` #23271F sidebar, top bar and search banner, `graphite-2` #353A2F active row, `ink` #1B1F15 text, `muted` #686E60, `line` #E1E4D8, `lime` #B8E04A for what needs action, plus `lime-soft`, `warn` and `danger` tints with their own text colours. Tailwind's default palette is switched off (`--color-*: initial`), so only these names exist.
- The 60-30-10 rule: about 60% bone, 30% graphite, 10% lime. Lime is a fill with dark text, or text on graphite, never text on a light background (it fails contrast).
- Fonts are self-hosted (no requests to Google): Manrope for English, Noto Kufi Arabic for Arabic (`@fontsource` packages). Prices and counts use weight 800 with tabular numbers.
- Radii 8 (inputs, buttons, tags), 12 (panels, cards), 20 (banner, big tiles); borders instead of shadows; no gradients, entrance animations, all-caps labels or middle-dot strings. Dark mode was dropped.
- Shared pieces live in `apps/web/src/ui.tsx` (Button, Badge, Note, Stat, Table, AuthLayout, ...). The owner console's sidebar is `apps/web/src/AdminShell.tsx` (it becomes a top bar with a menu under 768 px); the firm dashboard's top bar and search banner are in `apps/web/src/firm/`. Arabic pages mirror right to left using logical spacing (`ms-`, `pe-`, `start`, `end`), and the drawn dropdown arrow (`.select-chevron`) moves to the left in Arabic.

| Page              | What it does                                                                                                                                                                                                                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview          | Messages per day, how many were read successfully, model calls and cost, units waiting for review, units by status; and **"Is the bot learning?"**, a weekly table (below)                                                                                                                    |
| WhatsApp          | Connection state of each number; the pairing QR code (or pairing code) while waiting, refreshed every 3 seconds                                                                                                                                                                               |
| Groups            | Every group the scraper number is in: watch / stop watching, who posts there (developer or brokers), messages saved, last message                                                                                                                                                             |
| Review            | Flagged units one at a time: the original message, flyer or PDF and the text read from it on the left; every field of the unit on the right. Save, approve (saves too) or "Not a listing". Every change is kept as a correction                                                               | ; when a name was not recognised it offers to teach the bot, shows what a web search found (with its sources) and a payment plans table, and can give the same names to the other listings from the same message (below) |
| Places & names    | Projects, developers and areas with all their spellings: add or remove spellings, rename, add new ones (an English name is required), merge a duplicate into the right one. **English name needed** lists the ones without an English name, with the web search suggestion and Use / Edit     | ; spellings learned from Review show "from review of unit N" with a link, and every change reports how many waiting units were re-checked and cleared                                                                    |
| Failed jobs       | Pipeline steps that failed all automatic retries, with the error and a Retry button                                                                                                                                                                                                           |
| Settings & export | The USD→EGP rate; download the Primary Units Excel, CSV (units, payment plans) or JSON, English only                                                                                                                                                                                          |
| Test a message    | Paste a sample message (Arabic or English), optionally say a developer or broker posted it, and press **Read this message**: it goes through the normal pipeline; the status updates every 3 seconds, with links to the listings it made. The last 10 test messages, each with **Read again** |

**Teaching the bot from Review.** When a name in the unit was not recognised, Review shows, under that field, what the broker wrote and what it can do about it:

- **Remember '<written>' as a spelling of <name>** (shown, ticked by default, when you choose a project, developer or area whose known spellings don't include the name as written; untick it to fix only this unit): saves the spelling with source `review` and the unit's id.
- **Use <suggestion>**: one click puts the closest known name in the field (and remembers the spelling).
- **+ New project / developer / area named '<written>'**: creates it, with the written name as its first spelling.

**The web search's suggestion.** When a unit's project name was written but its developer or area is missing, Review shows under that field **"Gemini found on Google: <answer>"** or **"Groq found on the web: <answer>"**, followed by up to 3 small links to the pages the search used (named by their site, opening in a new tab). Old answers from Gemini's memory are not shown. If the answer is a known developer or area, a **Use** button puts it in the field. If it is not known yet, a **"+ New developer named '<answer>'"** (or area) button creates it. When the name the broker wrote and the search's answer are the same name (ignoring case and spacing), only one "+ New" button is shown. The **"+ New project"** form opens with the developer and area already chosen when the answers match known ones. Nothing is attached without a click. When a unit is saved, one audit row is written, once per save: `lookup.used` if the saved developer or area is the search's answer (by any known spelling), `lookup.ignored` if it is a different one, so the suggestions' accuracy can be measured later.

**Other listings from the same message.** A price list of 25 lines becomes 25 listings, usually all with the same unknown project. When the unit on screen has such "siblings" (other listings first posted in the same message, still waiting for review, with the same project name as written; a post that mixes two projects only groups the lines of each), two ticks appear above the action buttons:

- **Use this project, developer and area for the other N listings from this message** (ticked): on Approve, each sibling gets every name this unit has that it lacks or has differently (approving confirms them); on Save only, just the names you changed in that save are passed on, so a name the bot guessed is never stamped on the siblings as yours. Nothing else on the siblings changes (prices, areas, plans stay). Each changed name is kept as a correction on the sibling, so the automatic name re-check leaves it alone, and its review reasons about those names are removed; a sibling with no reason left stops waiting.
- **Approve them too** (unticked; only usable while the first is ticked, and only with Approve): approves the siblings as well.

A green note then says "Updated N other listings from this message". "Not a listing" never touches the siblings. Saving again changes nothing more.

**Payment plans in Review.** Under the unit's fields is a **Payment plans** table: one row per plan with its label, down payment (percent and amount), installment amount, how often, years, plan price, cash and notes. You can edit any cell, **+ Add plan**, **Remove** a row, or **Clear all plans** (the unit then has no plans, and a newer post can still bring plans back). Rows left empty are not saved. Saving plans also updates the unit's own down payment and installment columns from plan 1, so the Excel template stays in step. Each change is kept as a correction (`paymentPlans`, before and after), and the plans you left on a reviewed message become the expected plans of its accuracy test case.

**Is the bot learning? (Overview).** One row per week (Monday start, Cairo time), newest first, for the last 12 weeks:

| Column               | Meaning                                                                                                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New listings         | Listings the bot created that week                                                                                                                                                                              |
| Flagged on arrival % | Of those, the share the bot itself marked "check me" when it first saw them (`flagged_on_arrival`, never reset by a re-check)                                                                                   |
| Reviewed             | Listings whose first approval fell in that week                                                                                                                                                                 |
| Right first time %   | Of those, the share approved with no field edited up to the first approval **and** no spelling learned while reviewing it (choosing a project, developer or area during review means the bot had left it empty) |
| Fixes per listing    | Edits made to the reviewed listings, up to the first approval, divided by the listings reviewed                                                                                                                 |

If the bot is learning, flagged on arrival and fixes per listing go down over the weeks and right first time goes up. A fix made weeks later (say after a price change) does not count against it. The accuracy score from `pnpm eval` is not on this page (chapter 12).

**Re-check after a name change.** Any change to names (a review that remembers a spelling, adding or removing a spelling, creating, renaming or merging a project, developer or area) re-checks the waiting units straight away, in the same request. It matches their written names again and updates, in place: names, review reasons and confidence. It only looks at active or stale units that are waiting or were cleared automatically; it **never touches a unit that has a review decision** (Hassan's answer wins), **never merges** two units, and makes no model calls, so it takes well under a second. Running it twice changes nothing. The API answers these requests with `recheck: { checked, cleared }`, and Places & names shows the counts (for example "re-checked 12, cleared 5").

**API.** Every route, with parameters, is listed in [docs/generated/api.md](docs/generated/api.md) (generated from the route schemas). In short: `GET /health`; `/api/auth/*` (Better Auth: sign in, sign out, session); `/api/admin/*` (owner only: me, whatsapp, groups, review, units, media, entities, aliases, stats, jobs, test-messages, settings, export.xlsx, export.csv, export-plans.csv, export.json, english-names). The browser only talks to the web address; the web server passes `/api` on to the API (`API_URL`), so the login cookie belongs to one address and no cross-site requests are needed.

Rules every admin route follows: a signed-in **owner** session is required (401 otherwise, 403 for other roles); a change sent from a page that isn't `PUBLIC_URL` is refused (403); every change is written to `audit_log` with who, what and the IP address; input is checked against the same Zod schema as the pipeline, so a correction can't store an impossible value.

Capture, worker and chatbot each serve the same `GET /health` on `HEALTH_PORT` (8080 inside Docker; not published to the host). Capture's includes a `whatsapp` check, which fails once the connection has been down for more than 5 minutes (waiting for pairing counts as healthy).

**Groups command (Phase 1; the Groups page does the same)**

```sh
docker compose exec capture node apps/capture/src/cli.ts groups list
docker compose exec capture node apps/capture/src/cli.ts groups watch <id|jid> [...]
docker compose exec capture node apps/capture/src/cli.ts groups unwatch <id|jid> [...]
docker compose exec capture node apps/capture/src/cli.ts groups source <developer|broker|none> <id|jid> [...]
```

`list` shows id, name, watched, source type, membership, last message time and JID. Changes reach a running capture within 30 seconds.

**Worker command line (Phase 2)**

```sh
docker compose exec worker node apps/worker/src/cli.ts reprocess [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--group <id>] [--status skipped,failed] [--message <id,...>]
docker compose exec worker node apps/worker/src/cli.ts export --out /tmp/units.xlsx [--format xlsx|csv|plans-csv|json] [--usd-egp-rate 50] [--message <id,...>] [--all]
docker compose cp worker:/tmp/units.xlsx ./units.xlsx
```

`import` feeds sample messages through the pipeline without WhatsApp, for testing: a WhatsApp **Export chat** file (Android or iPhone, English or Arabic; unzip it, the attached files stay next to it) or a plain file with messages separated by `---` lines. Messages go into a watched group of that name, senders are stored only as a salted hash (needs `SENDER_HASH_SALT`), times move forward so the newest message is now (unless `--keep-dates`), and importing the same file twice adds nothing. Files in the repository's `samples/` folder are visible to the worker at `samples/…`:

```sh
docker compose exec worker node apps/worker/src/cli.ts import "samples/demo-export/WhatsApp Chat with Demo Brokers.txt" --group "Demo brokers" --type broker
```

`export` writes active units (all units with `--all`) in the Primary Units template layout. USD prices are converted with `--usd-egp-rate`, else the rate saved on the Settings page, else `USD_EGP_RATE`; without a rate, an export containing USD units stops with an error. Locally: `pnpm --filter @reb/worker pipeline export --out units.xlsx`.

`export` picks its format from the file name (`.xlsx`, `.csv`, `.json`) or `--format xlsx|csv|plans-csv|json`: `csv` is the Primary Units sheet, `plans-csv` the Payment plans sheet (CSV has no sheets, so there is one file each, not a zip).

**English-only exports.** The owner's customer app is English only, so no export cell may contain an Arabic character. Every string cell of the Excel, both CSVs and the JSON goes through one rule, `toEnglishCell` (`packages/schema/src/english.ts`), and all four are written from the same rows (`buildExportRows` in `packages/schema/src/export.ts`), so they always match. Entity names (area, developer, project) use `name_en` only when it has no Arabic letters; otherwise the cell is blank and the row's **Notes** cell says "English name missing for <field>" (Notes, not a new column, so the 26 template columns stay identical to the committed template). Arabic-Indic digits become 0-9. Building and unit code words go through a small fixed dictionary (building words become Building, tower becomes Tower, villa becomes Villa, floor becomes Floor, and so on); any Arabic left in a code is dropped and noted. In notes and plan labels, remaining Arabic words are dropped and the rest kept, and the Notes cell (or, for a plan, its Notes cell) says "Arabic words removed from ..." for the unit code, floor, building, notes and plan label. A blank English name counts as missing too. In the CSV files, text that a spreadsheet could run as a formula (starting with `=`, `+`, `@`, a tab, a return, or a minus that is not a number) gets a leading apostrophe. The tests build an export from Arabic-heavy data and check that no cell of any format has an Arabic character. The JSON file is `{ version, listings: [ ... ] }` with each listing's template fields and its payment plans; the exact keys are in `writePrimaryUnitsJson` (`packages/schema/src/export.ts`).

**JSON keys (for apps that read the file).** Top level: `version` (number, 1: goes up when a key is renamed or removed), `exportedAt` (text, ISO date and time), `usdToEgp` (number or null, the dollar rate used), `count` (number of listings), `listings` (list). Every value is English only and equals the matching Excel cell; a blank cell is `null`. Each listing:

| Key                                     | Type           | Meaning                                                                                                                                       |
| --------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `row`                                   | number         | The listing's row on the Excel first sheet (the first listing is 2); plans point to it in the CSV                                             |
| `category`                              | text or null   | Residential, Commercial, Administrative or Medical                                                                                            |
| `developer`, `project`, `city`          | text or null   | English names only; null when the entity has no English name yet (then `notes` says "English name missing for ...")                           |
| `unitType`                              | text or null   | One of the 11 unit types, e.g. Apartment, Villa                                                                                               |
| `unitCode`                              | text or null   | The unit's own code, when the message names one specific unit                                                                                 |
| `floor`                                 | text or null   | Ground, Roof, a number, or a range such as "1-5"                                                                                              |
| `finishingSpecs`                        | text or null   | Core & Shell, Semi-finished, Fully finished or Furnished                                                                                      |
| `minArea`, `maxArea`                    | number or null | Built-up area in m² (a single size fills both)                                                                                                |
| `landArea`, `gardenArea`, `outdoorArea` | number or null | Plot, garden and terrace or roof size in m²                                                                                                   |
| `minPrice`, `maxPrice`                  | number or null | Whole EGP (dollar prices converted at `usdToEgp`; "starting from" fills only `minPrice`)                                                      |
| `deliveryYear`                          | number or null | Year of delivery; null for ready-to-move units                                                                                                |
| `maintenance`                           | number or null | Maintenance as stated: a percent or an amount, see `maintenanceCurrency`                                                                      |
| `maintenanceCurrency`                   | text or null   | EGP, USD, or %                                                                                                                                |
| `cashDiscount`                          | number or null | Cash discount as stated, see `cashDiscountType` and `cashDiscountCurrency`                                                                    |
| `cashDiscountCurrency`                  | text or null   | EGP or USD (fixed amounts only)                                                                                                               |
| `cashDiscountType`                      | text or null   | Percentage or Fixed amount                                                                                                                    |
| `downPayment`                           | number or null | Down payment, a percent from 0 to 100                                                                                                         |
| `installmentsCount`                     | number or null | Number of installments (years times payments per year)                                                                                        |
| `bedrooms`, `bathrooms`                 | number or null | Counts                                                                                                                                        |
| `notes`                                 | text or null   | Short English note, "Ready to move", the dollar conversion, and any "English name missing for ..." or "Arabic words removed from ..." remarks |
| `building`                              | text or null   | Building label (e.g. "Tower 2"); not an Excel column of the first sheet                                                                       |
| `paymentPlans`                          | list           | The listing's current payment plans (empty list when none)                                                                                    |

Each item of `paymentPlans`: `plan` (text or null, the plan's label), `downPaymentPercent` (number or null), `downPaymentAmount` (number or null, whole pounds or dollars), `installment` (number or null, the amount of each installment, whole pounds or dollars), `installmentFrequency` (text or null, e.g. quarterly), `installmentYears` (number or null), `planPrice` (number or null), `cash` (true or false: a cash plan), `notes` (text or null) and `currency` (text or null, EGP or USD). The two CSV files hold the same values with the Excel headers; text cells that a spreadsheet could run as a formula (starting with `=`, `+`, `@` or a minus that is not a number) get a leading apostrophe in the CSV files.

Settings & export has four buttons: Excel (`/api/admin/export.xlsx`), CSV of units (`export.csv`), CSV of payment plans (`export-plans.csv`) and JSON (`export.json`), each with `?all=true` to include sold, stale and withdrawn units.

**Owner commands (Phase 5)**

```sh
docker compose exec -it api node apps/api/src/create-owner.ts --email you@example.com --name Hassan   # type the password twice
pnpm eval:from-review          # reviewed messages → eval/cases/review-message-<id>/ (on your machine)
```

Running `create-owner` again for the same e-mail resets the password. The password is typed at a hidden prompt (nothing is shown, not even `*`; Backspace works, Ctrl-C cancels), handled in `apps/api/src/hidden-input.ts` with Node's public terminal API only. Without a terminal (for example `exec -T`), set `OWNER_PASSWORD` instead.

**Firm dashboard (Phase 6)** at `PUBLIC_URL/app`, in Arabic (right to left) or English, chosen per user with the switch in the top bar.

| Page               | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Search             | Filters (area, developer, project, unit type, category, bedrooms, area, price in million EGP, delivered by, down payment, installment years, monthly payment, finishing, ready to move, price dropped, available / not reposted lately / sold) and free text matched against every spelling of projects, developers and areas. Sort by newest, price or price per m². Table or cards. Filters live in the address, so a search can be bookmarked or sent. Export the current search as Excel (Primary Units template) or CSV, up to 5,000 listings |
| Listing            | All fields, price per m², price history with drops marked, every post it came from (message text and flyer, marked developer or broker group, never the group's name or the sender; phone numbers and e-mails in the text are blanked), the unit's **payment plans** (each with down payment, installment, how often, years, plan price and "about X per month" worked out in code), the firm's private notes, share card                                                                                                                          |
| Share card         | A summary for a client, as text to paste in WhatsApp and as an image to download, with no source groups or dates                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Saved searches     | Name, filters as readable chips, alert channel (WhatsApp, Telegram or none; delivered from Phase 7), pause, open, delete. A firm admin sees the whole firm's                                                                                                                                                                                                                                                                                                                                                                                       |
| Team (firm admins) | The firm's people (invited, active, removed), add an agent (shows the invitation link to send), new link (invitation again or password reset), remove or restore, usage in the last 30 days                                                                                                                                                                                                                                                                                                                                                        |
| Set password       | Opened from an invitation or reset link; in the person's language                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

The owner sees the dashboard too (Listings in the console menu), without notes or saved searches. Firm users who open the console are sent to the dashboard.

**Payment plans for firms.** The listing page shows every current plan of the unit (plans cleared in Review are not shown). Search has three plan filters, matched against the unit's current plans: `downPaymentMax` (percent), `installmentYearsMin` and `monthlyInstallmentMax` (EGP per month; USD plans are converted at the owner's rate). When more than one is set they must all hold **in the same plan**: a unit offering "5% down over 3 years" and "30% down over 10 years" does not match "10% down, 8 years or longer". A unit with no plans (or cleared ones) is matched on its own down payment and installment years columns instead; the monthly filter has no such fallback, because the columns hold no monthly figure, and cash-only plans never match it. The Excel export keeps the 26-column Primary Units sheet exactly as it was and adds a second sheet **"Payment plans"** (only when some unit has plans): one row per plan with the unit's row number on the first sheet, unit code, project, unit type, plan label, down payment percent and amount, installment, how often, years, plan price, cash, notes and currency. CSV export is unchanged. The firm and owner exports both include it.

**Firms (admin console, Phase 6):** create a firm; set its plan label, user limit and contract dates; suspend or reactivate it (suspending signs its users out at once); add firm admins and agents and copy their invitation links; new links, remove and restore; searches, exports and listing views.

**API (Phase 6):** `/api/app/*` (any signed-in user; firm data limited to the caller's firm), `/api/admin/firms*` and `/api/admin/users/*` (owner), `/api/links/info` and `/api/links/redeem` (no session; the token is the proof). Every route is in [docs/generated/api.md](docs/generated/api.md).

_(Phase 7)_ Chat bot commands with sample Arabic and English queries.

## 8. Configuration

Every variable, with purpose, whether it is required, its default and an example: **[docs/generated/env.md](docs/generated/env.md)**. `.env.example` is generated from the same source.

How it works:

- Services read variables once at startup through `loadConfig()` (`packages/config`). A missing or invalid value stops the service with a message naming the variable.
- When running on your machine, `pnpm db:migrate`, `pnpm db:seed` and `pnpm dev:*` load the root `.env` automatically (Node's `--env-file-if-exists`).
- Inside Docker Compose, `DATABASE_URL` is built from `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB` with host `postgres`; the `DATABASE_URL` in `.env` is for running tools on your own machine (host `localhost`).
- `.env` is never committed (`.gitignore`). Secrets only live in environment variables.

## 9. Setting up from zero

Steps marked _(Phase N)_ are not possible yet.

**1. Prerequisites.** A Linux machine or Mac with:

- Docker Engine with the Compose plugin (`docker compose version` works)
- Git
- For development only: Node.js 24 (`nvm install 24`) and pnpm 12 (`npm install -g pnpm@12.15.0`)

**2. Two dedicated WhatsApp numbers** _(needed from Phase 1)_: one for the scraper, one for the query bot. Never Hassan's personal number.

**3. Clone**

```sh
git clone <repo-url> realestate-bot
cd realestate-bot
```

**4. Create `.env`**

```sh
cp .env.example .env
```

Edit `.env`:

- `POSTGRES_PASSWORD`: a long random value (`openssl rand -hex 24` makes one). Put the same password in `DATABASE_URL`. It is only applied the first time the database volume is created (see runbook "Database password rejected").
- `SENDER_HASH_SALT`: the output of `openssl rand -hex 32`. **Never change it later**: the same sender would get a different hash. Keep a copy with your other secrets.
- `AUTH_SECRET`: another `openssl rand -hex 32`. It signs login sessions; changing it signs everyone out.
- `PUBLIC_URL`: the address you open the admin console at. Leave `http://localhost:4173` on your own machine; on the server it becomes the `https://` address (Phase 8).
- `WA_PAIRING_PHONE` (optional): the scraper's own number, digits only (e.g. `201001234567`), if you prefer typing an 8-character code over scanning a QR code.

**5. Start everything**

```sh
docker compose up -d --build
```

This builds one image, starts Postgres, runs the `migrate` step (migrations, then seed), then starts capture, worker, api, chatbot and web. The first build takes a few minutes.

**6. Confirm it works**

```sh
docker compose ps
```

Expected: `postgres`, `capture`, `worker`, `api`, `chatbot`, `web` show `Up ... (healthy)` within about a minute; `migrate` shows `Exited (0)`.

```sh
docker compose logs migrate
# Migrations applied.
# Seed loaded: 17 cities, 20 developers, 57 projects, 360 new aliases.
curl http://localhost:3000/health
# {"status":"ok","service":"api","checks":{"database":"ok"}}
```

To look at the data:

```sh
docker compose exec postgres psql -U reb -d reb -c "select name_en, name_ar from cities"
```

**7. Development setup (optional)**

```sh
pnpm install
pnpm check        # lint, formatting, type check, tests, generated-docs check
```

To include the database integration tests, point them at the running Postgres (the user must be allowed to create databases; the Compose user is):

```sh
TEST_DATABASE_URL=postgres://reb:<password>@localhost:5432/reb pnpm test
```

**8. Create your admin login**

```sh
docker compose exec -it api node apps/api/src/create-owner.ts --email you@example.com --name Hassan
```

Type a password of at least 10 characters (twice; nothing shows while typing). Then open http://localhost:4173 and sign in. On a server, reach it through an SSH tunnel until Phase 8 adds HTTPS: `ssh -L 4173:localhost:4173 you@server`, then open http://localhost:4173 on your own computer.

**9. Pair the scraper number** (from the browser)

The server needs outbound access to `web.whatsapp.com` and `*.whatsapp.net` (normal on a VPS).

Open **WhatsApp** in the admin console. A QR code appears within a few seconds and refreshes by itself. On the scraper phone: WhatsApp → Settings → Linked devices → Link a device → scan. If `WA_PAIRING_PHONE` is set, an 8-character code is shown instead: Link a device → _Link with phone number instead_ → type the code. The badge turns **Connected**.

(Without the browser: `docker compose logs -f capture` prints the same QR code.) The login is saved in the database; restarts don't need pairing again.

**10. Choose groups** (from the browser)

Open **Groups**, tick the groups to watch and set who posts in each (developer or brokers). Within 30 seconds new messages from them are stored, and the message count goes up. (The command line still works: chapter 7.)

**11. Turn on extraction (Gemini, Groq, OpenRouter)**

1. Create API keys (all have free tiers): Gemini at aistudio.google.com → Get API key; Groq at console.groq.com → API Keys; OpenRouter at openrouter.ai → Keys. Gemini alone is enough to start; the other two are fallbacks.
2. Add them to `.env`: `GEMINI_API_KEY=...`, `GROQ_API_KEY=...`, `OPENROUTER_API_KEY=...` (never commit or paste them anywhere else).
3. Set the exchange rate for exports on the **Settings & export** page (or `USD_EGP_RATE=50` in `.env` as a fallback).
4. `docker compose up -d` (restarts the worker with the key). Expected log: `Pipeline ready`.
5. Messages stored earlier without a key are already waiting in the queue and are processed now.

**12. Confirm a message flows end to end**

Post a listing in a watched group (or wait for one). The **Overview** page counts it within a minute; flagged units appear under **Review**; **Settings & export** downloads the Excel. From the command line:

```sh
docker compose exec postgres psql -U reb -d reb -c "select id, status, error from messages order by id desc limit 5"
docker compose exec postgres psql -U reb -d reb -c "select unit_type, min_area, min_price/100 as min_price_egp, needs_review, review_reasons from units order by id desc limit 5"
docker compose exec worker node apps/worker/src/cli.ts export --out /tmp/units.xlsx && docker compose cp worker:/tmp/units.xlsx ./units.xlsx
```

**Flyers and PDFs:** post one in a watched group; after about 2 minutes (the caption window) its units appear. Check what was read: `docker compose exec postgres psql -U reb -d reb -c "select message_id, derived_method, left(derived_text, 200) from media_files order by id desc limit 5"`.

**13. Run the first eval** (chapter 12): `pnpm eval` on your machine with the key in `.env`, or `docker compose exec worker node eval/run.ts`.

**14. Create the first firm and invite its admin**

1. In the admin console open **Firms**, type the firm's name, **Create**.
2. Set its plan label, user limit and contract dates, **Save**.
3. Under People, enter the firm admin's name and e-mail, choose Firm admin and their language, **Add and get invitation link**.
4. Copy the link and send it to them (WhatsApp is fine). It works once, for 7 days.
5. They open it, choose a password, sign in, and land on the dashboard. They add their own agents from **Team** the same way.

**Later steps:** pair the query bot and create the Telegram bot _(Phase 7)_.

## 10. Daily operations

**Every morning (5 minutes):** open **Overview** (did messages come in? any failures?), then **Review** until it is empty. Check **Failed jobs** if the Overview shows failures.

**Reviewing a unit:** compare the message or flyer on the left with the fields on the right. Changed fields turn blue. Prices are in whole pounds (or dollars). _Approve_ when it is right (with or without changes), _Not a listing_ when it isn't a unit for sale (it is withdrawn from exports), _Skip_ to come back later. Every decision is kept and becomes an accuracy test case (`pnpm eval:from-review`, chapter 12). **Reviewing teaches the bot:** when a name was not recognised, tick "Remember..." (or press "Use <suggestion>") and the spelling is learned, the other waiting units that used it clear on their own, and the same spelling is understood in every future post. Approved units also teach it what a project's normal price per m² is (after 3 approvals of the same project and unit type), so odd prices are flagged against the project's own history. The more you review, the shorter the queue gets. **Search suggestions:** when a project's developer or area is missing, read "Gemini found on Google: ..." (or "Groq found on the web: ...") under the field, and open a source link if in doubt. It comes from a web search and can still be wrong, so check it. Press **Use** if it is right, or the "+ New developer / area" button if it is right but not yet in Places & names; leave it if it is wrong (the choice is recorded). **Payment plans:** look at the plans table next to the flyer; fix a wrong number, add a plan the bot missed, remove an invented one, or press **Clear all plans** if the post offered none. A unit that comes back with "Price changed; check the payment plans" had a price update that did not repeat the plans, so confirm they still apply. **Is the bot learning?** Glance at the weekly table on Overview now and then: flagged on arrival and fixes per listing should fall, and right first time should rise, as you review.

**Testing a message (Test a message page):** paste a WhatsApp message into the box, choose **Developer** or **Broker** if you know who posts it (or leave it on "Not set"), and press **Read this message**. It is saved like an imported message into a watched group called **Test messages** (one per poster type: "Test messages (developer)", "Test messages (broker)"), with no sender at all, and read by the same steps as a real one. The page shows "Waiting to be read", then "Read: N listings made" with a link to each listing in Review, "Skipped: no listing found" or "Failed: <reason>". Pasting the same text again reads the same message again instead of adding a copy; **Read again** in the list does the same for any of the last 10. The listings it makes are real (firms can find them, with the pasted text as their source), so press **Not a listing** in Review on any you don't want to keep.

**Adding or correcting names and spellings:** **Places & names**. Add a spelling when a project keeps coming in unrecognised (the review reason says "project name unclear"); merge when the same place exists twice. Bulk changes can still go in `packages/db/seed/*.ts` (`pnpm test`, then `docker compose up -d --build`); the seed only adds and updates, never deletes.

**Checking the system:** `docker compose ps` (all healthy?) and `docker compose logs -f --since 10m <service>`.

**Adding or removing groups to watch:** the **Groups** page. The scraper number must first be added to the group from a phone; the group then appears on the page, unwatched.

**Checking what was extracted from the command line**

```sh
# messages by status today
docker compose exec postgres psql -U reb -d reb -c "select status, count(*) from messages where created_at > current_date group by 1"
# units waiting for review, with reasons
docker compose exec postgres psql -U reb -d reb -c "select id, unit_type, min_price/100 as price, review_reasons from units where needs_review order by id desc limit 20"
```

**Exporting:** **Settings & export** → Download, or the worker command line in chapter 7.

**Who did what:** `docker compose exec postgres psql -U reb -d reb -c "select created_at, action, target, details, ip_address from audit_log order by id desc limit 30"` (sign-ins, failed sign-ins, every admin change).

**After changing a prompt or the models:** run `pnpm eval` first; if accepted, `reprocess` the messages you want redone.

**Price history of a unit:**

```sh
docker compose exec postgres psql -U reb -d reb -c "select observed_at, min_price/100 as min_egp, max_price/100 as max_egp, down_payment, installments_count from unit_prices where unit_id = 42 order by observed_at"
docker compose exec postgres psql -U reb -d reb -c "select s.role, m.sent_at, g.name from unit_sources s join messages m on m.id = s.message_id join wa_groups g on g.id = m.group_id where s.unit_id = 42 order by m.sent_at"
```

**Most reposted units and recent price drops:**

```sh
docker compose exec postgres psql -U reb -d reb -c "select unit_id, count(*) as sources from unit_sources group by 1 order by 2 desc limit 10"
```

**Is capture receiving messages?**

```sh
docker compose exec postgres psql -U reb -d reb -c "select state, last_message_at, last_disconnect_reason from wa_connections"
docker compose exec postgres psql -U reb -d reb -c "select name, last_message_at from wa_groups where watched order by last_message_at desc nulls last"
```

**Onboarding a firm:** setup step 14. Agree the user limit first; the firm admin can add agents up to it.

**Offboarding a firm:** **Firms** → the firm → **Suspend**. Its users are signed out at once and can't sign in; their notes and saved searches are kept in case they come back (**Reactivate**). A contract end date does the same automatically the day after it.

**Someone forgot their password:** their firm admin (or you, from **Firms**) presses **New link** and sends it; it works once, for a day.

**Someone left a firm:** the firm admin presses **Remove**. They are signed out at once; their saved searches stay with the firm. Removing frees a place under the user limit.

**Billing and usage:** **Firms** shows searches and exports per firm over 30 days; `usage_events` has every search, export and listing view with the person and the filters.

## 11. Runbooks

**A service shows `unhealthy` or keeps restarting**

- Check: `docker compose logs --tail 50 <service>`.
- `ConfigError: Invalid environment configuration` followed by a variable name means a missing or invalid variable. Fix `.env`, then run `docker compose up -d`.
- `database: ...` in the health output means Postgres is unreachable. See the next runbook.

**Postgres is down or restarting**

- Services keep running and report `503` on `/health` while it is down (they log `Idle database connection lost; will reconnect`). They recover by themselves when it is back; nothing needs restarting.
- Check: `docker compose ps postgres` and `docker compose logs postgres`.

**`migrate` exited with an error, so the apps never started**

- Check: `docker compose logs migrate`.
- `Seed data has N problem(s)` followed by a list: fix the listed entries in `packages/db/seed/`, run `pnpm test`, then `docker compose up -d --build`.
- An SQL error from a migration: do not edit the database by hand. Fix the migration in a new commit (or restore from backup in production) and rerun.

**Database password rejected (`password authentication failed for user "reb"`)**

- Cause: `POSTGRES_PASSWORD` was changed after the database volume was first created. Postgres only reads it the first time.
- Fix on a dev machine with no data worth keeping: `docker compose down -v` (deletes the database) and `docker compose up -d`. In production, change the password inside Postgres (`ALTER USER reb PASSWORD '...'`) instead.

**Port already in use (`Bind for 127.0.0.1:5432 failed: port is already allocated`)**

- Another Postgres (or app) is using the port. Stop it, or change the left-hand port in `docker-compose.yml` (for example `127.0.0.1:5433:5432`) and the port in `.env`'s `DATABASE_URL`.

**Upgrading the app and running migrations**

```sh
git pull
docker compose up -d --build   # the migrate step applies new migrations before apps restart
```

**WhatsApp disconnected (`state = reconnecting`, capture unhealthy after 5 min)**

- Check: `docker compose logs --tail 30 capture`. The `error` field says why.
- `getaddrinfo ENOTFOUND web.whatsapp.com` or connection timeouts: the server has no internet or DNS, or a firewall blocks WhatsApp. Fix the network; capture reconnects by itself (backoff up to 60 s).
- Repeated `connectionReplaced (440)` with "Is a second capture running?": two capture containers are using the same login. Stop one (`docker ps`). Never run capture on two machines with the same database.
- Anything else: capture retries forever with backoff. Restarting it (`docker compose restart capture`) is safe and loses nothing that WhatsApp still holds.

**Number logged out or banned (`state = logged_out`, log: "WhatsApp logged this number out")**

- Cause: the device was unlinked from the phone, or WhatsApp banned the number.
- Capture has already cleared the old keys and shows a new QR code on the **WhatsApp** page. If the phone still works, pair again (setup step 9).
- If the number is banned: get a new dedicated number, pair it, and add it to the same groups. Group ids stay the same as long as the groups do; re-check `groups list` and re-watch any new group rows.

**Media files stuck in `pending` or many `failed`**

- `select status, count(*), max(error) from media_files group by 1;`
- Pending files are retried every 5 minutes (5 attempts). `failed` usually means the file expired on WhatsApp's servers; the message was still queued with its caption.
- `skipped` files were over `MEDIA_MAX_BYTES`; raise it in `.env` if needed (affects new messages only).

**Disk filling with media**

- `docker system df -v | grep media`, or `du -sh` inside the capture container: `docker compose exec capture du -sh /app/data/media`.
- Identical files are already stored once. Lower `MEDIA_MAX_BYTES` to stop large videos. A retention policy (deleting old media) arrives in Phase 8.

**A watched group stopped showing new messages**

- `groups list`: is it still `watched`, and is `member` still `yes`? If the number was removed from the group, `member` shows `left`; add it back from a phone.

**Model errors or rate limits (messages stuck in `failed` or `processing`)**

- `select status, error, count(*) from messages group by 1, 2 order by 3 desc;` and `select model, status, count(*), max(error) from extraction_runs where created_at > now() - interval '1 hour' group by 1, 2;`
- `rate_limited`: the free tier's per-minute limit. The worker already waits and retries; lower `LLM_REQUESTS_PER_MINUTE` if it happens often, or add a second model to the lists.
- `error` with `HTTP 401` or `403`: that provider's API key is wrong or expired (see the `provider` column). Fix `GEMINI_API_KEY`, `GROQ_API_KEY` or `OPENROUTER_API_KEY`, then `docker compose up -d`.
- `rate_limited` on Gemini every day around the same time: its free daily quota is used up; Groq and OpenRouter take over until it resets.
- `error` with `HTTP 404` or `model_not_found`: the model was retired. Change `LLM_*_MODELS` to a current model.
- `invalid` repeatedly: the model ignores the schema; check the `raw_output`, consider another model.
- Failed messages are retried automatically 6 times. Afterwards: **Failed jobs** → Retry, or `reprocess --status failed`.

**Job backlog (messages pile up in `processing`)**

- `select name, state, count(*) from pgboss.job group by 1, 2;`
- Many `classify`/`extract` jobs in `created`: the worker is slower than the incoming messages (free-tier rate limit) or has no API key (log: `No model API key set`). Add a key, raise the limit on a paid plan, or add models.

**Export fails with "A unit is priced in USD but no USD→EGP rate was given"**

- Set the rate on **Settings & export** (or `USD_EGP_RATE` in `.env`, or `--usd-egp-rate`).

**Flyers or PDFs not producing units**

- `select derived_method, derived_error, count(*) from media_files group by 1, 2;`
- `failed` with "Vision failed": the vision models are rate-limited or down; jobs retry 4 times, then the caption alone is used. `reprocess --message <id>` once the quota resets.
- `skipped` "Document type not supported": Word files and similar are not read yet.
- Long brochures: only the first `PDF_MAX_PAGES` pages are read; the text ends with "[N more page(s) not read]".
- A caption processed separately from its flyer: the sender posted it more than `CAPTION_WINDOW_SECONDS` apart; raise it if that is common.

**The same unit shows up twice (missed duplicate)**

- Usually one post lacked the project, the area or the unit type, or the areas differ by more than the tolerance. Check both rows: `select id, project_id, unit_type, bedrooms, min_area, max_area, unit_code from units where id in (..)`.
- If many duplicates differ only slightly in area, raise `DEDUP_AREA_TOLERANCE_PERCENT` (then `docker compose up -d`) and `reprocess` the affected messages. Merging two units by hand is not in the console yet.

**Two different units were merged (wrong merge)**

- Lower `DEDUP_AREA_TOLERANCE_PERCENT`, then `reprocess --message <ids of the unit's sources>` (`select message_id from unit_sources where unit_id = ..`). Reprocessing undoes and redoes those messages with the new tolerance.

**A price update or sold notice did nothing**

- `select id, error from messages where error like 'price_update%' or error like 'sold%'`. "no matching unit found": the original listing wasn't captured or didn't match. "does not say which": the reply was ambiguous and the units are flagged for review.

**Can't sign in to the admin console**

- "Wrong e-mail or password": reset it with `create-owner` (chapter 7); the same e-mail keeps its account.
- "Too many attempts": 5 tries per minute per address; wait a minute.
- Signed in, but sent straight back to the login page: the page address doesn't match `PUBLIC_URL` (for example 127.0.0.1 vs localhost). Open exactly the `PUBLIC_URL` address, or change it in `.env` and `docker compose up -d`.
- Every page says `Sign in first` after a restart: `AUTH_SECRET` changed, which signs everyone out. Sign in again.

**The WhatsApp page shows no QR code**

- State **Reconnecting** with a timeout or `ENOTFOUND` reason: the server can't reach WhatsApp (see "WhatsApp disconnected").
- No card at all: capture isn't running (`docker compose ps capture`).

**A flyer doesn't show on the Review page ("File not available")**

- The download failed or the file expired on WhatsApp (`media_files.status`). The text read from it, if any, is still shown.

**A firm user can't sign in**

- "Your access is paused": they were removed, their firm is suspended, or the firm's contract end date has passed (**Firms** shows which). Restore, reactivate or extend the contract.
- "Wrong e-mail or password" and they never set one: their invitation wasn't used. Send a **New link**.
- "This link has expired or was already used": links work once (invitations 7 days, resets 1 day). Send a new one.

**"This firm already has its N users"** when adding someone: raise the user limit on **Firms**, or remove someone first.

**An export stops at 5,000 listings:** narrow the filters. The limit keeps one export from slowing the server.

**Dollar listings missing from price searches:** they need the dollar rate (Settings & export) to have an EGP price. Without a rate they still appear when no price filter is set.

_(Later phases)_ cost spike, restoring a backup, rotating secrets.

## 12. Evaluation

The eval set is the accuracy gate: prompts and models change only when the numbers say so.

**Cases from reviews (Phase 5).** Every message whose units you corrected, approved or rejected on the Review page can become a case: `pnpm eval:from-review` writes `eval/cases/review-message-<id>/` (the message with contact details removed, the reply it answered, the flyer or PDF, and `expected.json` with the units as you left them). Existing folders are kept unless `--force`. Read each new case once before committing: a unit merged from several messages may carry details that a different message added.

**A case** is a folder in `eval/cases/<id>/`:

- `message.txt`: the message exactly as posted (contact details are scrubbed automatically when it runs; remove names you don't want in the repository).
- `quoted.txt` (optional): the message it replies to.
- `expected.json`: the correct answer, in export form:

```json
{
  "source": "real",
  "kind": "text",
  "sentAt": "2026-10-26T09:00:00Z",
  "intent": "listing",
  "units": [
    {
      "project": "Mivida",
      "developer": "Emaar Misr",
      "city": "New Cairo",
      "unitType": "Apartment",
      "minArea": 150,
      "maxArea": 150,
      "minPrice": 9500000,
      "maxPrice": null,
      "priceCurrency": "EGP",
      "deliveryYear": 2028,
      "downPayment": 10,
      "installmentsCount": 32,
      "bedrooms": 3,
      "paymentPlans": [
        {
          "downPaymentPercent": 10,
          "installmentAmount": null,
          "installmentFrequency": "quarterly",
          "installmentYears": 8
        }
      ]
    }
  ]
}
```

Prices are whole currency units (9500000 = 9.5 million), names are the English canonical names. Fields left out count as "expected empty", except `readyToMove` (assumed `false`) and `priceCurrency` (assumed `EGP`). `source` is `real` (from a group), `review` (from a review-queue correction, Phase 5) or `example` (hand-written, never counted).

`paymentPlans` lists the unit's plans in the order the message wrote them (amounts in whole currency units; `installmentFrequency` is `monthly`, `quarterly`, `semi-annual` or `annual`); left out means "no plans". A review case takes its plans only from what that message said (or the plans you typed while reviewing the unit), never from a later repost.

**Media cases** (Phase 3): put one file next to `message.txt`, named `image.jpg` / `image.png` / `image.webp` / `document.pdf` / `document.xlsx`; `message.txt` then holds the caption (it may be empty) and `"kind"` is `image`, `pdf` or `spreadsheet`. The runner reads the file exactly as the pipeline does (vision, PDF text layer, Excel cells) and records vision answers under `transcriptions` for `--replay`. The report splits accuracy by kind.

**Adding cases:** paste messages into new folders; a first `expected.json` can be produced by running the pipeline and checking every field by hand. Aim for variety (chapter 9 of the plan): single and multi-unit listings, price updates (with `quoted.txt`), sold notices, chatter, USD prices, "starting from", payment plans, Franco-Arabic. From Phase 5, review corrections become cases automatically.

**Running it:**

```sh
pnpm eval                 # live: calls the configured models (needs GEMINI_API_KEY or another key)
pnpm eval --record        # live, and saves every model answer to eval/recordings/
pnpm eval --replay        # uses saved answers: free, offline, repeatable
pnpm eval --case <id>     # one case
```

**The report** (printed, and saved to `eval/reports/<time>.md`) shows, for real cases: intent accuracy, unit-count accuracy, model calls, cost and average latency per message, and per-field accuracy with the change since the last live run (`eval/reports/latest.json`). Key fields are in bold. Every wrong field is listed (`case: field: expected X, got Y`). **Payment plans** get their own table: plans are paired by position (first with first) and their down payment percent, installment amount, frequency and years are compared, plus how many units had the right number of plans. The plans table is reported only: it is not part of the 2-point rule below until there are at least 20 real reviewed cases with plans. A review case where the plans were cleared counts as "no plans". Example cases appear in a separate table that never counts. Once image and PDF cases exist (Phase 3), the report also splits by kind.

**Approval rule.** Any prompt or model change must be run against the eval set, and the report attached to the checkpoint summary. A drop of more than 2 points on a key field (price, area, city, project, developer, unit type) is marked "⚠ needs approval" and needs Hassan's approval. With fewer than 50 real cases one mistake moves a field by more than 2 points, so until the set reaches 50, **any new mistake on a key field** needs approval.

**Current state:** no real cases yet. The five `example-*` cases (four text, one two-page PDF; `example-05-payment-plans` is a five-plan price list with a made-up project name) (hand-written messages and hand-written model answers, marked `"handwritten": true`) only prove the runner works; they found and fixed one real bug ("320 m" read as 320 million).

## 13. Testing

```sh
pnpm test                                     # all unit tests (Vitest)
pnpm vitest run packages/normalize            # one package
pnpm vitest --watch                           # re-run on save
TEST_DATABASE_URL=postgres://reb:<pw>@localhost:5432/reb pnpm test   # plus database integration tests
```

| Suite                                                       | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                         | Needs                                                                                           |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `packages/config/test`                                      | defaults, coercion, readable errors                                                                                                                                                                                                                                                                                                                                                                                                            | nothing                                                                                         |
| `packages/normalize/test`                                   | every normalization rule, Arabic and mixed-script                                                                                                                                                                                                                                                                                                                                                                                              | nothing                                                                                         |
| `packages/db/test/seed-data.test.ts`                        | seed data has no duplicates, bad references or ambiguous aliases                                                                                                                                                                                                                                                                                                                                                                               | nothing                                                                                         |
| `packages/db/test/client.test.ts`                           | a lost connection does not crash the process                                                                                                                                                                                                                                                                                                                                                                                                   | nothing                                                                                         |
| `packages/db/test/migrate-seed.integration.test.ts`         | migrations on a clean database, rerun is a no-op, seed twice adds nothing, alias lookup, trigram lookup, constraints                                                                                                                                                                                                                                                                                                                           | `TEST_DATABASE_URL`. Creates and drops a throwaway `reb_test_*` database. Skipped when not set. |
| `packages/db/test/lookup-method.integration.test.ts`        | migration 0014 marks older lookup answers as from memory; only known method and provider values allowed                                                                                                                                                                                                                                                                                                                                        | `TEST_DATABASE_URL`. Creates and drops a throwaway `reb_test_*` database. Skipped when not set. |
| `packages/runtime/test`                                     | health server 200/503/404, log redaction                                                                                                                                                                                                                                                                                                                                                                                                       | nothing                                                                                         |
| `apps/api/test`                                             | `/health` 200 and 503 (database mocked)                                                                                                                                                                                                                                                                                                                                                                                                        | nothing                                                                                         |
| `packages/auth/test`                                        | owner created with a hashed password, sign-in sets an http-only cookie, wrong password 401, no public sign-up, password reset keeps one account                                                                                                                                                                                                                                                                                                |
| `packages/admin/test`                                       | review queue never includes sender details; a correction updates the unit, records each changed field and fixes the price row; reject withdraws; impossible values refused; **review corrections become eval cases**; aliases, rename, merge moves units/projects/spellings; settings; stats; QR code as SVG                                                                                                                                   |
| `apps/api/test/admin.integration.test.ts`                   | real sign-in through the API; every admin route refuses without a session and for non-owners; sign-ins and failed sign-ins audited; **password guessing limited, also with a forged X-Forwarded-For**; changes from another site refused; **choose groups**; **review a flagged unit with its flyer**; media never served outside the media folder; names; USD rate and Excel download; a real failed pg-boss job listed and retried; sign-out |
| `packages/search/test`                                      | filter parsing (unknown filters, withdrawn listings and bad values refused); every filter on real data; ranges overlap; USD converted at the rate, and left out of price filters without one; price drops; every sort; paging; **the listing page never shows the sender, the group name, or phone numbers and e-mails in the text**; files served only for visible listings                                                                   |
| `packages/firms/test`                                       | only the owner manages firms; invitation and reset links work once, expire, and only their hash is stored; firm admins add agents to their own firm only, within the user limit; removed people, suspended firms and ended contracts can't sign in; **a firm user can never read another firm's notes, saved searches or users**; usage recorded per firm                                                                                      |
| `apps/api/test/firms.integration.test.ts`                   | the whole flow through HTTP: firms and invitations created through the API, links opened and passwords set; search and exports logged per firm; **tenancy through every firm route** (notes, saved searches, team, links, removal, usage); removing someone or suspending a firm ends their session at once                                                                                                                                    |
| `apps/web/test`                                             | money and room-count wording in English and Arabic, right-to-left, translated values                                                                                                                                                                                                                                                                                                                                                           |
| `packages/config/test` (Phase 1 part)                       | per-service required variables (`SENDER_HASH_SALT` for capture), salt length, pairing phone format                                                                                                                                                                                                                                                                                                                                             | nothing                                                                                         |
| `packages/whatsapp/test/parse.test.ts`                      | text, replies, forwarding, images, PDFs with captions, voice notes, disappearing/view-once, edits, deletions, everything ignored, LID-preferred sender hashing                                                                                                                                                                                                                                                                                 | nothing                                                                                         |
| `packages/whatsapp/test/connection.integration.test.ts`     | QR and pairing-code flow, open/close states, backoff timings, restart-required, logged-out key wipe, connection replaced, in-order delivery, retry during DB outage, health check; auth store round trip with binary keys                                                                                                                                                                                                                      | `TEST_DATABASE_URL`; a fake WhatsApp socket                                                     |
| `packages/ingest/test/ingestor.integration.test.ts`         | store + queue once, duplicates after restart, unwatched groups, replies/edits/deletions, media hashed and stored once, download retries and give-up, size limit (announced and actual), crash mid-download recovery, stragglers, and a raw-message-to-database run proving no phone number or name is stored                                                                                                                                   | `TEST_DATABASE_URL`; fake downloads                                                             |
| `packages/schema/test`                                      | the 26 template headers in order, export rows, USD conversion and missing-rate error, ready-to-move, strict JSON schema at every level                                                                                                                                                                                                                                                                                                         | nothing (template-file comparison skipped until the file is committed)                          |
| `packages/normalize/test/numbers.test.ts`, `fields.test.ts` | every number, range, currency, delivery, installment, floor and room rule in chapter 6                                                                                                                                                                                                                                                                                                                                                         | nothing                                                                                         |
| `packages/normalize/test/unit.test.ts`                      | raw → unit, no-invention drops, evidence check, bare prices, USD, down-payment amount → percent, ready to move, unknown and fuzzy names, conflicts, category inference, price per m²                                                                                                                                                                                                                                                           | nothing                                                                                         |
| `packages/llm/test`                                         | phone/e-mail/mention scrubbing, model lists, rate limiter, strict request shape, fallback on 429/timeout, retry with validation error, refusing personal data, web-search lookups (Gemini Google Search, Groq browser search, no answer without a search, sources capped at 3, JSON in code fences)                                                                                                                                            | a fake HTTP layer                                                                               |
| `packages/pipeline/test`                                    | preprocess skips, keyword filter, classification, multi-unit extraction to rows, Excel export headers and values, **no phone number in any stored model request**, idempotent re-extraction, reply context, entity matching (exact/contained/fuzzy)                                                                                                                                                                                            | `TEST_DATABASE_URL`; a fake model                                                               |
| `eval/test`                                                 | eval scoring: tolerance, unit pairing, missing units, totals                                                                                                                                                                                                                                                                                                                                                                                   | nothing                                                                                         |
| `packages/dedup/test`                                       | every matching rule and tolerance edge (5% gap, 3 m² floor, price fallback, codes, bedrooms, building, floor), closest-match choice, reply targeting, price-change detection                                                                                                                                                                                                                                                                   | nothing                                                                                         |
| `packages/media/test`                                       | PDF text layer vs vision per page, page limit, failed pages, Excel to text, image resizing, transcription request (image sent, image data kept out of the log, `[no text]`), vision fallback, skipped types                                                                                                                                                                                                                                    | nothing (a real PDF fixture; fake vision API)                                                   |
| `packages/pipeline/test/media.integration.test.ts`          | **a price-sheet image with many units gives one row per unit type**; caption linking and the delayed classification; **cost and latency of media calls recorded**; PDF without model calls; Excel; vision retry then caption on the last attempt; file never downloaded; empty image; video caption; replies under a flyer                                                                                                                     | `TEST_DATABASE_URL`; files on disk; fake models                                                 |
| `packages/pipeline/test/dedup.integration.test.ts`          | **same unit in three groups → one unit, three sources**; **reply with a new price → price row, not a new unit**; units kept apart; repost at a new price; late older message; sold reply and reprocessing it; ambiguous reply flagged; reprocessing never duplicates and retracting the last source removes the unit; no project → no merge; stale job and revival                                                                             | `TEST_DATABASE_URL`                                                                             |

No test calls WhatsApp, Telegram or a paid API. WhatsApp is replaced by a fake socket (connection tests) and hand-built raw messages (parser tests). The model API is replaced by a fake HTTP layer returning fixed answers (client and pipeline tests), and `pnpm eval --replay` replays saved answers.

**Recording model fixtures:** with a model API key set, `pnpm eval --record` calls the models for every case and saves their answers in `eval/recordings/<case>.json`; commit them, and `pnpm eval --replay` (and CI, if added) reproduces that run for free.

CI (`.github/workflows/ci.yml`) runs lint, format check, type check, all tests against a real Postgres service, the generated-docs check and the web build on every push and pull request.

## 14. Deployment _(Phase 8)_

VPS setup, domain and Caddy (HTTPS), daily off-server backups with a tested restore, monitoring and owner alerts. Until then, `docker compose up -d --build` on any Docker host runs the system; ports are bound to `127.0.0.1` only, so nothing is exposed to the internet.

## 15. Security and privacy

**Now:**

- Secrets only in `.env` / environment variables; `.env` is git-ignored. Generated docs mark secret variables.
- Postgres, API and web ports bind to `127.0.0.1` only.
- Containers run as the unprivileged `node` user.
- The logger redacts `phone`, `phoneNumber`, `senderName`, `senderPhone`, `pushName`, `participant`, `password`, `token` and `authorization` fields at the top level and one level deep.

**Phase 1:**

- Sender identity is stored only as `sender_hash` (HMAC-SHA256 with `SENDER_HASH_SALT`). Display names (`pushName`) and phone numbers are never stored; a test feeds a real-shaped message through the capture path and checks that no number, LID or name appears in any row.
- Only watched groups are stored; private chats are never stored.
- Media paths are content hashes; `media_ref` holds only download information.
- `wa_auth` holds the WhatsApp login keys: protect database backups accordingly.
- The scraper never sends messages, and does not mark itself online.

**Phase 2:**

- Before any text is sent to a model, phone numbers (any Egyptian format, Arabic or Western digits), e-mail addresses and WhatsApp @mentions are replaced with `[phone]`, `[email]`, `[mention]`. The client then refuses to send any request that still contains one. A test checks every stored request in `extraction_runs`.
- Sender names, sender hashes and group details are never part of a model request.
- Personal names typed inside a post (signatures) are not detected and may be sent.
- `extraction_runs.request` stores what was sent (already scrubbed), never the API key.

**Phase 5:**

- Owner login by e-mail and password (Better Auth). Passwords are hashed (scrypt); public sign-up is off; the owner is created from the server's command line only.
- Session in an http-only, SameSite=Lax cookie (Secure when `PUBLIC_URL` is https), 7 days, signed with `AUTH_SECRET`.
- 5 sign-in attempts per minute per IP address. The IP is the one our own web server adds, so a forged `X-Forwarded-For` doesn't help.
- Admin changes are accepted only from pages served at `PUBLIC_URL` (Origin check, on top of the SameSite cookie).
- `audit_log` records sign-ins, failed sign-ins (with the e-mail typed, never the password) and every admin change.
- The review page never shows who posted a message. Media files are served only by id, only from `MEDIA_DIR`, with `nosniff` and a restrictive content security policy; the API mounts the media volume read-only.
- Until Phase 8 adds HTTPS, the console is reachable only from the server itself (ports bound to 127.0.0.1); use an SSH tunnel.

**Phase 6:**

- Firm isolation is enforced in one place, `@reb/firms`: every function takes the signed-in person and filters by their firm. Another firm's notes, saved searches or people answer "not found", the same as something that doesn't exist, so nothing leaks. Tests cross firm lines through every firm route.
- Firms never see who posted a listing, which group it came from (only "developer group" or "broker group"), or phone numbers and e-mails in message text (blanked). Flyer images are shown as posted and may include a broker's number.
- Only the owner creates firms and firm admins; a firm admin adds agents only to their own firm, within its user limit. There is no public sign-up.
- Invitations and resets are one-time links with a 256-bit random token; only its SHA-256 is stored, and the token travels after `#` so it never reaches server logs. Using a link signs the person out everywhere else.
- Removing a person or suspending a firm deletes their sessions and is re-checked on every request; a contract end date blocks sign-in the day after.
- Every search, export and listing view is logged per firm (`usage_events`); exports and team changes also go to `audit_log`. **Law 151 of 2020:** sender names and phone numbers are personal data; Hassan should get legal advice before charging firms (open decision).

## 16. Troubleshooting FAQ

**`error while interpolating services.api.environment.DATABASE_URL: required variable POSTGRES_PASSWORD is missing a value: Set POSTGRES_PASSWORD in .env`**
There is no `.env`, or it has no `POSTGRES_PASSWORD`. Run `cp .env.example .env` and set it.

**`Invalid environment configuration: ✖ Invalid input: expected string, received undefined → at DATABASE_URL`**
The service can't see `DATABASE_URL`. `pnpm db:migrate`, `pnpm db:seed` and `pnpm dev:*` read the `.env` in the repository root automatically, so check it exists and has `DATABASE_URL`. Other commands (such as `pnpm test`) don't read `.env`.

**`pnpm docs` prints `error: the following required arguments were not provided: <PACKAGE>`**
`pnpm docs` is a built-in pnpm command (it opens a package's homepage). Use `pnpm run docs`.

**`TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts"`**
Your Node is older than 22.18 and can't run TypeScript directly. Install Node 24 (`nvm install 24`). `pnpm install` also refuses to run on an old Node (`engine-strict`).

**`ERR_PNPM_IGNORED_BUILDS` during `pnpm install`**
A new dependency needs an install script. If you trust it, add it under `allowBuilds` in `pnpm-workspace.yaml`.

**`required variable SENDER_HASH_SALT is missing a value: Set SENDER_HASH_SALT in .env (openssl rand -hex 32)`**
Add `SENDER_HASH_SALT=` with the output of `openssl rand -hex 32` to `.env`.

**`✖ SENDER_HASH_SALT is required for capture`** (running capture outside Docker)
Same fix: set it in the root `.env`.

**Capture logs `⚠️ DANGER: DISABLING ALL SYNC BY shouldSyncHistoryMsg ...`**
Should not happen: the initial history sync must stay on (decision log). If you changed `connection.ts`, restore it.

**`WebSocket Error (getaddrinfo ENOTFOUND web.whatsapp.com)`**
No DNS/internet route to WhatsApp from the server. See runbook "WhatsApp disconnected".

**Worker logs `No model API key set (GEMINI_API_KEY, GROQ_API_KEY or OPENROUTER_API_KEY): messages are queued but not extracted`**
Add at least `GEMINI_API_KEY` to `.env` and run `docker compose up -d`. Queued messages are then processed.

**`Refusing to send personal data to a model; scrub the text first`**
A code path built a prompt without `scrubPersonalData()`. It's a bug: find the caller in the stack trace.

**`Bad model "...": use provider:model with provider one of gemini, groq, openrouter, cerebras`**
A model list in `.env` is malformed. Example: `LLM_EXTRACT_MODELS=gemini:gemini-flash-latest,groq:openai/gpt-oss-120b,openrouter:openrouter/free`.

**`toomanyrequests` / `429 Too Many Requests` while pulling images**
Docker Hub's anonymous pull limit. Run `docker login`, or wait and retry.

## 17. Decision log

| Date       | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Reason                                                                                                                                                                                                                              | Alternatives considered                                                           |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 2026-10-25 | TypeScript **6.0.3**, not 7.0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | typescript-eslint 8.72 supports TypeScript < 6.1 only. Revisit when it supports 7.                                                                                                                                                  | TS 7 without type-aware lint rules                                                |
| 2026-10-25 | Node services run **.ts directly** (Node type stripping); no build step except the web app                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Code that runs is the code you read; no build output to keep in sync. Requires `erasableSyntaxOnly` (no `enum`/`namespace`).                                                                                                        | tsc build to `dist/`; tsup/esbuild bundles; tsx at runtime                        |
| 2026-10-25 | **Node 24 LTS** in Docker; Node ≥ 22.18 allowed locally                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 24 is the current LTS; 22.18+ also runs TypeScript unflagged                                                                                                                                                                        | Node 22 everywhere                                                                |
| 2026-10-25 | **pnpm 12**; the docs script is run as **`pnpm run docs`**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Latest pnpm. Every pnpm version has a built-in `pnpm docs` command that takes precedence over a script of the same name. The script keeps the name `docs` as the plan asks; only the `run` is added. `pnpm docs:check` works as-is. | Renaming the script (e.g. `gen:docs`)                                             |
| 2026-10-25 | Added **`packages/runtime`** (logger, health server, service lifecycle)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Not in the plan's layout, but four apps need identical startup, logging and health code; apps must not hold logic.                                                                                                                  | Copying the code into each app; putting it in `config`                            |
| 2026-10-25 | **First migration holds only the entity tables** (plus pg_trgm); each later table arrives as a migration in the phase that uses it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | The seed needs only entities. Tables like `units` depend on enums still awaiting Hassan's answers (section 14 of the plan); creating them now would mean guessing and migrating again.                                              | Creating the whole data model in Phase 0                                          |
| 2026-10-25 | **Aliases use three nullable foreign keys** + CHECK exactly-one, not `entity_type + entity_id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Postgres enforces that an alias always points at an existing entity, and cascades deletes                                                                                                                                           | Polymorphic type/id pair; one alias table per entity type                         |
| 2026-10-25 | **Integer identity IDs** for entity tables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Small tables whose IDs Hassan will read and type                                                                                                                                                                                    | UUIDs                                                                             |
| 2026-10-25 | **node-postgres (`pg`)** as the database driver                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | pg-boss uses `pg`; one driver for the whole system                                                                                                                                                                                  | postgres.js                                                                       |
| 2026-10-25 | **Drizzle 0.45 / drizzle-kit 0.31** (stable)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Drizzle 1.0 is still in beta                                                                                                                                                                                                        | 1.0 beta                                                                          |
| 2026-10-25 | **One Docker image** for all services                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Identical code and dependencies everywhere; one build                                                                                                                                                                               | One image per service                                                             |
| 2026-10-25 | Phase 0 **web is served by `vite preview`**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Enough to prove the build and health check; Caddy (Phase 8) will serve the static files over HTTPS                                                                                                                                  | nginx container (an extra service not in the plan)                                |
| 2026-10-25 | Seed areas reviewed by Hassan: **Katameya, Galala City, El Gouna, Ras El Hekma, New Alamein and Sidi Abdel Rahman are their own cities**; Madinaty is both a city and a project; Sarai stays in Mostakbal City; short aliases (Kai, Taj, D5, Noor, MV) are kept. North Coast projects whose exact area is unknown (June, Caesar, Silversands, Seashore, Fouka Bay, D-Bay, Seazen, La Vista Bay, Jefaira, Azha North Coast) stay under North Coast until real messages show where they belong.                                                                                                                           | Firms want to filter by these areas; exact matching on the whole name keeps short aliases low-risk, and the review queue catches mistakes.                                                                                          | Treating sub-areas as aliases of a larger city                                    |
| 2026-10-25 | API reference generation **deferred to Phase 5**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Phase 0 has a single `/health` route; generation will use Fastify route schemas once real routes exist                                                                                                                              | Generating from `/health` only                                                    |
| 2026-10-25 | **Baileys 7.0.0-rc14**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | It is npm's `latest` release and the actively maintained line; 6.x is tagged `legacy`. 7 adds LID support, which current WhatsApp groups need.                                                                                      | Baileys 6.7 (legacy); whatsapp-web.js (needs a headless browser)                  |
| 2026-10-25 | Added packages **`whatsapp`**, **`ingest`** and **`queue`** (not in the plan's layout)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Rule 2 keeps logic out of apps. `whatsapp` is reused by the query bot (Phase 7); `ingest` has no WhatsApp code so it is tested on a real database; `queue` is shared by capture and worker.                                         | One `capture-core` package                                                        |
| 2026-10-25 | **WhatsApp login keys in Postgres** (`wa_auth`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Backed up with everything else, survives rebuilds; Baileys' file store is for demos                                                                                                                                                 | Files in a Docker volume                                                          |
| 2026-10-25 | **Unwatched groups are not stored at all** (only the group row)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Less personal data held; matches the plan's "watched-group filter"                                                                                                                                                                  | Store everything, filter later                                                    |
| 2026-10-25 | **Message and job saved in one transaction** (pg-boss `db` option); media messages queued after the file is saved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Exactly one job per message, never a job without its file                                                                                                                                                                           | Separate insert and enqueue with a "re-enqueue pending" job                       |
| 2026-10-25 | **Edits stored as new message rows** (`edit_of_wa_message_id`); deletions set `deleted_at`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Brokers edit prices in place; keeping both versions lets Phase 4 treat an edit as a price update                                                                                                                                    | Overwriting the original text                                                     |
| 2026-10-25 | **Sender hash = HMAC-SHA256(salt, LID or phone JID)**, preferring the LID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Phone numbers are guessable, so a plain hash is reversible; preferring LID gives one hash per person                                                                                                                                | Plain SHA-256; hashing the phone number only                                      |
| 2026-10-25 | **Initial history sync stays on**, full history off, history messages not stored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Baileys needs the initial sync for LID mappings (it warns otherwise); backfilling old messages was not asked for                                                                                                                    | Disabling all sync                                                                |
| 2026-10-25 | **Capture downloads media itself** (5 attempts, 50 MB default limit, content-addressed files)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | The worker must never talk to WhatsApp; downloading at once avoids expired links                                                                                                                                                    | Downloading in the worker                                                         |
| 2026-10-25 | **Capture health fails only after 5 minutes down**; awaiting pairing is healthy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Short reconnects are normal; an unpaired fresh install shouldn't look broken                                                                                                                                                        | Unhealthy whenever not connected                                                  |
| 2026-10-25 | **Group watch changes apply within 30 s** (cache refresh)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Simple and enough for a manual setting                                                                                                                                                                                              | Postgres LISTEN/NOTIFY                                                            |
| 2026-10-25 | pg-boss **manages its own `pgboss` schema**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | pg-boss creates and upgrades its tables to match its version; putting them in our migrations would fight that. Rule 7 still holds for our tables.                                                                                   | Copying pg-boss SQL into Drizzle migrations                                       |
| 2026-10-25 | Template answers: Categories Residential/Commercial/Administrative/Medical; Down Payment as percent plus stored amount; Maintenance Currency EGP/USD/%; RTM Delivery Year blank                                                                                                                                                                                                                                                                                                                                                                                                                                         | Hassan's answers to the plan's template questions                                                                                                                                                                                   | See chapter 4                                                                     |
| 2026-10-25 | **EGP is the main export currency**; USD prices are converted at export with an owner-set exchange rate, originals kept                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Firms compare prices in EGP; a manual rate avoids a new paid API (rule 10) and keeps exports predictable                                                                                                                            | Daily automatic rate; exporting USD with a note                                   |
| 2026-10-25 | **One row per unit type**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Hassan asked for the recommended option. Posts give ranges, so splitting them into units would invent rows.                                                                                                                         | One row per individual unit                                                       |
| 2026-10-26 | **Cerebras for text** (classification and extraction), free tier, models `gpt-oss-120b` and `qwen-3.8-27b`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Hassan used Cerebras in the previous version with good results; both models support strict JSON-schema output on the public tier. The client is provider-independent, so OpenRouter or others are a settings change.                | OpenRouter (plan default)                                                         |
| 2026-10-26 | **Voice notes are not processed**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Hassan: rare in the watched groups. They are still captured, and skipped by the worker.                                                                                                                                             | Speech-to-text in Phase 3                                                         |
| 2026-10-26 | **Vision provider decided in Phase 3** (Hassan asked to be reminded then). Free candidates: Gemini Flash, OpenRouter free vision models; privacy question: images can't be scrubbed.                                                                                                                                                                                                                                                                                                                                                                                                                                    | Not needed for text                                                                                                                                                                                                                 |                                                                                   |
| 2026-10-26 | Added packages **`pipeline`** (steps, entity matching, reprocess, export)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Entity matching needs the database, and `db` already depends on `normalize`; the steps also need `llm` and `queue`. Rule 2 keeps this out of the worker app.                                                                        | Putting matching in `normalize` (circular dependency)                             |
| 2026-10-26 | **Model returns raw phrases; all numbers parsed in code**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Rule 4. Also lets parsing fixes be re-run without new model calls.                                                                                                                                                                  | Model returns numbers                                                             |
| 2026-10-26 | **No-invention check in code**: copied values not found in the message are dropped and flagged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The plan's "never invent values" made enforceable instead of trusted                                                                                                                                                                | Trusting the prompt                                                               |
| 2026-10-26 | A lone **"from"/"من" before a number = starting from (Min only)**; "from X to Y" is a range                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | The plan lists "from 6.5M" as a range example but also says "starting from fills Min only"; in practice a lone "من 6.5 مليون" means "starting from". **Confirmed by Hassan 2026-10-26.**                                            | Lone "from" fills Min and Max                                                     |
| 2026-10-26 | A price with **no million/thousand word under 1,000 is read as millions** and flagged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Brokers write "السعر 6.5"                                                                                                                                                                                                           | Leaving it empty                                                                  |
| 2026-10-26 | **Fuzzy entity threshold 0.40**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | One-letter typos in short names score 0.43-0.44; fuzzy matches always go to review                                                                                                                                                  | 0.45 (missed real typos)                                                          |
| 2026-10-26 | **Until Phase 4, each listing message has its own units**; price updates and sold notices are stored in `extraction_runs` only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Merging and applying updates needs the dedup logic of Phase 4                                                                                                                                                                       | Creating duplicate rows for updates                                               |
| 2026-10-26 | **Images/PDFs/videos skipped until Phase 3**, reprocessable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | A caption alone ("details in the photo") would create poor rows                                                                                                                                                                     | Extracting captions only                                                          |
| 2026-10-26 | USD→EGP rate as a **setting (`USD_EGP_RATE`)** for now; editable in the admin page from Phase 5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Hassan chose a rate he sets by hand                                                                                                                                                                                                 | Database setting table now                                                        |
| 2026-10-26 | Classification uses a **different first model** than extraction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Cerebras free limits are per model; this doubles throughput                                                                                                                                                                         | Same model for both                                                               |
| 2026-10-26 | **Cerebras replaced by Gemini → Groq → OpenRouter** (free tiers, in that order); Cerebras kept as a paid option                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Cerebras ended its free tier. Hassan chose Gemini as primary (good Arabic, likely the vision model too), Groq then OpenRouter as fallbacks from different companies. Supersedes the Cerebras entry above.                           | Paid Cerebras; Mistral                                                            |
| 2026-10-26 | Gemini models referenced by Google's **`-latest` aliases**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Model names change often; the aliases always point at the current Flash and Flash-Lite. The eval set will show if a change hurts accuracy.                                                                                          | Pinning a version                                                                 |
| 2026-10-26 | OpenRouter requests carry **`require_parameters: true`**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Some models silently ignore `response_format`; this restricts routing to models that honour it                                                                                                                                      | Relying on validation alone                                                       |
| 2026-10-26 | Default **10 requests per minute per model**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Free tiers allow roughly 10-30 per minute; one setting for all, the client waits rather than fails                                                                                                                                  | Per-provider limits (more settings)                                               |
| 2026-10-26 | **Images may be sent to the vision model as they are**, even if they show phone numbers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Hassan: the groups are semi-public and the flyers are already shared there. Text still has contact details removed before sending.                                                                                                  | Blurring or cropping contact details first                                        |
| 2026-10-26 | **Dedup rules are conservative** (project required, only-one-side-has-area = different, named units only match their code)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | A wrong merge loses a real unit; a missed duplicate only shows twice and can be merged in review                                                                                                                                    | Looser matching on developer + city                                               |
| 2026-10-26 | **Area tolerance = gap ≤ 5% of the larger area, min 3 m²**; price tolerance 10% when no area                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Repost rounding (150 vs 152) must merge, 150 vs 165 must not; studios need an absolute floor. Settings, to be tuned on real data (plan, section 14).                                                                                | Widening both sides by 5% (effectively 10%)                                       |
| 2026-10-26 | **Reprocessing = retract then reapply**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Makes every message's effect undoable and repeatable, so prompt changes and fixes can be re-run safely                                                                                                                              | Append-only updates                                                               |
| 2026-10-26 | **Ambiguous replies change nothing and flag the units**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Guessing which of several units a reply means could put a price on the wrong unit                                                                                                                                                   | Applying to all units of the earlier message                                      |
| 2026-10-26 | **One advisory lock around the dedup step**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Simultaneous reposts in several groups must not create twins; the step has no model calls, so it takes milliseconds                                                                                                                 | Locks per project                                                                 |
| 2026-10-26 | **Stale and sold units are kept**; a repost revives a stale unit, not a sold one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | History and price trends stay available; a sold unit reposted is suspicious and becomes a new unit                                                                                                                                  | Deleting stale units                                                              |
| 2026-10-26 | `units.source_message_id` **replaced by `unit_sources`** (migration 0005 copies existing links and prices)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | One unit can now have many messages                                                                                                                                                                                                 | Keeping a "first source" column                                                   |
| 2026-10-26 | **Gemini for vision** (`gemini-flash-latest`, then `gemini-flash-lite-latest`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Hassan's choice; same key as text, good Arabic and table reading; two models with separate free quotas                                                                                                                              | Groq or OpenRouter vision models                                                  |
| 2026-10-26 | **Transcribe, then extract** (two steps for images)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Images get the same extraction prompt, no-invention check and parsing as text; transcriptions are stored and reusable when the extraction prompt changes                                                                            | One vision call that extracts units directly                                      |
| 2026-10-26 | **PDF text layer first, vision only for pages without text** (the plan's design), max 10 pages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Free and exact for most developer PDFs                                                                                                                                                                                              | Rendering every page                                                              |
| 2026-10-26 | **Excel price lists read directly** (not in the plan)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Price sheets are often shared as .xlsx; reading cells is exact and free                                                                                                                                                             | Skipping them                                                                     |
| 2026-10-26 | **Flyers wait out the 2-minute caption window** before classification; a text within the window of a sender's flyer is read with it, not alone                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Handles "flyer, then caption" without double processing; dedup covers the "caption, then flyer" order                                                                                                                               | Processing both separately                                                        |
| 2026-10-26 | **On the last vision retry, go on with the caption**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | A listing's caption is better than losing the message                                                                                                                                                                               | Failing the message                                                               |
| 2026-10-26 | **Videos and Word documents not processed**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Not in scope (videos) or rare (Word); skipped with a reason so they can be added later                                                                                                                                              |                                                                                   |
| 2026-10-26 | Call log stores **"[NN KB image omitted]"** instead of image data                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Images would bloat `extraction_runs`                                                                                                                                                                                                | Storing images twice                                                              |
| 2026-10-26 | **Better Auth 1.7.13** for owner login, e-mail and password only, sign-up disabled                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Sessions, hashing and rate limits done right; its tables live in our Postgres via the Drizzle adapter; firm users (Phase 6) reuse it                                                                                                | Lucia (deprecated), hand-written sessions                                         |
| 2026-10-26 | The **browser talks only to the web server**, which passes `/api` to the API                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | One address: the session cookie needs no cross-site settings and no CORS                                                                                                                                                            | Exposing the API on its own port                                                  |
| 2026-10-26 | **Hand-written components with Tailwind**, no component library                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Seven pages; a library would be more code to keep up than the pages                                                                                                                                                                 | shadcn/ui generator, MUI                                                          |
| 2026-10-26 | **The USD rate is set in the admin console** (`settings` table); `USD_EGP_RATE` is only a fallback                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Hassan changes it without touching the server                                                                                                                                                                                       | Environment variable only                                                         |
| 2026-10-26 | A **reviewed message becomes an eval case** with the units as the owner left them; rejected units are dropped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Every review improves the accuracy test set at no extra effort                                                                                                                                                                      | Separate labeling tool                                                            |
| 2026-10-26 | A **price correction fixes the latest price-history row** instead of adding one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | A misread price is an extraction error, not a market price change                                                                                                                                                                   | New history row                                                                   |
| 2026-10-27 | **Only the owner creates firms** (Hassan's decision)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Firms are paying customers onboarded by hand                                                                                                                                                                                        | Self sign-up with approval                                                        |
| 2026-10-27 | **Arabic and English from day one**, chosen per user, with right-to-left layout (Hassan's decision); the owner's console stays in English                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Most agents read Arabic; the console has one user                                                                                                                                                                                   | English first                                                                     |
| 2026-10-27 | **Invitation and reset links, not e-mail**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | No e-mail service to set up or pay for; brokers share links on WhatsApp anyway                                                                                                                                                      | Sending e-mails (SMTP or a provider)                                              |
| 2026-10-27 | **Firms never see source group names or contact details**, only "developer group" or "broker group"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Where listings come from is Hassan's business; firms must not be able to go around the service                                                                                                                                      | Showing group names                                                               |
| 2026-10-27 | **Prices filtered and sorted in EGP**, USD converted at query time with the owner's rate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | One currency to compare; conversion never stored (build plan)                                                                                                                                                                       | Converting at write time                                                          |
| 2026-10-27 | **Plan is a free label; the enforced limit is users per firm**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Plans and pricing are still open (build plan, section 13)                                                                                                                                                                           | Fixed plan tiers                                                                  |
| 2026-10-27 | Hand-written **English/Arabic dictionary**, no i18n library                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | ~200 strings; a typed dictionary catches missing Arabic at build time                                                                                                                                                               | react-i18next                                                                     |
| 2026-11-08 | **Sample messages are imported from WhatsApp's own chat export**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Hassan can test with real posts before the scraper number is live; the export is what any phone produces                                                                                                                            | A custom spreadsheet format                                                       |
| 2026-11-08 | **Flash-Lite is the second extraction model** (prompt `extract-2026-11-08.1` also extracts sold notices and price changes; such a notice naming only the developer updates the one unit that fits, else flags)                                                                                                                                                                                                                                                                                                                                                                                                          | On the free tier, Flash was rate-limited for most of the first sample run; a sold notice without a project matched nothing                                                                                                          | Waiting for retries                                                               |
| 2026-11-21 | **Fuzzy names attach at 0.70 or more; 0.40 to under 0.70 is only a suggestion** (replaces the 0.40 attach rule). Measured on real data: wrong matches scored 0.43-0.52, right ones 0.77-0.80, one-letter typos about 0.44, so typos and wrong matches are confirmed once in Review instead of silently attached                                                                                                                                                                                                                                                                                                         | `ATTACH_THRESHOLD` in `packages/pipeline/src/entities.ts`                                                                                                                                                                           |
| 2026-11-21 | **The re-check after a name change runs in place and at once, never merges, never touches reviewed units.** Units keep their id, sources and price history; a unit with any review decision is skipped; no model calls                                                                                                                                                                                                                                                                                                                                                                                                  | Runs in the same request as the change (no queue), safe to repeat                                                                                                                                                                   |
| 2026-11-21 | **Learned price range rule:** median price per m² of at least 3 approved EGP units of the same project and unit type; flag when more than 2.5 times above or below; otherwise the fixed 3,000-1,000,000 range. Not applied when a repost merges into an existing unit                                                                                                                                                                                                                                                                                                                                                   | Dollar units ignored; the numbers are a first guess to tune on real reviews                                                                                                                                                         |
| 2026-11-21 | **The price score in confidence is kept from creation** (`extras.priceFactor`), so a re-check changes names, not how sure we were about the price                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |                                                                                                                                                                                                                                     |
| 2026-11-21 | **Name suggestions come from Gemini's own memory; Google Search grounding is declined for now.** Grounding would be more precise but needs a paid Gemini plan. The answer is only a suggestion Hassan confirms in Review, labelled "from memory, check"; revisit if the memory proves too weak                                                                                                                                                                                                                                                                                                                          |
| 2026-11-21 | **Name lookups use Gemini models only, once per name, and wait while extraction is busy.** A weak free fallback model's guess would be kept and shown as "Gemini thinks"; "not sure" answers are retried after 30 days; lookups share the free-tier rate limit, so messages come first                                                                                                                                                                                                                                                                                                                                  |
| 2026-11-21 | **The newest post that states plans wins, even over Hassan's Review corrections** (Hassan's decision). Each source keeps its own rows, so retracting or reprocessing a message restores the right plans; a post without plans changes nothing                                                                                                                                                                                                                                                                                                                                                                           |
| 2026-11-21 | **A price-only update keeps the plans and flags the unit: "Price changed; check the payment plans"** (Hassan's decision), because the old plan amounts may no longer fit the new price                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 2026-11-21 | **The Excel export gets a second sheet, "Payment plans"** (Hassan agreed); the 26-column sheet is unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2026-11-22 | **"Clear all plans" is a marker row (`cleared`), not a deletion.** A unit can be set to "no plans" in Review and the newest-wins rule still works: a newer post can bring plans back, and search and listings treat the marker as none                                                                                                                                                                                                                                                                                                                                                                                  |
| 2026-11-22 | **Plan filters set together must hold in one plan.** "10% down and 8 years or longer" means a single plan that is both; units without plans fall back to their own columns (not for the monthly filter)                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 2026-11-22 | **The per-month figure is computed in code** (amount x payments per year / 12), never by the model (rule 4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2026-11-22 | **A plan's down payment percent may come from its label only if the label says down payment** (and holds exactly one percent and is not a cash, discount or maintenance label). Found by the live accuracy check: Gemini had put some percents only in labels, and a looser rule would read "Cash 15% discount" as a down payment                                                                                                                                                                                                                                                                                       |
| 2026-11-23 | **One review can fix every listing of a price list.** Siblings are the other waiting listings first posted in the same message with the same project name as written; they get the reviewed unit's project, developer and area as review corrections, and approving them too is opt-in. Units in different buildings or on different floors are never merged                                                                                                                                                                                                                                                            | A 25-line price list meant fixing the same unknown project 25 times; identical size and price on different floors looked like duplicates                                                                                            | Grouping by message only (a post can mix projects); approving siblings by default |
| 2026-11-23 | **Name lookups come from a live web search, never from memory** (Hassan's decision; replaces the two 2026-11-21 memory-only rows). Gemini with Google Search first, Groq `openai/gpt-oss-120b` with browser search when Gemini cannot search (free-tier quota or tool not allowed); an answer without proof of a search is not used, and when no model got to search nothing is saved and the job is retried, rather than asking without search. Old memory answers are asked again and no longer shown; Review names who searched and links up to 3 sources                                                            |
| 2026-11-23 | **An answer cut off at the output limit is a failed attempt, never a result; Groq, OpenRouter and Cerebras get an explicit output limit (16,384) and gpt-oss low reasoning effort.** Found live: Groq stopped long price lists at its 3,072-token default, the cut JSON still parsed, and a 25-unit list replaced its units with 6-10                                                                                                                                                                                                                                                                                   |
| 2026-11-23 | **Lookup failures are split to spare the free quota.** A search that ran but gave an unreadable answer is saved as "not sure" for one day; no search at all (quota, outage) saves nothing and retries with growing waits (8 retries from 60 s); one name gets at most 20 runs in all, waits included. The queue's settings are updated at start, so existing databases get them too                                                                                                                                                                                                                                     |
| 2026-11-29 | **Exports are English only; missing English names are found by web search and confirmed by the owner** (Hassan's decision). Every export cell goes through `toEnglishCell`: Arabic names become blank with a note in Notes (no new template column), Arabic digits become 0-9, code words use a small fixed dictionary, other Arabic is dropped. A `name-english` search suggests the official English name (same search models, proof of search and retry rules as name lookups) and nothing is applied until the owner clicks Use. Excel, CSV (one file per sheet, not a zip) and JSON are written from the same rows |
