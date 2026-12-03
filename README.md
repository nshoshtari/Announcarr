# Announcarr

Announce-aware torrent lifecycle manager for the *arr ecosystem.

Private trackers only credit seeding when your client **announces**. A torrent can reach ratio 1.04 locally while
the next scheduled announce is 54 minutes away; remove it now and the tracker may still see 0.9 — a Hit and Run.
The usual workaround (raise ratio/time limits in the client) keeps torrents far longer than needed.

Announcarr instead waits for a scheduled announce to be **observed after** a torrent became eligible, then stops or
removes it according to your per-tracker rules.

> **Limitation, stated plainly.** The qBittorrent Web API cannot tell Announcarr whether the tracker has
> credited your statistics. Announcarr uses conservative evidence (below) plus a grace period you control. It never
> claims that tracker-side requirements are *verified* — only that an announce consistent with the schedule was observed.

## How it decides

1. Every poll, for each enabled client, Announcarr reads torrents, their tracker list and the announce countdown
 replace OWNER, or use `build: .`(`reannounce`) from the qBittorrent Web API. It never contacts trackers, scrapes sites, forces reannounces or touches statistics.
2. Torrents are matched to a **rule** by exact tracker hostname. No match → never touched. Several matches → `BLOCKED`.
3. A fully downloaded torrent is **eligible** when ratio ≥ rule ratio **OR** seeding time ≥ rule duration.
 replace OWNER, or use `build: .`(Ratio is the lower of qBittorrent's ratio and uploaded/size, so partial-download accounting cannot inflate it.)
4. Eligibility, ratio, seeding time, countdown and tracker status are persisted. The torrent keeps seeding.
5. An announce counts as **observed** only if all hold:
 replace OWNER, or use `build: .`- the previous observation was *after* eligibility, the torrent was actively seeding and the tracker `Working` with no error-like message;
 replace OWNER, or use `build: .`- the countdown was nearly expired at that observation and has since jumped back up (a *scheduled* reset — a reset at any other time, e.g. a manual reannounce or client restart, is shown but not counted);
 replace OWNER, or use `build: .`- there was no observation gap (missed polls, restarts) in between.
6. After that, the torrent needs one **confirming** observation and the rule's **grace period** to elapse → `READY`.
7. Right before acting, Announcarr re-reads the torrent and tracker from the client and re-evaluates. Only then does it act.

| State | Meaning |
|---|---|
| `SEEDING` | Neither requirement met. |
| `AWAITING_ANNOUNCE` | Eligible locally; no announce has been observed since eligibility yet (also used while the torrent is not actively seeding). |
| `ANNOUNCE_OBSERVED` | A scheduled announce was observed after eligibility. Waiting for a confirming observation and the rule's grace period. |
| `READY` | Announce observed, confirmed, and the grace period has passed. Cleanup runs (unless dry-run). |
| `COMPLETED` | Cleanup performed. Never repeated for that torrent. |
| `BLOCKED` | Cleanup cannot safely proceed (tracker error, no countdown reported, ambiguous rule, file deletion not permitted…). The reason is shown. |

Anything doubtful resets the evidence and waits: tracker errors, a client being unreachable, polling gaps, torrents
being stopped/checking, re-added torrents (new identity), changed rules. Unreachable clients never block other clients.

**Trade-off:** being conservative means a torrent may seed one more announce interval than strictly necessary. That is intentional —
Announcarr never prefers freeing disk space over fulfilling seeding obligations.

## Install (Docker Compose)

```yaml
services:
  announcarr:
    image: ghcr.io/nshoshtari/announcarr:latest
 replace OWNER, or use `build: .` restart: unless-stopped
 replace OWNER, or use `build: .` ports: ["8787:8787"]
 replace OWNER, or use `build: .` volumes:
 replace OWNER, or use `build: .`   - ./config:/config      # persistent data; must be writable by uid 1000
```

```bash
mkdir -p config && sudo chown 1000:1000 config && chmod 700 config
docker compose up -d
docker logs announcarr replace OWNER, or use `build: .` # shows the one-time setup token on first start
```

Open `http://HOST:8787`, create the administrator account with the setup token (or preset
`ANNOUNCARR_USERNAME` / `ANNOUNCARR_PASSWORD`), then:

1. **Clients** → add your qBittorrent instance(s) and press *Test*.
2. **Rules** → add a rule per tracker (hostnames, ratio, hours, grace, action).
3. Leave **dry-run on** (the default) and watch **Activity** and **History** until the decisions look right.
4. Turn dry-run off in **Settings**.

qBittorrent notes: Web UI must be enabled; version 4.x (pause) and 5.x (stop) are both handled. **Disable or raise qBittorrent's own
share limits** for these torrents, otherwise the client may stop them before Announcarr has seen the announce.

### Environment variables (deployment level only)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8787` | HTTP port |
| `DATA_DIR` | `/config` in the image, `./data` locally | SQLite database and key file |
| `LOG_LEVEL` | `info` | Initial log level (can be changed in Settings) |
| `ANNOUNCARR_USERNAME` / `ANNOUNCARR_PASSWORD` | — | Create the first account if none exists |
| `ANNOUNCARR_SECRET_KEY` | — | Use this secret instead of `/config/secret.key` to encrypt client passwords |
| `ANNOUNCARR_AUTH_DISABLED` | `false` | Disable login. Only behind a trusted authenticating reverse proxy |
| `TRUST_PROXY` | `false` | Honour `X-Forwarded-*` (client IP for login throttling, `Secure` cookies behind HTTPS) |

Everything else is configured in the web UI and stored in SQLite.

## Cleanup actions and safeguards

- **Stop torrent** (default) · **Remove torrent, keep files** · **Remove torrent and delete files**.
- **Dry-run is on by default** and prevents every destructive call. Dry-run decisions are recorded in History, clearly marked.
- **Deleting files is off by default** and needs (a) *Allow deleting downloaded files* in Settings, (b) a rule using that action, and
  (c) the client to have an **include category or tag**. (c) exists for Sonarr/Radarr: configure their *post-import category* in the
  download client and include only that category, so downloads that have not been imported are never deleted. A rule asking for file
  deletion without these is `BLOCKED`, never silently downgraded. If nothing needs to import or copy the files first (e.g. a seedbox
  without Sonarr/Radarr), you can switch off requirement (c) per client with *Allow file deletion without an include category or tag*
  in Clients → Edit. Requirements (a) and (b) always apply.
- Use *Exclude categories/tags* per client to protect torrents (e.g. a `keep` tag).
- Cleanup is idempotent: a `COMPLETED` torrent is never acted on again, failures are retried with exponential backoff (1 min → 1 h) and logged to History.
- Torrent identity is *(client, info hash, added-on time)*, so a torrent removed and re-added starts over, and the same hash on two clients is tracked separately.

## Security

See [docs/SECURITY.md](docs/SECURITY.md). In short: authentication is mandatory by default, client passwords are encrypted at rest,
tracker URLs/passkeys are never stored, logged or returned (only hostnames), and the container runs as non-root without privileges.
Put it behind HTTPS (reverse proxy) before exposing it beyond a trusted network.

## Development

Requires Node 24 and npm (workspaces; no pnpm/Yarn).

```bash
npm ci
npm run typecheck && npm test && npm run build
npm run dev -w @announcarr/web replace OWNER, or use `build: .`   # UI on :5173, proxies /api to :8787
DATA_DIR=./data npm run dev replace OWNER, or use `build: .`      # API/poller on :8787
```

- `apps/server` — Fastify, `node:sqlite`, Zod. `engine.ts` is the pure lifecycle state machine; `poller.ts` orchestrates clients, persistence and cleanup; `qbit.ts` is the typed client abstraction (`TorrentClient`) so other clients can be added later.
- `apps/web` — React + Vite, plain CSS.
- Tests use mocked qBittorrent responses and an in-memory fake client; no live qBittorrent is needed.

## Known limitations

- Tracker-side crediting can't be verified (see above); grace periods are the only margin you control.
- Torrents the client itself stops/queues (share limits, queueing) pause evidence collection; they are not progressed.
- If qBittorrent doesn't report an announce countdown, torrents are `BLOCKED` rather than guessed at.
- Torrents with multiple trackers use only the tracker currently in use; if that isn't covered by the matching rule, cleanup is blocked.
- Only qBittorrent is supported.
- Live testing against real trackers has not been done; verify in dry-run first.

MIT licensed — see [LICENSE](LICENSE).

## Releases

Commits follow [Conventional Commits](https://www.conventionalcommits.org). [release-please](https://github.com/googleapis/release-please)
keeps a release PR open on `main`: `fix:` → patch, `feat:` → minor (while below 1.0), `feat!:`/`BREAKING CHANGE:` → major.
Merging that PR updates `CHANGELOG.md` and the package versions, creates the tag and GitHub Release, and publishes the multi-arch image to
GHCR (`X.Y.Z`, `X.Y`, `latest`). To force a version (e.g. 1.0.0), add a `Release-As: 1.0.0` footer to a commit.
