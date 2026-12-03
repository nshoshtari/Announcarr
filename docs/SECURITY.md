# Security considerations

## Authentication
- Login is required for the whole UI and API (except `/health` and the login/setup endpoints).
- First start: either `ANNOUNCARR_USERNAME`/`ANNOUNCARR_PASSWORD` create the account, or a random **one-time setup token** is printed
  to the log and required to create it, so a freshly started instance cannot be claimed by whoever finds it first.
- Passwords are hashed with scrypt. Sessions are random 256-bit tokens stored hashed in SQLite; cookies are `HttpOnly`, `SameSite=Strict`
  (and `Secure` over HTTPS). Failed logins are throttled per IP. State-changing requests with a foreign `Origin` are refused.
- `ANNOUNCARR_AUTH_DISABLED=true` exists for deployments behind an authenticating reverse proxy. Do not use it otherwise.
- Announcarr serves plain HTTP. Terminate TLS in a reverse proxy before exposing it beyond a trusted LAN, and set `TRUST_PROXY=true` there.

## Credential storage
- qBittorrent passwords must be recoverable, so they are encrypted (AES-256-GCM) in SQLite. The key is in `/config/secret.key`
  (mode 0600) or `ANNOUNCARR_SECRET_KEY`. A copy of the database alone does not reveal them; anyone who can read the **whole**
  `/config` directory can. Treat `/config` and its backups as secret, keep it `chmod 700`, and give qBittorrent a dedicated, least-privilege account.
- Passwords are never returned by the API (only `hasPassword`), and never logged.
- **Tracker URLs contain passkeys.** They are reduced to hostnames inside the qBittorrent client module; full URLs are never stored,
  logged, returned or put in history. Tracker messages are stored with URLs and long tokens redacted.

## Destructive operations
- Dry-run is on by default. File deletion is off by default and additionally requires a rule action, a global opt-in and an include filter on the client (the include-filter requirement can be waived per client with an explicit, off-by-default opt-out).
- Torrents without a matching rule are never modified; ambiguous matches block.
- Deleted files cannot be recovered. Hardlinks created by Sonarr/Radarr survive only if the import already happened.

## Network and container
- Outbound traffic goes only to the configured qBittorrent URLs. No tracker traffic. Redirects are not followed; request timeouts are 15 s.
- The image runs as the non-root `node` user, needs no privileges, Docker socket or host mounts beyond `/config`.
- Security headers (CSP, `X-Frame-Options`, `nosniff`) are set on all responses.

## Reporting
Please report vulnerabilities privately to the maintainers rather than opening a public issue.
