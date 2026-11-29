# Plan: hosting the Real Estate Bot on Cloudflare

Written 29 November 2026 for Hassan. Status: proposal, nothing built or bought yet. Every new paid service below needs
his yes first (CLAUDE.md).

## What runs today (on the laptop, Docker)

| Part     | What it does                                                        | Needs                                               |
| -------- | ------------------------------------------------------------------- | --------------------------------------------------- |
| capture  | Stays connected to WhatsApp (Baileys) and saves every group message | Always on, one long-lived connection, session files |
| worker   | Reads messages with Gemini/Groq, dedup, daily jobs (pg-boss queues) | Always on, Node, Postgres                           |
| api      | The admin console's server (Fastify), Excel/CSV/JSON exports        | Node, Postgres                                      |
| web      | The admin console pages                                             | Static files                                        |
| chatbot  | Placeholder for the future WhatsApp query bot                       | Always on                                           |
| postgres | The database (with the `pg_trgm` extension and the pg-boss queues)  | PostgreSQL 16                                       |
| media    | Flyers, PDFs and Excel files from WhatsApp                          | File storage                                        |

## What Cloudflare can and cannot do here

- **Workers** (the cheap serverless part) run short requests. They cannot hold the WhatsApp connection open all day,
  cannot run the Baileys library or the pg-boss queue workers, and do not run Fastify as is. So capture and worker cannot
  move to plain Workers.
- **Cloudflare Containers** run a normal Docker image (our image as it is) behind a Worker. They need the **Workers Paid
  plan ($5/month)**, which includes a monthly allowance of memory, CPU and disk; above it you pay per second of use.
  A container that must stay on all day (capture) is billed for its memory the whole time, so it will go over the
  allowance; the exact monthly cost depends on the instance size and must be checked on Cloudflare's pricing page
  before buying. Containers can be put to sleep when idle, which suits the api but not capture.
- **Database:** Cloudflare's own database (D1) is SQLite, not Postgres; the bot depends on Postgres (pg_trgm name
  matching, pg-boss queues, migrations). Keep Postgres at a managed provider (for example Neon or Supabase, both have a
  free tier) and connect through **Hyperdrive** (Cloudflare's connection booster; free plan has a daily query cap).
  This is a new outside service: Hassan's yes needed.
- **Files:** flyers and PDFs move to **R2** (Cloudflare file storage; a free allowance, then pay per GB). Small code
  change: the media folder becomes an R2 bucket.

## Proposed layout

```
Browser (Hassan, friend)
   │  https://<your-domain>   (Cloudflare Access: only your two e-mails can open it)
   ▼
Worker  ── serves the console pages (static files)
   │  /api/*  forwarded to
   ▼
Container "api"     (our image, sleeps when idle)  ──┐
Container "capture" (always on, 1 instance)        ──┼── Hyperdrive ── Managed Postgres (Neon/Supabase)
Container "worker"  (always on, 1 instance)        ──┘
                     └── R2 bucket for media
```

- **Cloudflare Access** in front of everything: only Hassan's and his friend's e-mail addresses can open the site
  (free for up to 50 users). The site's own login stays as a second lock.
- **Secrets** (Gemini, Groq keys, session secret) go into Cloudflare's secret settings, never into the code.
- **WhatsApp session:** the paired session lives in the database or R2, so a restarted container does not need a new
  QR scan.

## Steps (each one checked before the next)

1. **Accounts (Hassan, about 15 minutes):** Cloudflare account on the Workers Paid plan; a managed Postgres account;
   optionally a domain on Cloudflare. Approve the monthly cost estimate first.
2. **Database move:** create the managed Postgres, enable `pg_trgm`, run our migrations, copy the laptop data with a
   dump/restore, set up Hyperdrive. Check: counts match, the admin console on the laptop works against the new DB.
3. **Media to R2:** change the media folder code to read/write R2 (with tests), copy existing files.
4. **WhatsApp session storage:** keep the Baileys session in the database instead of files (with tests), so containers
   can restart safely.
5. **Containers:** a `wrangler` config that runs our existing image three times (capture, worker, api) with the right
   start command each, secrets set, Hyperdrive and R2 bound. Check: health endpoints green.
6. **Front Worker:** serves the console's static files and forwards `/api/*` to the api container; Cloudflare Access in
   front. Check: Hassan and the friend can sign in, nobody else can.
7. **Switch over:** pause the laptop's capture, start the cloud capture, scan the QR once, confirm messages arrive;
   then stop the laptop stack. Keep the laptop copy as a backup for a week.
8. **Backups and monitoring** (Phase 8 of the build plan): nightly database backup with a tested restore; alerts when
   capture disconnects or jobs fail.

## Effort and risk

- Code changes: R2 for media, session storage in the database, a Worker for the front door, wrangler config. Roughly
  2-3 days of building and checking, done one step at a time with Hassan's go-ahead.
- Biggest risk: an always-on container's monthly cost, and WhatsApp banning the scraper number when its IP address
  changes to a data-centre address (keep a second number ready).

## Honest alternative

A small rented Linux server (a "VPS", about EUR 4-6/month) runs the current Docker setup unchanged in an afternoon,
with Cloudflare only in front for the domain, HTTPS and Access. Cheaper and much less work than containers; the
trade-off is that we look after the server's updates. Hassan asked for Cloudflare, so the plan above is the main one;
this is here so the choice is informed.
