# Announcarr

[![CI](https://github.com/nshoshtari/Announcarr/actions/workflows/ci.yml/badge.svg)](https://github.com/nshoshtari/Announcarr/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/nshoshtari/Announcarr)](https://github.com/nshoshtari/Announcarr/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Announce-aware torrent cleanup for private trackers. A companion to the \*arr apps.**

Announcarr stops or removes finished torrents in qBittorrent only after it has seen the client announce to the tracker
*after* the torrent met its seeding requirements. That frees space as soon as it is safe, without risking a Hit and Run (HnR).

- [The problem](#the-problem) · [How it works](#how-it-works) · [Quick start](#quick-start) · [Configuration](#configuration-walkthrough)
- [Sonarr/Radarr](#using-it-with-sonarr-and-radarr) · [Troubleshooting](#troubleshooting) · [Security](#security) · [Limitations](#limitations) · [Development](#development)

> **Status: early (0.x).** The lifecycle logic is covered by automated tests against mocked qBittorrent responses, but it has had limited
> real-world use. **Run it in dry-run mode first** (the default) and compare its decisions with your tracker before letting it act.

## The problem

Many private trackers require you to seed each torrent to a ratio **or** for a minimum time, for example "ratio 1.0 *or* N days".
Your client and the tracker only synchronise statistics when the client **announces**, typically every 30 to 60 minutes.

Imagine a torrent reaches ratio 1.04 locally while the next announce is 54 minutes away. If you remove it now, the tracker may still
see ratio 0.9 and record an HnR. The usual workaround is to raise the ratio and time limits in the client, which keeps *every*
torrent for much longer than it needs to be kept.

Announcarr solves this by waiting for the **next scheduled announce after the torrent became eligible**, then acting.

## How it works

Every polling cycle (60 s by default), for each enabled qBittorrent client, Announcarr reads the torrent list, each torrent's tracker
list and its "next announce in" countdown from the qBittorrent Web API. That is all it talks to:

- It **never contacts trackers**, never scrapes tracker sites, never forces reannounces and never touches upload, download or ratio statistics.
- Tracker URLs contain your passkey. Announcarr reduces them to hostnames immediately and never stores, logs or displays the full URL.

For each torrent that matches one of your **rules** (matched by exact tracker hostname):

1. **Eligible** when the torrent is fully downloaded and its ratio ≥ the rule's ratio **or** its seeding time ≥ the rule's duration.
2. It **keeps seeding** and Announcarr records when it became eligible.
3. Announcarr then looks for a **scheduled announce**: the countdown was almost at zero at one poll and has jumped back up at the next, while the
   tracker reported *Working* with no error. A reset at any other time (a manual reannounce, a client restart) is shown but **not** counted.
4. It needs one **confirming** poll (tracker still healthy, countdown running normally) and the rule's **grace period** to pass.
5. Immediately before acting it **re-reads** the torrent and tracker from the client and checks again. Only then does it perform your chosen action.

| State | Meaning |
|---|---|
| **Seeding** | Neither requirement is met yet, or the torrent is not fully downloaded. |
| **Awaiting announce** | Eligible locally; no announce has been observed since eligibility yet. Also used while the torrent is not actively seeding (stopped, queued, checking). |
| **Announce observed** | A scheduled announce was seen after eligibility. Waiting for the confirming poll and the grace period. |
| **Ready** | Announce observed, confirmed, and grace period passed. The action runs (in dry-run it is only recorded). |
| **Completed** | The action was performed. It is never repeated for that torrent. |
| **Blocked** | It cannot safely proceed. The reason is shown (see [Troubleshooting](#troubleshooting)). |

Anything doubtful resets the evidence and waits: tracker errors, an unreachable client, polling gaps, torrents being stopped or rechecked,
re-added torrents, changed rules. An unreachable client never stops other clients from being processed.

> **What Announcarr cannot know.** The qBittorrent API does not say whether the tracker actually credited your statistics. Announcarr
> only claims that *a schedule-consistent announce was observed*, and adds a grace period you control. It never claims tracker-side
> requirements are verified.
>
> **The trade-off:** a torrent may seed up to one more announce interval (plus the grace period) than strictly necessary. That is intentional:
> Announcarr never prefers freeing disk space over fulfilling seeding obligations.

## Quick start

Announcarr runs as a single container (amd64 and arm64) serving both the web UI and the API. It needs no other services.

### Docker Compose

```yaml
services:
  announcarr:
    image: ghcr.io/nshoshtari/announcarr:latest   # pin a version in production, e.g. :0.3.0
    container_name: announcarr
    restart: unless-stopped
    ports:
      - "8787:8787"
    volumes:
      - ./config:/config
```

```bash
mkdir -p config && sudo chown 1000:1000 config && chmod 700 config   # the container runs as uid 1000 by default
docker compose up -d
docker logs announcarr        # prints a one-time setup token on first start
```

Open `http://HOST:8787`. On first visit, create the administrator account with the setup token from the log. Alternatively, set
`ANNOUNCARR_USERNAME` and `ANNOUNCARR_PASSWORD` in the compose file to create it automatically. (The environment account is only created if no
account exists yet.)

The `/config` folder holds the database and the key that encrypts your qBittorrent credentials. **Treat it as secret and back it up.**

### TrueNAS SCALE (custom app)

On TrueNAS SCALE 24.10 or newer: Apps → Discover Apps → ⋮ → **Install via YAML**.

```yaml
services:
  announcarr:
    image: ghcr.io/nshoshtari/announcarr:0.3.0
    restart: unless-stopped
    user: "568:568"                 # the TrueNAS "apps" user
    ports:
      - "8787:8787"
    environment:
      - ANNOUNCARR_USERNAME=admin
      - ANNOUNCARR_PASSWORD=choose-a-long-password
    volumes:
      - /mnt/POOL/apps/announcarr:/config
```

Create the dataset first and give the `apps` user (568) ownership and write access (Datasets → Permissions). If the log shows
`unable to open database file`, it is a permissions problem on this folder (see [Troubleshooting](#troubleshooting)). From inside the container,
reach other apps by the TrueNAS machine's IP address and port, not `localhost`.

### Without Docker

Requires Node 24. See [Development](#development); `npm start` builds and runs the server on port 8787.

## Configuration walkthrough

Everything is configured in the web UI. Environment variables only cover deployment settings (listed [below](#environment-variables)).

### 1. Add your qBittorrent client(s): *Clients*

Enable the Web UI in qBittorrent, then add each instance (local or a remote seedbox) and press **Test**.

- **Host URL**: include any sub-path, for example `http://192.168.1.10:8080` or `https://seedbox.example/qbittorrent`. Use HTTPS for anything remote.
- **Authentication**, pick what your qBittorrent needs:
  - *Username and password*: the normal qBittorrent Web UI login.
  - *API key*: for qBittorrent versions that support API keys (create one in the Web UI options). Check your version supports it.
  - *HTTP Basic auth (reverse proxy)*: for seedboxes where a web server (nginx) in front of qBittorrent asks for its own username and password
    (you see a browser login prompt before qBittorrent's page). The same credentials are used for qBittorrent's own login if it also asks.
- **Filters**: *Only these categories/tags* and *Exclude categories/tags* limit which torrents Announcarr ever looks at.

Passwords and API keys are stored encrypted and are never shown again. Announcarr is built for qBittorrent 5.x (`stop`) and falls back to the 4.x call (`pause`); the automated tests use mocked responses, so tell us if your version misbehaves.

**Important qBittorrent settings:** disable, or set higher than your rules, qBittorrent's own *share ratio limit* and *seeding time limit* for these
torrents (Options → BitTorrent). Otherwise qBittorrent may stop or remove them on its own before Announcarr has seen the announce.

### 2. Define rules: *Rules*

Rules belong to a **client**: the ratio, seeding time, grace and action apply to that client's torrents, so the same tracker can have
different requirements on different clients. A client can have several rules, each covering its own list of trackers. A client with no
rule is never modified. (Upgrading from an older version copies your existing rules to every client.)

| Field | Meaning |
|---|---|
| Client | The client this rule applies to. |
| Trackers | Bare hostnames only, e.g. `tracker.example.org`, matched **exactly** (no URLs, ports or wildcards). List every hostname the tracker announces from. |
| Minimum ratio | The tracker's per-torrent ratio requirement. |
| Minimum seeding time | In **hours** (144 h = 6 days; 1440 h = 60 days). Use your tracker's rule for your user class. |
| Additional grace | Extra wait after an announce is observed, to let the tracker process it. 5 to 10 minutes is a sensible start. |
| Action | See [Cleanup actions](#cleanup-actions-and-safeguards). |
| Disk space guard | Optional, in **GiB free**. While the client has less free space than this, torrents added paused (hold tag) that match the rule are removed instead of started. See [Disk space guard](#disk-space-guard). |
| Hard limit | Optional, in **hours**. Once a torrent has seeded this long it is removed **with its files**, without waiting for an announce. Must exceed the minimum seeding time. See [Hard limit](#hard-limit). |

Rules only apply to torrents whose tracker hostname matches. **Torrents that match no rule are never touched.** If a torrent matches more than
one rule it is blocked. If the tracker currently in use is not one of the rule's hostnames (many trackers use an alternate address, for example
a second domain used as a fallback), the torrent is blocked until you add that hostname to the rule.

### 3. Run in dry-run, then go live: *Settings*

Dry-run is **on by default**: Announcarr records what it *would* do in **History** (marked "Dry run (nothing changed)") but changes nothing.
Watch a few torrents go through the full sequence, compare against your tracker's own accounting, and only then turn dry-run off.

Other settings: polling interval (minimum 15 s), default cleanup action for new rules, log level, history retention, and the
global switch for deleting files.

## Using the web UI

- **Activity**: all managed torrents with ratio and seeding time against their requirements, the live "next announce" countdown, and state.
  Filter and sort, choose which columns to show, and **click a row to expand a checklist** showing exactly where it stands:
  requirement met, no blockers, announce observed, confirming poll, grace period (with its end time), and what the cleanup will do.
- **Metrics**: for the last 24 hours to 90 days, for all clients or one selected client. Current torrent counts per state and client, cleanup outcomes over time, disk space freed, space still
  waiting to be freed, client free disk space, uptime and poll duration. Also per-tracker and per-rule results, time from eligible to cleanup,
  how far past its requirement each torrent was (over-seeding), final ratios, why torrents are blocked, cleanup failures and retries, and
  announce-detection and safety counts (rejected countdown resets, observation gaps, vetoed cleanups). Space freed counts only *Remove and delete
  files*, using the size recorded at removal. Figures that need data recorded at cleanup time start from when this version was installed. Trend
  data comes from a snapshot every 5 minutes per client and is pruned with history retention.
- **Manual removal**: tick one or more rows (or the header box) and choose *Remove (keep files)* or *Remove and delete files*. It only applies
  to managed torrents, takes effect immediately even in dry-run, and warns when a torrent has not been confirmed safe to remove (possible HnR).
  Deleting files follows the same safeguards as rules (Settings opt-in plus include category/tag or the per-client opt-out). Results appear in History as "Manual removal".
- **History**: every cleanup decision and result, with the final ratio, seeding time and announce evidence. Dry-run decisions are marked as such.
- **Clients** and **Rules**: manage connections and rules. **Settings**: global options, password change, version and health.

## Cleanup actions and safeguards

| Action | Effect |
|---|---|
| **Stop torrent** (default) | Stops the torrent; files and the torrent entry stay. |
| **Remove torrent, keep files** | Removes the torrent from the client; downloaded files stay on disk. |
| **Remove torrent and delete files** | Removes the torrent **and permanently deletes its files**. |

- **Dry-run** (default on) prevents every destructive call.
- **Deleting files is off by default.** It needs *all* of: *Allow deleting downloaded files* turned on in Settings, a rule using that action, and
  the client limited with an **include category or tag** (so that, for example, only torrents already imported by Sonarr/Radarr are eligible).
  If nothing needs to import or copy the files first, you can waive the last requirement per client with *Allow file deletion without an include
  category or tag* (Clients → Edit). A torrent that needs file deletion without meeting these conditions is **blocked, never silently downgraded** to
  a weaker action.
- Use the client's *Exclude* categories/tags to protect torrents you never want touched.
- Cleanup is **idempotent**: a completed torrent is never acted on again. Failures are retried with backoff (1 min up to 1 h) and logged to History.
- A torrent's identity is its client, info hash and added-on time, so a torrent removed and re-added starts over, and the same hash on two clients
  is tracked separately.

### Hard limit

A rule can set a **hard limit**: once a torrent has seeded for that long (the client's seeding time), Announcarr removes it **and deletes its files**, whatever
the rule's normal action is and **without waiting for an announce**. It is meant as a backstop for torrents that would otherwise sit forever, for example
because their tracker never reports a usable announce countdown.

- Because it ignores announce evidence, it can cause a Hit and Run if your tracker requires more than the limit. Set it well beyond your tracker's requirement.
- It keeps every other safeguard: **dry-run** only records it, and file deletion needs *Allow deleting downloaded files* in Settings plus an include category or tag
  (or the client opt-out). Otherwise the torrent is **blocked, never downgraded**.
- It re-reads the torrent from the client just before acting, and the removal is recorded in History as `<rule name> (hard limit)`.

### Disk space guard

A rule can set a **disk space guard** (GiB free). It protects a disk by deciding the fate of torrents that arrive **paused**, for example from autobrr, before they ever
contact the tracker. See [Held torrents](#held-torrents-autobrr-and-similar) for the setup (a **hold tag** on the client).

Announcarr reads the client's free disk space each cycle. When it drops below the threshold the guard **trips**. A held torrent whose trackers match a rule with a tripped guard is
then **removed together with its files without ever starting**, so the tracker never sees it. When free space is back **10% above the threshold** the guard releases
(the margin stops it flapping on and off). Torrents that were already started, and anything without the hold tag, are never touched by the guard.

- The threshold is absolute (GiB), because qBittorrent reports free space but not the volume's total size. It needs a client that reports free space; otherwise it does nothing and logs a warning.
- Reading free space uses qBittorrent's full sync endpoint, so it adds a little load on very large libraries; it is only read for clients with a guarded rule.
- **Dry-run** only records it. Deleting files must be enabled in Settings (*Allow deleting downloaded files*); without it a held torrent on a tripped guard stays paused, with one note in History.
  The include category/tag requirement does not apply: these torrents never started.
- Removals are recorded in History as `<rule name> (disk guard)`, and the Metrics page shows which guards are tripped.

#### Held torrents (autobrr and similar)

If torrents arrive from autobrr, add them **paused** and have autobrr give them a **tag** (set the same tag as the client's **Hold tag** in *Clients → Edit*). Every
10 seconds, independent of the polling interval, Announcarr looks at that client's tagged torrents:

- If a **tripped disk space guard** covers a torrent's rule, the torrent is **removed with its files before it ever started**.
- Otherwise (room on the disk, no matching rule, or the rule has no guard) it is **started and the tag is removed**.
- Torrents with an *exclude* category or tag are left alone, and so are paused torrents without the tag. Include filters do not apply to held torrents.
- While **dry-run** is on nothing is started or removed, so held torrents stay paused. Turn dry-run off to let them through.
- If the client does not report free space the guard cannot run and held torrents are simply started. Free space is also read while something is held.
- A torrent is only released once it is in the client, so a new torrent may sit paused for up to ~10 seconds. This does not reduce seeding time, which counts from completion.

## Using it with Sonarr and Radarr

Announcarr acts on the **torrent client**, so the usual flow is unaffected: Sonarr/Radarr import (copy or hardlink) the download, and Announcarr
removes the torrent later, once the tracker should have credited it. Hardlinked media survives removing the torrent and its files, **but only if
the import has already happened.**

To avoid deleting files that have not been imported yet, configure your download client in Sonarr/Radarr with a **post-import category**
(for example `tv-imported`), then set that category as an *include category* on the Announcarr client. Announcarr will then only manage torrents
that have been imported. If you do not use the \*arrs (for example on a seedbox), see the per-client opt-out above, or use *Stop* or
*Remove, keep files* instead of deleting files.

## Environment variables

Deployment-level settings only; everything else lives in the UI.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8787` | HTTP port. |
| `DATA_DIR` | `/config` in the image, `./data` locally | Where the SQLite database and key file live. |
| `LOG_LEVEL` | `info` | Initial log level (changeable in Settings). |
| `ANNOUNCARR_USERNAME`, `ANNOUNCARR_PASSWORD` | none | Create the first administrator if no account exists yet. |
| `ANNOUNCARR_SECRET_KEY` | none | Use this secret, instead of the generated `/config/secret.key`, to encrypt stored client credentials. |
| `ANNOUNCARR_AUTH_DISABLED` | `false` | Disables login. **Only** behind a trusted, authenticating reverse proxy. |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-*` headers (correct client IP for login throttling, `Secure` cookies behind HTTPS). |

Health check: `GET /health` returns 200 while polling is healthy (also used by the image's `HEALTHCHECK`).

## Security

- **Authentication is on by default.** Passwords are hashed with scrypt; sessions use `HttpOnly`, `SameSite=Strict` cookies; failed logins are throttled.
- Announcarr serves plain HTTP. **Put it behind an HTTPS reverse proxy** (and set `TRUST_PROXY=true` there) before exposing it beyond a trusted LAN.
- qBittorrent credentials are encrypted at rest (AES-256-GCM) and never returned by the API or logged. The key sits next to the database, so anyone who
  can read the whole `/config` folder can recover them. Keep that folder private, and give Announcarr a dedicated qBittorrent account where you can.
- Tracker URLs and passkeys are never stored, logged or exposed (hostnames only).
- The container runs as a non-root user and needs no privileges, Docker socket or host access beyond `/config`.

Details and the full threat notes are in [docs/SECURITY.md](docs/SECURITY.md).

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `unable to open database file` at start | `/config` is not writable by the container user. Make the folder owned by that user (uid 1000 by default, or the `user:` you set) and restart. |
| *Test* says the username or password was rejected | Wrong qBittorrent Web UI credentials (some seedboxes use a separate Web UI password), or your IP is temporarily banned after failed attempts. |
| 401 or "web server in front of qBittorrent rejected…" | A reverse proxy asks for its own login. Use *HTTP Basic auth (reverse proxy)*. Also make sure the Host URL includes the sub-path (e.g. `/qbittorrent`). |
| Blocked: "tracker currently in use is not covered by the matching rule" | The torrent is announcing to a hostname your rule does not list (often an alternate domain). Add it to the rule's hostnames. |
| Blocked: "did not report an announce countdown" | Your qBittorrent version does not expose the next-announce time, so announces cannot be observed. |
| Blocked: "matches more than one rule" | Two enabled rules on the same client list the same hostname. Remove the overlap. |
| Blocked: file deletion not enabled / needs include category | See [Cleanup actions](#cleanup-actions-and-safeguards). |
| Torrent stays in "Awaiting announce" | No scheduled announce has been seen since it became eligible. It may be stopped or queued in qBittorrent, or the poll interval may be very long. Expand the row to see the checklist. |
| Nothing is ever stopped or removed | Dry-run is still on (the default). Check **History** for "Dry run" entries. |
| A client shows as unreachable | Check the URL, port and credentials. Other clients keep working, and Announcarr takes no action for an unreachable client. |

Set the log level to `debug` in Settings for more detail; logs go to the container output (`docker logs announcarr`).

## Limitations

- Tracker-side crediting cannot be verified through qBittorrent; the grace period is your margin.
- Torrents that qBittorrent itself stops or queues are not progressed while inactive (no announces are happening).
- Torrents with several trackers are judged by the tracker currently in use.
- Only qBittorrent is supported for now. The code isolates the client behind an interface, so others can be added.
- Maintained with limited real-world testing against live trackers. Please report what you find.

## Updating

Pull the new image and recreate the container (`docker compose pull && docker compose up -d`). Database migrations run automatically on
start. Release notes are in [CHANGELOG.md](CHANGELOG.md) and on the [releases page](https://github.com/nshoshtari/Announcarr/releases).

## Development

Requires Node 24 and npm (workspaces; no pnpm or Yarn).

```bash
npm ci
npm run dev          # API with auto-reload (:8787) and the UI with hot reload (:5173), together
npm run typecheck && npm test && npm run build
npm start            # build, then run the production server on :8787
```

For local development, put credentials in a git-ignored `.env` in the repo root (see `.env.example`); the server reads it automatically.

- `apps/server`: Fastify, `node:sqlite`, Zod. `engine.ts` is the pure lifecycle state machine, `poller.ts` runs polling, persistence and cleanup,
  `qbit.ts` is the typed client abstraction.
- `apps/web`: React and Vite, plain CSS.
- Tests use mocked qBittorrent responses and an in-memory fake client; no real qBittorrent is needed.

Commits follow [Conventional Commits](https://www.conventionalcommits.org). [release-please](https://github.com/googleapis/release-please) keeps a release PR
open on `main`; merging it tags the release, updates `CHANGELOG.md` and publishes the multi-arch image to GHCR.

## Disclaimer

Announcarr deletes torrents, and optionally files, according to rules you write. You are responsible for those rules and for your tracker's requirements.
It is provided as is, without warranty. Verify its behaviour in dry-run before relying on it.

## License

[MIT](LICENSE)
