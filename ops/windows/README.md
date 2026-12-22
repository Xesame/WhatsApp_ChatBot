# The Windows server

Runs two copies of the bot on one Windows PC and keeps them up to date from GitHub:

|          | Production                               | Staging (the test copy)               |
| -------- | ---------------------------------------- | ------------------------------------- |
| For      | the real listings                        | trying a change before it goes live   |
| Follows  | `release/production` (from `main`)       | `release/staging` (from `staging`)    |
| Web port | 4173                                     | 4174 (says "Test copy" on every page) |
| WhatsApp | connected                                | off (`CAPTURE_REPLICAS=0`)            |
| Data     | its own database, files, passwords       | its own database, files, passwords    |
| Backup   | every night at 04:30, and before updates | before updates                        |

## How a change reaches the PC

1. A change is merged into `staging`. GitHub runs all tests. If they pass, it moves the pointer `release/staging` to that commit.
2. Within about 2 minutes the PC sees the moved pointer, builds the new version while the old one keeps running, and switches.
3. Hassan looks at the test copy. If it is good, `staging` is merged into `main`, and the same happens with `release/production`. The image tested on staging is reused, not rebuilt, when the content is the same.

**Hotfix:** branch off `main`, merge that branch into `staging` to try it, then merge the same branch into `main`. Unfinished work on `staging` stays there.

The PC only ever asks GitHub; nothing on the internet can connect to the PC.

## What an update does

Build, stop the apps, back up the database, start the new version, check that every service is healthy, and start WhatsApp last. If anything fails before WhatsApp starts, the old version **and** the old database come back. If only the WhatsApp service fails to start, the old version comes back and the data stays (going back would undo WhatsApp's login keys). A failed version is not tried again until a newer one arrives or someone runs `reb retry`.

If the power goes out in the middle, the next round first puts back the database from before the update, once, and then tries again.

A WhatsApp outage does not count as a failure. If the connection stays away for about 10 minutes, the log gets an alert.

## Installing

Needs Windows 10 (1809+) or 11, Git, Docker Desktop, and Tailscale to open the pages from other devices. In a normal (not administrator) PowerShell window:

```powershell
git clone https://github.com/Xesame/WhatsApp_ChatBot C:\reb\repo
powershell -ExecutionPolicy Bypass -File C:\reb\repo\ops\windows\install.ps1
```

It can be run again safely: it only adds what is missing.

## Daily commands

`C:\reb\reb` followed by:

| Command                                  | What it does                                    |
| ---------------------------------------- | ----------------------------------------------- |
| `status`                                 | what is running, and is it healthy              |
| `update`                                 | look for a new version now                      |
| `rollback production`                    | go back to the version before this one          |
| `retry production`                       | try a failed version once more                  |
| `pause production` / `resume production` | stop / allow automatic updates                  |
| `login production EMAIL "NAME"`          | make an admin login, or reset its password      |
| `logs production [SERVICE]`              | the last 100 log lines                          |
| `backup` / `backups production`          | back up now / list the backups                  |
| `restore production FILE`                | put a backup back (today's data is saved first) |
| `stop production` / `start production`   | switch one copy off / on                        |

The same commands work with `staging`.

**Rollback keeps the newest data.** The older version then runs on a database that a newer one may have changed. That is fine for added tables and columns; a migration that removes or renames something needs a `restore` of the `before-update` backup instead.

## Files in `C:\reb`

| Path                              | What                                                                                                     |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `config.json`                     | the two copies, `backupCopyDir` (second backup place), `alertUrl`, `heartbeatUrl`                        |
| `production\.env`, `staging\.env` | settings, passwords and AI keys. **Keep a private copy**: a restore on a new PC needs `SENDER_HASH_SALT` |
| `backups\`                        | database backups (newest 30 of each kind) and copies of the flyers and PDFs                              |
| `logs\`                           | what the updater did, one file per month                                                                 |
| `releases\`, `repo\`              | the program files                                                                                        |
| `ops\`                            | these scripts; production updates replace them                                                           |

Other optional `config.json` settings: `healthTimeoutSeconds` (240), `backupsToKeep` (30), `whatsappAlertRounds` (5).

`alertUrl` (an ntfy-style address that turns a message into a phone notification) and `heartbeatUrl` (a service that warns when the PC goes silent) are empty: both are outside services, so Hassan decides.

After changing a `.env`, run `reb start production` (or `staging`).

## Limits to know

- Docker Desktop starts only after someone signs in to Windows. After a power cut or a Windows restart, sign in once.
- Backups contain the listings and the WhatsApp login. The second backup place must be private.
- Whoever can push to `main` decides what runs on the PC. Protect the GitHub account with two-step sign-in.

## Moving to a new PC

Install as above. Before the first start, put the saved `production\.env` in `C:\reb\production\` (the installer keeps an existing file) and change `PUBLIC_URL` in it to the new PC's address. Then copy the newest `nightly-*.dump` over and run `reb restore production PATH-TO-FILE`. The flyers and PDFs from `backups\production\media` go back with `docker run --rm --user root -v reb-production_media:/to -v C:\reb\backups\production\media:/from postgres:16-alpine sh -c "cp -r /from/. /to/ && chown -R 1000:1000 /to"`. Switch the old PC's copy off first (`reb stop production`; it stays off, also after a restart or a restore): one WhatsApp login must never run twice.

## Tests

- `test.ps1`: the whole update cycle with a stand-in app, but real git, Docker and Postgres (about 4 minutes; on Windows longer). It uses its own names and never touches an installed bot.
- `test-install.ps1`: what the installer writes, the folder protection and the Windows jobs.

GitHub runs both on every push, the second one on a real Windows machine.
