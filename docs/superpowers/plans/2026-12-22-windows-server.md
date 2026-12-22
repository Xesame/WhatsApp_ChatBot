# Handoff: Windows server, staging and automatic updates

Work in progress on branch `phase-8-server`, started 22 December 2026 on the owner's laptop and moved to the Claude Project. **Not finished, not merged, not deployed.** Delete the "Status" section when it is done.

## What was asked

- Run the bot on a Windows PC in another home. No Ubuntu for now; this is a test installation.
- Push a fix or feature to GitHub, and the PC updates itself, the industry-standard way.
- A staging copy to try changes before they go live.
- "Build the entire thing without stopping until it's done", plus the installation steps as a **PDF** for a non-programmer. The installation itself happens later.

## Design

- Branches: feature branch -> `staging` -> `main`. A hotfix branches off `main`, is merged into `staging` to try it, then only the hotfix is merged into `main`.
- CI passes -> GitHub Actions moves the pointer branch `release/staging` or `release/production` to that commit, only if it is still the newest on its branch. The PC follows those two pointers, so untested code never reaches it, and no port is opened at home.
- The PC builds the image itself, named after the git tree. Production therefore reuses the image staging ran. This replaces the earlier idea of a GitHub image registry: with a private repository that would need a second access token on the PC.
- Update: build, stop apps, back up, start, check health, WhatsApp last. On failure the old version and, if WhatsApp had not started yet, the database are put back.
- Two copies on one PC: separate Compose projects, databases, media and `.env`. Staging has `CAPTURE_REPLICAS=0`. Web ports 4173 (production) and 4174 (staging), shared privately with `tailscale serve --bg --tcp=PORT tcp://127.0.0.1:PORT`. `PUBLIC_URL` is `http://<tailscale ip>:PORT` (Vite accepts IP addresses; sign-in works only at that address).
- Alerts go to the log, and to an optional `alertUrl` (an ntfy-style address). ntfy and a heartbeat service are new outside services: ask the owner before switching either on.

## Status

Written:

- App: `APP_ENV`, `APP_VERSION`, `APP_IMAGE`, host ports and `CAPTURE_REPLICAS` settings; "Test copy" label; version in the console menu; separate login cookie for staging (browsers share cookies between ports of one address).
- `ops/windows/reb-lib.ps1`, `reb.ps1` (control command), `test.ps1` (end-to-end test with real git, Docker and Postgres).

First run of `test.ps1` (Windows PowerShell 5.1): 31 of 35 checks passed in 515 seconds. The 4 failures are steps 6, 8 (twice) and 9, and all expect exactly 3 rows in `units`. Likely cause, not confirmed: the stand-in migration of version six is a plain insert, and Compose runs the one-shot `migrate` step again when capture is started separately, so the row is inserted twice. If so, the test is wrong, not the updater (the real migrations are safe to repeat). Make that insert repeatable, rerun, and make the test faster.

Not run yet for this branch: lint, format, types, unit and database tests, `pnpm run docs`.

## Left to do

1. **WhatsApp refuses the connection (blocks real use).** On 22 December capture logs `Connection Failure`, reason 405, on every attempt, and never shows a QR code; on 30 November the same setup did show one. Unconfirmed first suspicion: the WhatsApp Web version sent by `baileys` 7.0.0-rc14 is no longer accepted. Check for a newer release or a supported way to use the current version, and test with a real connection.
2. **Capture's health depends on WhatsApp.** While WhatsApp is refused, capture reports unhealthy. The updater waits for capture to be healthy, so a WhatsApp outage would make a good update roll back. Decide on a fix, for example: only require capture to be healthy if it was healthy before the update.
3. `ops/windows/install.ps1`: check Git, Docker and Tailscale; clone into `C:\reb\repo`; create folders, `config.json` and the two `.env` files (random secrets, never overwrite); ask for the AI keys at a hidden prompt; ask for a second backup place; first update; `tailscale serve`; scheduled tasks (`reb update -Background` every 2 minutes, `reb backup -Background` nightly at 04:30, only while signed in, no window: `conhost.exe --headless`); `reb.cmd`; limit the folder's permissions to the user, administrators and SYSTEM. `config.json` fields are shown in `test.ps1`.
4. `.github/workflows/ci.yml`: also run on `staging`; a release job (needs `contents: write`) that moves the pointers; run `test.ps1` with PowerShell 7 on the Linux runner. Confirm on GitHub that the workflow token may move the pointers.
5. Tests for the staging cookie, `/api/config` with staging and version, and the new settings.
6. Create the `staging` branch once `main` has this work.
7. Docs: `ops/windows/README.md`, PROJECT.md (deployment, daily operations, decision log), HANDOFF.md, PITCH.md, and CLAUDE.md (work goes to `staging` first, to `main` only after the owner approves it there).
8. One full run with the real app on Windows, including sign-in over `http://<ip>` and a restart of the PC.
9. The installation PDF in plain words, matching the finished installer: programs, install, logins (password of at least 10 characters), checks, sleep off, restart test, daily commands, where to keep a copy of `.env`. No names, addresses or keys in it.

## Open points for the owner

- The GitHub repository is public. Making it private was recommended; the PC then needs one GitHub sign-in.
- Backups contain the WhatsApp login, so the second backup place must be private.
- Docker Desktop starts only after someone signs in to Windows, so a power cut needs a sign-in on the PC.
