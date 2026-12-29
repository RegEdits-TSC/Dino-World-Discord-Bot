# Operations Runbook

## Account deletion and restores

Migration 0030 adds deletion confirmations, individual duel results, outgoing offer counts and a park identity for live duel challenges. Stop older workers before migrating, then deploy the updated slash commands. Run a two-park deletion rehearsal on a disposable database. Confirm the partner's holdings and duel result, a fresh start for the returning player, and the absence of the old listing and reminders.

A snapshot carries the accounts, shared records and unexpired confirmations that existed when it was taken. Before reopening a restored game, discard outstanding deletion confirmations and verify that deletions since the recovery point have been reapplied. If the erased accounts cannot be reliably identified, use a verified post-deletion recovery point or keep the restored game offline. The live database retains no identity list of former players. A send already submitted to Discord may arrive after confirmation. Earlier messages and historical logs have separate retention.

New park creation checks the original Discord interaction time against the existing anonymous reset and deletion cutoff. A late request cannot recreate a missing park at or before that cutoff. An unrelated new player may also need to retry during a removal. Existing parks keep their usual access. Keep the host clock synchronized with Discord. If it runs ahead during removal, new park openings can remain unavailable until Discord time passes the saved cutoff. Check the clock before investigating repeated expiry messages. Do not clear the cutoff to force an opening.

This guide covers deploying Dino World to production, running it as a system service, managing backups, and the release smoke test checklist.

## Attendance claim compatibility

Old attendance buttons remain in Discord. Current builds refuse unbound claims and direct the owner to `/guests claim`. For a rollback, keep the entire claim path together. Retain `milestoneClaimId` and `claimMilestone` in `src/modules/guests/service.ts`, both card issuers in `src/modules/guests/embeds.ts` and `src/modules/hub/service.ts`, the handler in `src/modules/guests/index.ts` and the checks in `src/core/router.ts`. A build from before this change may honor original cards against a replacement park. If a compatible rollback is unavailable, pause Guests on the older build until the checks are restored. Pausing Guests also pauses attraction purchases. Before enabling Guests, verify in disposable parks that an old card pays nothing and that fresh cards from both Guests and the Hub each pay once for an eligible milestone. Retry each to confirm no duplicate payout.

## Deploying to a VPS

### Prerequisites

- **Node.js**: Install the current LTS version via [nvm](https://github.com/nvm-sh/nvm) (or your system package manager). The bot requires Node.js 22 or later — `better-sqlite3` 13 ships an N-API 10 binary that needs Node 22+, and `package.json` sets `engines.node` to `>=22`.
- **Git**: For cloning and pulling updates.
- **SQLite**: Usually included with the OS; required for local database operations.

### Deployment Steps

1. **Clone the repository**:
   ```bash
   git clone https://github.com/RegEdits-TSC/Dino-World-Discord-Bot.git
   cd Dino-World-Discord-Bot
   ```

2. **Set up environment**:
   ```bash
   cp .env.example .env
   ```
   Edit `.env` and fill in the required values:
   - `DISCORD_TOKEN`: Your bot's token from the [Discord Developer Portal](https://discord.com/developers/applications).
   - `DISCORD_CLIENT_ID`: Your application's client ID.
   - `DATABASE_PATH`: Absolute path where the SQLite database will live, e.g., `/opt/dino-world/dino-world.db`.
   - `OWNER_ID`: Your Discord user ID for owner-only commands.

3. **Install dependencies**:
   ```bash
   npm ci
   ```
   Use `npm ci` (not `npm install`) for reproducible, production-ready installs.
   This pulls in `devDependencies` too, because step 4 below (`npm run build`)
   needs the TypeScript compiler — one of them. Another, `ffmpeg-static`, is a
   dev-only asset-pipeline dependency (used only by `make-gif`/`deploy-branding`,
   never at runtime) whose install script downloads an ~83 MB ffmpeg binary from
   a GitHub release, so this step needs network access to GitHub even though the
   running bot never touches ffmpeg. If you build in CI or on a separate machine
   and deploy a prebuilt release, ship `dist/`, `drizzle/`, `assets/`, `modules.json`,
   `package.json` and `package-lock.json` together. Run `npm ci --omit=dev` on the
   destination and skip step 4. Use `node dist/deploy-commands.js` and
   `node dist/deploy-emojis.js` for steps 5 and 6.

4. **Build the TypeScript**:
   ```bash
   npm run build
   ```
   This compiles `src/` to `dist/`.

5. **Register slash commands**:
   ```bash
   npm run deploy-commands
   ```
   This registers all enabled module commands with Discord. Do this once on first deploy and again whenever the enabled module set changes (see **Enabling / disabling modules** below).

   **Dev vs production scope:** if `DEV_GUILD_ID` is set in `.env`, `deploy-commands` registers to that guild only — this propagates **instantly**, which is ideal for testing. Leave `DEV_GUILD_ID` unset in production to register commands **globally** (available in every server the bot joins; global registration can take up to ~1 hour to appear). Do not have both a global set and a guild set with the same command names, or that guild will show each command twice.

6. **Deploy custom application emojis**:
   ```bash
   npm run deploy-emojis
   ```
   This uploads the 57 custom emojis to the bot's Discord application and writes `assets/emojis/manifest.json` (emoji name → sha256 of the uploaded PNG). **Commit that file right away.** If it goes missing, the next `deploy-emojis` run sees every hash as changed and deletes + recreates all 57 emojis with new snowflake IDs — every message already posted with an old `<:dw_cash:ID>` tag then renders as a broken emoji, silently and with no way to recover it by rerunning. This is the only irreversible live write in the deploy; run it once, after the code is built, before starting the bot.

7. **Initialize a new installation and start the bot.** For a new park service, create the database once using the absolute path configured as `DATABASE_PATH`. The parent directory must already exist and be writable by the service account.

   ```bash
   node dist/recover-db.js init /opt/dino-world/dino-world.db
   ```

   Use ordinary filesystem paths for persistent games. The explicit `:memory:` setting is for disposable development sessions and loses all progress on exit. Existing installations start with their current initialized file. If an established service reports a missing or uninitialized database, check its configured path, working directory and storage mount. Use the [restore procedure](#restore-and-verify) if the file is gone. Initializing a fresh file starts a new empty game.

   For a planned fresh start, stop every old worker and let outstanding Discord sends finish. Verify the system clock is synchronized before running `init` on the new path. A fresh game records a UTC cutoff once. Buttons and menus on messages created at or before that time, or with an unknown creation time, expire privately. Players can reopen the command. Reopening the same file preserves the cutoff. Upgrading an older installation leaves its controls unchanged. Do not wipe tables in place or copy an old file as a new game. Restoring a snapshot preserves its original cutoff and needs a separate plan for later controls.

   If first-time initialization fails after reserving the file, stop all writers and correct the reported error. Preserve the incomplete file and any matching SQLite sidecars together in a separate directory. Confirm the configured path was intended for a new game and is now vacant before retrying the same init command. An established park should follow the restore procedure.

   Start the bot:
   - **Direct**: `node dist/index.js`
   - **With systemd** (recommended): See the section below.

   Start (or restart) the bot **after** `deploy-emojis` has run — the runtime emoji map (`emojiTag` / `rarityEmoji`) is fetched once at `ClientReady`, so a bot process already running when the emojis changed won't pick up the new IDs until it restarts.

The bot will log "Logged in as ..." when connected. It stores all state in the SQLite database at `DATABASE_PATH`.

### Park rendering

`/park view` renders a PNG park map in a worker thread using `@napi-rs/canvas`
(native, prebuilt binaries — no system libraries to install). Fonts are bundled
at `assets/fonts/` (Noto Sans + Noto Color Emoji), the map backdrop and the two
tile plates come from `assets/images/park/`, the HUD coin plus the lot and
rarity dino icons are drawn straight from `assets/emojis/svg/*.svg`, and embed
art (egg icons, site thumbnails, banners, archetype dino portraits) lives under
`assets/images/` — all
four directories must ship with the deploy. They are read relative to the
process working directory, so run the bot from the repo root (the systemd unit
already sets `WorkingDirectory`). The render worker preloads the park art once
at startup, which delays the first render only; every asset is individually
optional, and a missing or undecodable file degrades that one element back to a
flat fill or a unicode glyph rather than failing.

The three-second map budget includes queue time. On failure or timeout,
`/park view` uses the text fallback. Discord delivery time is separate.
Skip expired requests before starting a render. If drawing has
already started, discard the late result. A warm worker has three
seconds of execution before retirement. The first request includes art
preload, so the worker gets 30 extra seconds after its first execution
timeout. During that grace period or shutdown, new requests get text.
Start a replacement only after the previous worker exits.

## Running as a Service

### Using systemd (Linux)

Create a unit file at `/etc/systemd/system/dino-world.service`:

```ini
[Unit]
Description=Dino World Discord Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/dino-world
EnvironmentFile=/opt/dino-world/.env
ExecStart=/usr/bin/node dist/index.js
Restart=on-failure
RestartSec=5
User=dinoworld
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

Adjust `WorkingDirectory`, `EnvironmentFile`, and `User` to match your deployment:

- `WorkingDirectory`: The directory where the bot code lives (must contain `dist/` and `.env`).
- `EnvironmentFile`: Path to the `.env` file; systemd will load all `KEY=value` lines.
- `User`: A dedicated system user (e.g., `dinoworld`) that owns the bot process. Create this user with `useradd -r -s /bin/false dinoworld` if it doesn't exist.
- Logs are sent to systemd's journal; view them with `journalctl` (see below).

Enable and start the service:

```bash
sudo systemctl enable --now dino-world
```

View logs in real-time:

```bash
sudo journalctl -u dino-world -f
```

Check status:

```bash
sudo systemctl status dino-world
```

Stop the service:

```bash
sudo systemctl stop dino-world
```

### Using pm2 (Alternative)

If systemd is not available, [pm2](https://pm2.keymetrics.io/) is a simple alternative:

```bash
npm install -g pm2
pm2 start dist/index.js --name dino-world
pm2 save
pm2 startup
```

View logs:

```bash
pm2 logs dino-world
```

## Database Backups

Dino World runs SQLite in WAL mode. A committed hatch or purchase can still be in the WAL while the service is running. Use the recovery CLI for scheduled snapshots and before updating. It opens the source read-only and uses SQLite's online backup API to copy committed state while the bot keeps playing. It runs independently of Discord and does not load the bot's credentials.

### Create a snapshot

Build the checkout with `npm run build`. The compiled CLI needs the repository's `drizzle/` migrations and installed Node dependencies. Use the actual absolute file path configured as `DATABASE_PATH`. Run as the database service account and provision a private backup parent directory outside the repository. On Windows, restrict that directory's ACL to the operator and service account.

```bash
cd /opt/dino-world
node dist/recover-db.js backup /opt/dino-world/dino-world.db "/var/backups/dino-world/dino-$(date -u +%Y%m%dT%H%M%SZ)"
```

The last argument must be a **new directory**. The command refuses an existing destination, including a previous snapshot with the same name. On success it prints the path to `park.db` and the player count. Only that final file is ready for archiving. A failed or interrupted command can leave a private directory with `incomplete.db` and SQLite sidecars. Investigate the failure, then retry with a fresh destination. An unexpectedly low or zero player count warrants checking the configured source against the last known park count.

### Scheduled backups and recovery targets

The production recovery point objective is at most one hour of lost committed player progress. The recovery time objective is four hours from the start of an outage until players can use the game again. Time detection, off-host retrieval, candidate validation, reconciliation and reopening during a drill.

This example takes a local snapshot every 30 minutes to leave time for transfer and retries. Pair it with verified off-host transfers. Monitor the snapshot time of the newest usable off-host copy and alert early enough to act before it reaches 60 minutes old. Substitute the service's Node executable and paths.

```cron
*/30 * * * * /usr/bin/node /opt/dino-world/dist/recover-db.js backup /opt/dino-world/dino-world.db "/var/backups/dino-world/dino-$(date -u +\%Y\%m\%dT\%H\%M\%SZ)"
```

Store completed snapshots in an access-controlled backup location off the host. Copy only a completed directory's `park.db`. Retain a previously verified generation while testing its replacement. Agree retention, access and expiry of off-host copies with the owner. Record the application revision alongside each snapshot.

### Restore and verify

Run the following in the checkout built for the intended recovery release. Substitute the selected snapshot and a new, private destination under an existing parent. This prepares a candidate while the current service and original snapshot remain available.

```bash
node dist/recover-db.js restore /var/backups/dino-world/dino-20261210T030000Z/park.db /var/lib/dino-world/recovery-01
```

Both modes check SQLite integrity, foreign keys, dinosaur-to-lot ownership, migration history and the release's table and index definitions, including keys and constraints. Backup preserves a recognized earlier schema. Restore applies pending migrations only to the candidate and repeats the checks before publishing it. Unexpected triggers, additional uniqueness constraints on game tables, and a manually rebuilt schema with different DDL require operator review. A newer or unrecognized migration history requires a matching build. The offline regression suite exercises a current park and a populated first-migration snapshot. A Windows rehearsal also backed up and restored a one-player fixture from each of the 21 shipped migration versions through 0020. Rehearse the intended release with representative park state before a production cutover.

Before cutover, use an operator-controlled snapshot and a protected candidate directory. The bot can accept interactions and process overdue timers as soon as it starts.

1. Verify the source revision, expected player count, snapshot time, recent purchases and claims. Compare a known park's assets, outstanding trades and timers using authorized operator access. Record the restore duration and which writes happened after the snapshot. Reconcile account deletions, disputed transactions and already-sent notifications before enabling affected operations.
2. Check that incubating eggs have their expected hatch timers and identify overdue or already delivered reminders. For an authorized cutover, stop the writer and scheduled senders. Preserve the former database together with its SQLite sidecars. Point `DATABASE_PATH` at the verified candidate in its own directory. Keep the service stopped during reconciliation. Sidecars from another database can invalidate a restored file.
3. Reconcile affected Discord buttons and timers before starting one service instance. A snapshot rewinds local state while old messages and delivered rewards can survive. Escalate unresolved deliveries or player entitlements to the owner. Check one ordinary park action and record the revision and recovery point. For a rollback, stop the service before switching paths and reconcile any writes made since cutover.

Run `npm test -- tests/recovery.test.ts` for the synthetic park drill. It checks pending hatch notification and collection on the restored copy, and rejection of incompatible or inconsistent data. After `npm run build`, run `node scripts/smoke-recovery.mjs` to verify the compiled commands capture a committed WAL balance and exclude later writes.

## Enabling / Disabling Modules

Dino World is a modular monolith. Gameplay features are toggled via `modules.json` at the repository root.

Start from the checked-in [module flags](../modules.json). The following modules are optional.

- `hub` — private park overview and actions.
- `park` — paddocks, upgrades, park rating, decorations.
- `hatchery` — eggs, incubation, hatching, Mythic purchases.
- `expeditions` — sending dig crews for eggs, food and cash.
- `shop` — egg/food/decor shop with a daily deal, and dino sales.
- `settings` — per-guild configuration (e.g. notification channel, world bulletin opt-in).
- `care` — feeding dinos and rescuing escapees.
- `trading` — player-to-player trades with escrow. During a pause, new offers and acceptance are unavailable. An enabled private Hub lets either participant close an outstanding offer without a notification. If the Hub is also paused, escrow releases at the original deadline. Reopening trading before that deadline preserves an untouched offer.
- `leaderboards` — server and global rankings by rating, cash, collection, legacy, battle stars, duel rating, season points, and attendance.
- `admin` — owner-only tools: grant resources, inspect/reset a player, fast-forward a player's clock (QA).
- `help` — in-game command reference and getting-started guide.
- `battles` — the PvE campaign: fight chapter stages with a squad for cash, shards, and eggs.
- `genelab` — pair or splice dinos for traits in the Gene Lab.
- `daily` — daily quest board, streaks, chests, and lifetime achievements.
- `world` — the daily world event and season, plus the opt-in world bulletin broadcast.
- `dex` — the species compendium, with filters and per-species detail.
- `duels` — free player-versus-player exhibition duels and the duel rating.
- `guests` — park attendance, the attraction catalog, and one-time attendance milestones.

Admin commands are gated to the OWNER_ID user and hidden from non-admins in the Discord UI. Set OWNER_ID in .env.

When the bot starts, only optional modules whose flag is `true` have active commands and controls. A missing option also disables those routes. Account privacy is always available. Disabling a route alone does not guarantee that background work or shared game rules stop.

Disabling `expeditions`, `hatchery` or `genelab` holds that feature's outstanding activities. Their clocks still run. A finished result stays available to its owner when the feature returns. While an activity is paused, an enabled Hub shows the hold and offers no collection button. If the Hub is also disabled, players can check their results when the activity reopens. No activity reminders for that feature run. After re-enabling, a still-relevant reminder can be sent up to 24 hours after the original ready time. Older results remain collectible without a ping. Apply the same flags to every bot process and stop old workers before the new configuration takes effect.

At startup, a temporary SQLite lock can delay the first care sweep or world bulletin timer. The bot keeps serving interactions and checks each missing timer on the 30-second scheduler poll. The log identifies the delayed timer once and records its recovery. Existing pending timers keep their original schedule. Other database errors still follow the normal failure path.

When `daily` is paused, an enabled `/hub` can pay completed daily quests until UTC midnight. Unfinished issued quests retain their progress while lifetime counters continue. On upgrade, the bot preserves progress already visible in an older build. An enabled `/hub` can also pay unlocked season rewards through the original season deadline. Gameplay during the pause still updates lifetime counters. Seasonal points resume with the next eligible action after Daily reopens. Upgrading during an existing pause preserves points already recorded by the older version. Its lifetime counters contain no per-action timestamps that identify which points were earned during the pause. Season-ending reminders direct players to `/hub` during that pause, or to `/season` when Daily is enabled. If both claim routes are paused, the bot skips the season reminder. Other eligible care alerts continue.

Disabling `world` pauses `/world` and server bulletins. Guilds keep their news and channel preferences. On restart with World enabled, an overdue bulletin can post the current day’s news once per opted-in server. Daily events still affect game prices, rewards and timers.

### After Changing modules.json

1. **Restart the bot**: If using systemd:
   ```bash
   sudo systemctl restart dino-world
   ```

2. **Redeploy commands**: Discord's registered command set must match the enabled modules. Always run:
   ```bash
   npm run deploy-commands
   ```

   This updates Discord’s visible command list. The running bot reads its flags at startup.

If a disabled command is still registered, or a valid button or menu on an unexpired message belongs to a disabled module, the bot explains the pause privately without updating player data. Fresh-game expiry takes precedence. Invalid component submissions cannot run the disabled action. Redeploy the command list to remove obsolete entries. The account privacy command remains available.

### Check registered commands without changing them

Use the release checkout and its intended `modules.json`. For an authorized comparison, run `npm run check-commands -- --live` or `node dist/check-commands.js --live`. This reads the [Discord application command list](https://docs.discord.com/developers/interactions/application-commands) with the configured bot token and application ID. It does not register commands, open the game database, start a gateway session or send messages.

With `DEV_GUILD_ID` set, the comparison targets that guild and checks for duplicate global names. Otherwise it checks global registrations only. It does not enumerate other guilds, test the running bot, check Discord client caches or validate old buttons. Application-level context and installation defaults are outside the comparison unless explicitly set by a command builder.

For an offline comparison, pipe a JSON array of Discord command objects for one scope (up to 8 MiB) into `npm run check-commands -- --stdin`. This mode does not load `.env` or contact Discord. Keep exports out of the repository.

- Exit 0 means the selected definitions match.
- Exit 1 reports missing commands, changed fields, extra registrations or overlapping names. Check the release, target and module flags before deciding whether to redeploy.
- Exit 2 means the check could not complete. Verify the input or access before trying again.

Repeat the comparison after a rollback using the restored release. A mismatch does not trigger automatic deployment.

### Post-Deploy Smoke Check

After `npm run deploy-commands`, confirm the new command set is live by exercising one command per module in Discord:

- `/park view` — dashboard renders.
- `/park view` — a park-map image appears above the dashboard.
- `/hatch` (or `/shop`) — economy commands respond.
- `/feed all` and `/rescue` — care loop works.
- `/trade offer user:@someone give-cash:10` then the recipient runs `/trade accept id:<n>` — the escrow swap completes; `/trade list`, `/trade decline`, `/trade cancel` respond.
- `/top metric:rating` and `/top metric:collection scope:global` — leaderboards render.
- `/guests view` — attendance and the attraction catalog render; `/guests build attraction:picnic_lawn` responds.
- `/admin reminders user:@player` shows the latest recorded outcome and attempt count per egg, expedition or breeding reminder. Use the optional page number for earlier results. The bot owner receives a private response. Discord acceptance confirms submission, and an interrupted or ambiguous send appears as unconfirmed. Earlier releases have no activity delivery evidence. Support lookup hides records at 30 days. Cleanup runs at startup and every 15 minutes while the bot is running. A player reset removes their records. The existing timer queue and previously created backups have separate lifetimes.
- `/admin inspect user:@you` shows your park state. Choose **History** to check recorded owner adjustments. Only the bot owner can use these controls. Reopen the inspection for the latest change. Use the transaction numbers shown for reversals with `/admin ledger`. A history entry is never a refund target.
- `/world` — today's event, season, and turnover countdown render, with the event banner image; `/settings world-news state:on` — confirms the opt-in bulletin toggle (run as a user with Manage Guild permission).

All commands should reply without an "application did not respond" timeout. If a command is missing, re-run `npm run deploy-commands` (guild deploys are instant; global takes up to ~1h).

## After a PR Merges (local development machine)

The loop for the Windows dev box, distinct from the VPS flow in the next section:
here the bot is a foreground `npm start` you manage by hand, and Windows file
locking changes the safe ordering.

### 1. Sync

```bash
git checkout main
git pull --ff-only
```

### 2. Decide whether dependencies moved

```bash
git diff --name-only HEAD@{1} HEAD | grep -E 'package(-lock)?\.json'
```

Anything printed — every Dependabot PR qualifies — means you need `npm ci`.
**Stop the bot first.** On Windows a running bot holds
`node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node` open for the
park renderer. `npm ci` clears `node_modules` before it reinstalls, then fails to
replace that one locked file and aborts, leaving `node_modules/.bin/` **empty**.
The symptom is confusing and looks unrelated: `vitest` disappears from `PATH` and
`npm test` fails with `'vitest' is not recognized as an internal or external
command`. Stop, reinstall, then start — never reinstall against a live process.

This is Windows-specific. Linux replaces an open file by swapping the inode, so
the VPS flow below reinstalls without stopping the service.

If nothing printed, skip `npm ci` — it is otherwise pure downtime.

### 3. Build and verify

```bash
npm run build      # the bot serves compiled dist/ — a merge alone changes nothing
npm run typecheck  # the only gate covering tests/ and scripts/
npm test
```

`npm run build` is `tsc` against `tsconfig.json`, which includes `src` only, and
`npm test` transpiles without typechecking. A type error in a test or a script
passes both and is caught only by `npm run typecheck`.

Chain these with `&&` rather than running them separately, and **never pipe a
command whose exit status you are checking** — `npm ci 2>&1 | tail -4` reports
`tail`'s exit code, so a hard install failure reads as success.

### 4. Restart

For a persistent player database, [create a verified snapshot](#create-a-snapshot) before restarting with a build that applies migrations. Use a compatible checkout for the active schema.

Find the process. PowerShell shows full command lines, which `tasklist` does not:

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Select-Object ProcessId, CreationDate, @{n='Cmd';e={$_.CommandLine}} | Format-List
```

Kill the `node dist/index.js` child; the `npm start` wrapper exits with it. From
Git Bash, `MSYS_NO_PATHCONV=1` is required or MSYS rewrites `/PID` into a
filesystem path and `taskkill` rejects it:

```bash
MSYS_NO_PATHCONV=1 taskkill /PID <pid-of-node-dist-index.js> /F
npm start
```

### 5. Confirm the restart took

Re-run the PowerShell query and confirm there is **exactly one**
`node dist/index.js`. Two processes on one token makes every interaction fail with
`10062 Unknown interaction`, which reads like a code bug and is not one.

Startup logs `Logged in as …` and `Loaded N application emojis`.

To prove the *new* build is live, do not rely on that emoji count — it only moves
when the release actually changed emojis, so an unchanged count proves nothing
either way. Check the compile time and grep the built output for something the
release introduced:

```bash
ls -l --time-style=+%H:%M:%S dist/index.js
grep -c "<symbol the release added>" dist/modules/<touched-module>/index.js
```

### Conditional extras

| Run when | Command |
| --- | --- |
| A slash-command **builder** changed — options, choices, subcommands | `npm run deploy-commands` |
| Anything under `assets/emojis/` changed | `npm run build-emojis`, then `npm run deploy-emojis` |
| You want the payload gallery for cosmetic review | `npm run test:live` |
| A migration shipped | nothing — migrations apply automatically on boot |

Changing a command builder also requires exactly one running bot instance per
token, so run `deploy-commands` around the restart rather than alongside a second
process.

### Ranked invitations on the first upgrade through migration 0056

Stop all older bot processes before applying the migration. Older builds did
not save declines. Both buttons on earlier invitations expire when the
new version starts. Players can issue fresh challenges immediately. No extra
waiting period is required. Keep the host clock synchronized. A large backward clock
correction can temporarily prevent a new invitation until its deadline exceeds
the latest retired deadline. Never delete the retirement row to bypass this check.

### Campaign fights on the first upgrade through migration 0057

Stop older writers and check the host clock before upgrading. The migration adds
two timestamps. Even if the game has no parks, retire slash fights issued through
the migration millisecond. Cash, energy, dinosaurs and campaign records stay intact. Reopen
the command if Discord delivered an older or tied request. No slash command
registration change is needed.

Each park records the latest processed slash fight time, including normal refusals.
A reset keeps the cutoff. Deletion includes the opening time in the anonymous
maximum so a clock rewind cannot revive a refused request.
New parks inherit that maximum to prevent delayed requests from acting on a new
park. Host clock errors can temporarily delay new fights. Check clock sync before
investigating a stale command. Never clear the cutoff to retry a charge.

## Updating to a New Version

This is the **VPS / systemd** flow. For the local development machine, where the
bot is a foreground `npm start` and Windows file locking changes the safe
ordering, see [After a PR Merges](#after-a-pr-merges-local-development-machine)
above.

Before changing the checkout or restarting the service, [create a verified snapshot](#create-a-snapshot) using the current release. Confirm that the command succeeded and that the player count matches expectations. When adopting the CLI for the first time, build it in a separate checkout whose migration history includes the source version. Run its backup command to preserve the original schema, then rehearse restore with the intended release.

Then:

1. **Pull the latest code**:
   ```bash
   cd /opt/dino-world
   git pull origin main
   ```

2. **Reinstall dependencies**:
   ```bash
   npm ci
   ```
   See step 3 of **Deployment Steps** above — this still needs `devDependencies`
   for the rebuild in the next step, so it also still pulls down the
   `ffmpeg-static` binary the asset pipeline needs and the running bot does not.

3. **Rebuild**:
   ```bash
   npm run build
   ```

4. **Redeploy commands** (if commands changed in this release):
   ```bash
   npm run deploy-commands
   ```

5. **Redeploy emojis** (if any emoji SVG/PNG changed in this release):
   ```bash
   npm run deploy-emojis
   ```
   Then commit the updated `assets/emojis/manifest.json` — see step 6 of **Deployment Steps** above for why losing that file is costly. Do this before restarting the service in the next step.

6. **Redeploy branding** (rare — only if `assets/branding/*` changed in this release):
   ```bash
   npm run deploy-branding -- --dry-run
   npm run deploy-branding
   ```
   This is a live write to the bot's Discord profile and is rate-limited to
   roughly two edits per hour, so it has no place in the routine checklist —
   run it only when the avatar or banner art actually changed, and run the
   `--dry-run` pass first. There is no automated check for the result; confirm
   it visually in a Discord client afterward.

7. **Restart the service**:
   ```bash
   sudo systemctl restart dino-world
   ```
   Restart **after** `deploy-emojis`, not before — the runtime emoji map is fetched once at `ClientReady`, so an already-running process won't see new emoji IDs until it restarts.

   On the first restart after this release, expect a one-time burst of proactive park alert DMs: `alerts_enabled` defaults to true for every pre-existing user row, so the first `alert_sweep` after boot finds most idle players already past their income cap. Sends are throttled (one per ~250ms) to keep this from hammering Discord's DM-open rate limit, but it's still worth watching the logs for 429s right after this restart.

8. **Verify** it started: Check logs and confirm the bot is online in your test server.

## Understanding a bot crash

Bot error records use fixed descriptions. Fatal records include a startup phase, and may include an error type, numeric status or a recognized code such as `SQLITE_FULL`. Raw exception text, stack traces and request bodies are omitted from the logger's error field. Other fields may still identify a player or timer. Keep console and file logs private. This filter does not cover external scripts or process-manager output.

For `configuration`, check required settings and module flags without printing their values. For `database`, check the expected path, access, free space and migration compatibility. Check the configured file for `GAME_PATH`, `GAME_MISSING` or `GAME_UNINITIALIZED`. Check the file against the intended release for `GAME_MIGRATION_HISTORY`, `GAME_CONTROL_CUTOFF` or `GAME_SEASON_REWARDS`. Never initialize over a failed startup. For `discord login`, check connectivity and the bot's configured credentials privately. For `setup` or `running`, use the last operation and release revision to reproduce the failure on disposable data.

## Release Smoke Test

A ~5-minute manual test to run in a development Discord server after each release. This verifies core game flows work end-to-end. The test requires a live bot in a server you control; it cannot be automated.

### Prerequisites

- A development Discord server (your test guild).
- The bot invited to that server with manage commands + send messages + embed links permissions.
- Write access to the bot's source directory (to run commands).

### Steps

1. **Deploy commands**:
   ```bash
   npm run deploy-commands
   ```
   Should report `29` commands deployed (park, hatchery, expeditions, shop, settings, care, trading, leaderboards, admin, help, battles, genelab, daily, world, dex, duels, and guests modules combined).

2. **Start the bot**:
   ```bash
   npm run dev
   ```
   (Or if using systemd, verify it's running with `sudo systemctl status dino-world`.)
   
   Look for the log line: `Logged in as <BotName>#<Discriminator>.` (or just the username in modern Discord.js).

3. **In your development server, test each command**:

   **a) `/park view`**
   - Should display a dashboard embed showing:
     - **Cash**: Current coins (will be 0 if first-time player).
     - **Rating**: Park rating (initially 0).
     - **Dinos**: Dinosaur count (initially 0).
     - **Lots**: Paddock count (initially 0).
     - **Collect button**: A button to collect income (interact in the next step).
   - Embed should have a color and footer indicating the bot is live.

   **b) `/build kind:herbivore paddock`**
   - Should respond: `Built paddock #1.` (or similar).
   - Repeat 2 more times: you should build paddocks #2 and #3.
   - On the 4th build attempt: should respond that the lot limit (3) is reached and give the maximum-level message.
   - This tests the core build system and lot validation.

   **c) `/park rename name:Test`**
   - Park name should change to `Test`.
   - Subsequent `/park view` should show the new name.

   **d) `/upgrade lot:1`**
   - If the first paddock exists and you have enough cash (unlikely on first run; upgrade fails with "Not enough cash" if true):
     - Should respond with the upgrade success message or cash error.
     - If this is first-time testing, expect "Not enough cash" — this is normal and expected.
   - Tests the upgrade validation system.

   **e) Click the Collect button** (from `/park view`):
   - Should reply with a message like `Collected 0 cash.` on a fresh park with no assigned dinos, or a positive amount once a dino has been assigned to a paddock (see step 3j below).
   - Tests the interaction handler and income calculation path.

4. **Test the acquisition loop** (hatchery, expeditions, shop, and settings modules):

   **f) `/expedition start site:Coastal Dig`**
   - Should respond that a dino has been dispatched to the site.
   - Wait for the expedition's travel time to elapse, then run `/expedition claim`.
   - Should award an egg plus bonus cash/food, and a hatch/expedition ping should post to the configured notification channel (or DM if none is set — see step 4g).

   **g) `/eggs`**
   - Should list the egg claimed in the previous step.

   **h) `/incubate egg:<id>`**
   - Should mark the egg as incubating and report the time until it's ready.

   **i) `/hatch egg:<id>`** (once incubation completes)
   - Should show a "Crack it open!" button.
   - Clicking it should reveal a species-reveal card for the newly hatched dino.

   **j) `/dino assign dino:<id> lot:<paddock id>`**
   - Should confirm the dino was assigned to the paddock.
   - Wait a few minutes, then run `/park view` and click **Collect** — income should now accrue above 0.

   **k) `/shop view`**
   - Should show today's eggs, food, decor, and the Daily Deal.
   - `/shop egg rarity:common` — should buy a common egg and deduct cash.
   - `/sell dino:<id>` — should show a confirm button; confirming should pay out cash and shards (watch the 60-shard/day cap; sales past the cap still pay cash but no more shards for the day).

   **l) `/decorate lot:<id> item:Palm Tree`**
   - For a paddock without a Palm Tree, check the private receipt for the item, lot, 500 cash charge, decor count and live star rating. Stars can stay unchanged.
   - Repeat on the same paddock. Expect a private refusal and no second charge. Neither purchase should post in the channel.

   **m) `/settings channel channel:#some-channel`** (run as a user with Manage Guild permission)
   - Should confirm the notification channel was set.
   - Future hatch/expedition pings should post to that channel instead of falling back to DM.
   - This channel does not receive the three proactive park alerts (escape warning, income cap, season ending) — those are always a DM; see step (p) below.

   **n) `/mythic species:<name>` (requires 8★ high-water park rating and 500 shards)**
   - Should show a confirm button and deduct nothing yet; confirming should deduct the shards and grant a Mythic egg of the requested species.

5. **Test the care loop** (care module — feeding and rescue):

   **o) Assign a dino to a paddock** (via `/dino assign dino:<id> lot:<paddock id>`, if not already done in step 3j) and let its hunger fall over time.
   - `/feed one dino:<id>` — should restore the dino's hunger and charge food.
   - `/feed all` — should feed every hungry dino, hungriest first, and report how many were fed. Any dino it could not feed should be named in a per-diet breakdown giving the units that diet needs and the stock actually held.

   **p) Trigger an escape, catching the proactive alert on the way, then clear it**
   - Leave a dino unfed long enough that its comfort drops below 25% and stays there past the 8-hour grace period.
   - With alerts on (`/park alerts state:on` — see step (q) for the toggle command itself), check your DMs periodically **during that same unfed wait, before the next bullet below**: once the dino is projected to escape within 12 hours, the next 15-minute alert sweep should DM you with 🍖 Feed all and 🔕 Mute buttons, never a channel post even if step (m) set a notification channel. This is a *pre*-escape warning — check for it before you run the next bullet, which stamps the escape and closes the window for good; there is nothing left to warn about once the dino has actually escaped.
   - `/park view` or `/dino list` should now show the dino as escaped, and its paddock's income should halt.
   - `/rescue dino:<id>` — should pay the recapture fee, clear the escape, and restore the dino's comfort.

   **q) `/park alerts state:off`** then **`/park alerts state:on`**
   - Should confirm alerts are off, then confirm they're back on.
   - Pressing 🔕 Mute on the alert DM from step (p) should have the same effect as `/park alerts state:off`.
   - 💰 Collect only appears on that combined alert when pending income has separately hit its cap (see Income, `docs/gameplay.md` §4) — step (p)'s setup alone won't show it.

6. **Verify no errors in logs**:
   - Check the terminal (or `journalctl`) for any `ERROR` or `WARN` lines. The bot should log at `INFO` level with slash command invocations and results.
   - No `TypeError`, `SyntaxError`, or uncaught exceptions should appear.

### Outcomes

- ✅ **Pass**: All commands responded, embeds rendered, collect button worked, no errors in logs.
- ❌ **Fail**: Any command errored, embed was malformed, button didn't work, or error logs appeared.

If any step fails, check the bot's logs for the error and debug before merging / deploying to production.

### Known Limitations

- **Dino collection income**: The `/park view` Collect button yields 0 cash until a dino has been hatched (or won from an expedition) and assigned to a paddock via `/dino assign`. This is expected on a brand-new park. Income logic is covered by automated unit tests in `tests/`.
- **Shard cap**: `/sell` stops awarding shards once the 60-shard daily cap is hit; cash payout continues regardless. This is expected, not a bug. (Raised from 40 so a 15-shard `/splice` doesn't starve the 500-shard Mythic purchase — see `docs/gameplay.md` §11.)
- **Slash command registration**: If commands don't appear in your Discord server, ensure the bot has the `applications.commands` scope and `chat_input` permission in your OAuth application settings.

## GitHub Repository

The repository lives at
`https://github.com/RegEdits-TSC/Dino-World-Discord-Bot` (public — see
note below).

Configuration enforced server-side:

- A ruleset on `main` requires a pull request with a passing CI `test`
  check before merging, and blocks force pushes and branch deletion.
  The repository admin role bypasses the PR requirement — that is how
  small doc/code changes land directly on main. CI still runs on every
  push to main.
- Pull requests merge by squash only; the squash commit title comes
  from the PR title and the body from the PR description. Head
  branches are deleted automatically after merge.
- GitHub Actions may only run GitHub-owned and verified-creator
  actions, and the default `GITHUB_TOKEN` is read-only.
- Dependabot vulnerability alerts, security-update PRs, and weekly
  version-update PRs (npm and github-actions ecosystems) are enabled.

The repo is public because branch rulesets are unavailable on private
repos under GitHub Free. To keep it private, upgrade to GitHub Pro/Team,
then flip visibility back with
`gh repo edit RegEdits-TSC/Dino-World-Discord-Bot --visibility private`;
the ruleset survives the switch.

To re-check all of this, run the assertion script in the final task of
`docs/superpowers/plans/2026-07-26-private-repo-setup.md`.

## Keeper season cutover

A development database initialized from the Feed All receipts branch (#115) has a different migration 0035 from the combined release. In a disposable fixture, startup refused that history. Use the matching development build for that history until the owner retires development progress after the fixes. Startup preserves the database when it refuses an incompatible history. The combined release upgrades databases from the published main history through 0020.

Migration 0041 records the first keeper season in the database. Absolute season 694 (displayed Season 5) starts on January 2, 2027 at 00:00 UTC. A migration at or after that boundary schedules the next full 30-day season. If a park has already opened a later season, activation waits until after that season as well. Read the pinned index with `SELECT first_season FROM keeper_release WHERE id = 1`. A restart or a player’s first login does not move it.

Deploy the complete action writers and migration together before the pinned boundary. If deployment slips after an operator applied the migration separately, postpone to an unopened season before enabling play. Preserve previous stamps, claims and ordinary points. After keeper recording starts, use a compatible build for recovery. An older writer cannot reconstruct the UTC dates and distinct activities it missed. A populated restore should retain the cutover row and progress from the same snapshot. Only the owner authorizes a live rollout.

## Feed All receipts after a rollback

Keep the migrated ledger and its `guard_feed_batch_refund` trigger intact. Older bot versions cannot display or refund a whole batch. Their attempt to reverse one fails before SQLite records a refund. Use a receipt-aware version for these support requests. In the private ledger, verify the returned amounts and the link to the original charge. Other feeding, care progress and historical single-food transactions keep their existing reversal rules.

## Daily trade credit cutover

Stop old writers before applying migration 0029. It records qualifying pairs from the current and previous UTC days’ surviving accepted trades and preserves all earned rewards. If a pre-upgrade park reset removed a current-day trade, that pair's earlier transfer cannot be reconstructed from the trade table. For a populated game with incomplete history, pause trades across a UTC day boundary and run the migration before opening trading for the new day. A fresh game starts with no pair marks. Progress resets after upgrade preserve the daily allowance. Qualifying acceptances prune marks older than yesterday.

## Season reward changes

Migration 0044 records the published prize ladder from season index zero. Each park uses the most recent ladder effective at or before its absolute UTC season index. List positions identify existing claims. Keep the original migration intact.

Publish revised rewards at a future boundary after both the current UTC season and the newest season already played in this database. A late installation must move the change to its next eligible boundary. If several releases arrive together, consolidate changes scheduled for the same future boundary into the latest approved terms. Check both boards on a disposable copy. Stop or drain every pre-0044 writer before revised rewards take effect, including during recovery. Use a schedule-aware build for rollback. Release 0044 accepts exactly the published opening ladder at startup and recovery. Extend that verification alongside the migration for the next approved prize schedule. A binary predating 0044 cannot read these terms and normal startup rejects a newer migration history.

## Expedition rewards across upgrade and rollback

Migration 0038 adds a nullable reward snapshot. Trips already underway keep their original collection-day rule. Each new trip saves its departure cash multiplier and egg rarity shift when the dispatch fee is charged. Run a single bot version during the switch. Players can reopen an old confirmation card for a fresh quote. Older slash-command suggestions contain only a site ID, the same value a player can type directly. A submission in that format starts a currently unlocked site at its current terms, including a previously locked choice submitted after the player unlocks it. To get a checked quote across the upgrade, select the site again in Discord’s command picker.

Before switching back to an older expedition handler, stop writers and check the upgraded database:

```sql
SELECT count(*) FROM expeditions
WHERE claimed_at_ms IS NULL AND reward_terms IS NOT NULL;
```

If the count is positive, keep the snapshot-aware claim handler available so those players can collect their promised rewards. An older handler would price those trips using the collection-day event.

## Ranked challenges after owner actions

Migration 0050 adds a nullable duel identifier to each park. Existing live
challenges keep their original keys until expiry or an owner action. Stop all
old writers before migration. Older builds do not check this identifier.
A successful reset or fast-forward expires open challenges in both directions.
The controls stay visible on old messages and explain privately how to start
again. No command registration changes are required for this migration.

## Ghost duel practice

Migration 0049 adds an empty table for six-hour practice cooldowns. Stop older writers before migrating so they cannot continue ranking ghost fights or notifying defenders. Preserve existing ranked results and ratings. Use the matching build and [restore a compatible snapshot](#restore-and-verify) if rollback is required. Refresh command registration to show the updated descriptions.

Each practice timer stores only the challenger, defender and expiry. The limit ends at expiry even if cleanup is late. Cleanup runs at startup and every 15 minutes, including when duels are paused. Resetting or deleting either park removes the timer. The private owner clock preview includes the count of affected practice timers, and confirmation checks that the pairs and deadlines still match.

## Private Splice receipts

Stop older writers before migration 0052. It adds one nullable column to
`tx_log`. Existing charges have no saved result and old public Splice cards
must be reopened. New cards use a distinct action so the previous release
cannot treat them as its old paid button.

Splice stores the original species, slot and trait changes with the charge.
A refund returns shards and leaves the recorded roll in place. Reset clears
the private result and keeps the spent payment key. Account deletion removes
the ledger. If restoring an older snapshot, follow the control expiry
procedure before resuming play. A charge made after the snapshot may have
lost its receipt.

## Hatch receipts

Before applying migration 0048, stop every older bot process and database writer. Keep them stopped during migration and rollback. An already-running 0047 writer can hatch without a receipt or reset a park without clearing its receipts. Start only the matching build after migration. For rollback, [restore and verify](#restore-and-verify) a compatible database and build together. Reconcile resets, deletions and subsequent writes before restarting a single instance.

Migration 0048 starts with no receipts. Do not infer links for past hatches from timer or trade records. A receipt records the hatching park, egg and dinosaur numbers, species, egg source, trade flag and hatch time. A parent can pass on the trade flag. A later sale or transfer leaves the receipt with the hatching park. Resetting or deleting that park removes its receipts from the active game in the same transaction.

The hatching player can open receipts from their private `/eggs` list. Only the bot owner can open them from `/admin inspect`. Neither trading partners nor server administrators gain access. Opening a receipt leaves the original private list in place. **Older** and **Newer** update the receipt. A previously delivered Discord message can outlast its database record.

The lookup excludes receipts at exactly 30 days. Cleanup runs at startup and every 15 minutes, even with the hatchery paused. Expired rows can remain until the next successful sweep. Downtime and cleanup failures extend that interval. If the log reports **Hatch receipt cleanup failed**, check storage health and confirm the next sweep succeeds. Existing backups have their own retention schedule.

## Owner adjustment history

Migration 0047 starts with an empty support history. Use the matching build and stop older writers before migrating. Older actions are unavailable. The history entry and the adjustment commit together. If a private reply fails, check History before repeating a grant. Existing ledger notes and their delivery rules are separate. Records become unreadable in the bot at 30 days. Cleanup runs at startup and every 15 minutes, including when Admin is disabled. If cleanup fails, check storage health and confirm that the next sweep succeeds. Account deletion removes the park’s history in the same transaction. A progress reset keeps it. Existing backup retention still applies.

## Stalled reminders

The bot operator should check the private bot logs for `reminder timers stalled`. The scheduler checks every 30 seconds. It warns once per reminder kind when at least one enabled timer has stayed due for five minutes of observation. The warning records the kind, number stalled and oldest observed delay in milliseconds. The delay uses elapsed process time, independent of wall-clock corrections. A restart starts a fresh observation window. Disabled kinds and future timers are excluded.

A long care sweep can be busy sending messages. Check for Discord errors, storage problems and earlier `timer failed` entries before intervening. Preserve delivery records. Never replay a reminder solely because of this warning. The monitor sends no Discord messages and changes no retries.

The first successful scan with no timers over the threshold for that kind logs `reminder backlog cleared` at info level. A reschedule or cancellation can also clear a delay. Check delivery history separately to determine whether a reminder reached the player. The bot attempts each log entry once because a failed write may already have reached one log destination. A broken log destination can miss a warning or recovery. If the process or scheduler stops entirely, these logs cannot detect the outage.

## Recurring timers during a restart

Keep one bot process per token. Stop all older writers before migration 0060. Older versions ignore recurring job ownership. The migration creates an empty `timer_runs` table and a unique index. It preserves pending timers and existing delivery records. Use the release’s matching schema for restore and rollback.

A running bot renews ownership at each scheduler tick. Care sweeps share one slot across successive runs. Each world-news timer has its own slot so a slow delivery from yesterday cannot block today’s news. After an interruption, a replacement scheduler waits until it has observed the same owner and unchanged heartbeat for 90 seconds. Takeover occurs on an eligible tick after that interval. A restart of the observing process starts a fresh observation period. A responsive process can still be waiting on Discord, so check stalled-reminder logs before intervening.

A resumed old worker can finish an already reserved send. It cannot reserve another recipient or complete the replacement’s timer. Delivery reservations remain in force across a handoff. Never clear them or replay an uncertain send to speed recovery. Egg, expedition and breeding notifications retain their existing individual retry rules.

## Daily world news after an upgrade or restore

The care sweep and daily world broadcast schedule their next run before attempting delivery. If SQLite cannot schedule it, the current timer stays pending and retries on the next scheduler tick, normally 30 seconds later. Repeated scheduling errors warrant checking free space and database availability. This retry applies only to scheduling failures before sending. Keep uncertain delivery records intact.

Stop old workers before applying migration 0028. A due legacy world-news timer may have posted to some servers before a shutdown. If that timer is still due, or an earlier broadcast finished today, the migration reserves the current UTC day for every existing server, including those that changed their opt-in or channel. The next day resumes normally. Members can use `/world` throughout.

A restored database can predate a post that Discord already accepted. When that day’s delivery is uncertain, keep world broadcasts offline until the next UTC day or reconcile the affected servers’ day markers before restarting. Keep guild opt-ins and channel choices intact.

## Trade listings after a restore or rollback

Before running a version older than migration 0027, disable trading. An older version can disclose unlisted items or transfer an item with its old owner's listing still attached. After restoring a snapshot or running any older version that could change inventory, keep trading disabled until an operator reconciles each listing with its owner's current consent. If that consent is unavailable, clear only the `dinos.trade_listed`, `eggs.trade_listed` and `food_inventory.listed_qty` values to zero in one transaction on the upgraded database. Verify all three counts of nonzero values are zero before inviting players to list again. Preserve holdings, quantities, balances and pending offers with their original deadlines. Enable trading on the version that enforces opt-in listings and sync its slash commands.

## Server rankings after a restore or rollback

Starting with migration 0022, each server’s rankings require an explicit Join. Historical presence rows do not establish consent. A restored snapshot can reinstate a membership that the player withdrew during the lost interval. Keep `leaderboards` disabled until withdrawals are reconciled or membership is rebuilt from fresh consent. For a rollback to an older binary that reads historical presence, disable `leaderboards` before starting it. Previously posted Discord messages retain their content.

Migration 0026 ties each new Join to the player’s current Discord membership in that server. Earlier opt-ins stay hidden until the player chooses Join again in each server. Parks and scores carry over. A failed membership lookup withholds the local rankings until a later request succeeds. Before starting an older binary that ignores this membership check, disable the leaderboards module.

If a player has left the Discord server, they can request withdrawal from the bot operator using their own Discord account. Verify the requesting account’s ID and the server ID privately. An authorized operator can remove that one membership using a bound statement on the game database: `DELETE FROM leaderboard_members WHERE guild_id = ? AND user_id = ?`. Verify that the same pair is absent and record the withdrawal for recovery reconciliation. Keep other memberships and global scores intact. Never accept a display name as proof of account ownership.
